import { STTProvider, STTOptions, STTResult } from '../types';
import { guardRequest, STT_TIMEOUT_MS } from '../request-guard';

export interface GroqSTTOptions {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  timeoutMs?: number;
}

function detectAudioFormat(buf: Buffer): { mime: string; filename: string } {
  if (buf.length >= 4) {
    const head = buf.subarray(0, 4);
    if (head.toString('ascii') === 'RIFF') {
      return { mime: 'audio/wav', filename: 'audio.wav' };
    }
    if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) {
      return { mime: 'audio/webm', filename: 'audio.webm' };
    }
    if (head.toString('ascii') === 'OggS') {
      return { mime: 'audio/ogg', filename: 'audio.ogg' };
    }
  }
  if (buf.length >= 8 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    return { mime: 'audio/mp4', filename: 'audio.mp4' };
  }
  return { mime: 'audio/wav', filename: 'audio.wav' };
}

function isDigitalSilenceWav(buf: Buffer): boolean {
  if (buf.length < 48 || buf.subarray(0, 4).toString('ascii') !== 'RIFF') return false;
  const sampleCount = Math.floor((buf.length - 44) / 2);
  if (sampleCount <= 0) return true;
  const step = Math.max(1, Math.floor(sampleCount / 4000));
  let sumSq = 0;
  let count = 0;
  for (let i = 0; i < sampleCount; i += step) {
    const s = buf.readInt16LE(44 + i * 2) / 32768;
    sumSq += s * s;
    count++;
  }
  const rms = Math.sqrt(sumSq / Math.max(1, count));
  return rms < 0.004;
}

/**
 * Condicionamento acústico pré-Whisper para WAV PCM 16-bit mono (16kHz):
 * 1. High-Pass 100 Hz (elimina DC offset, ronco de sala, ventilador e batidas de mesa)
 * 2. Realce suave de consoantes (+2.5 dB em 3.0 kHz, Q=1.0) — aumenta nitidez de nomes próprios/estrangeiros
 * 3. Normalização AGC suave para -17 dBFS (ganho limitado 1x-8x) + soft limiter 0.94
 */
function conditionWavForStt(buf: Buffer): Buffer {
  if (buf.length < 88 || buf.subarray(0, 4).toString('ascii') !== 'RIFF') return buf;
  const bitsPerSample = buf.readUInt16LE(34);
  const channels = buf.readUInt16LE(22);
  const sampleRate = buf.readUInt32LE(24) || 16000;
  if (bitsPerSample !== 16 || channels !== 1) return buf;

  const sampleCount = Math.floor((buf.length - 44) / 2);
  if (sampleCount <= 0) return buf;

  const floatBuf = new Float32Array(sampleCount);

  // 1. High-Pass 1ª ordem (~100 Hz) remove DC offset e ruído sub-grave
  const rc = 1 / (2 * Math.PI * 100);
  const dt = 1 / sampleRate;
  const alpha = rc / (rc + dt);
  let prevX = 0;
  let prevY = 0;

  // 2. Biquad Peaking EQ (+2.5 dB @ 3000 Hz, Q=1.0) para clareza de consoantes
  const eqGainDb = 2.5;
  const A = Math.pow(10, eqGainDb / 40);
  const w0 = (2 * Math.PI * Math.min(3000, sampleRate * 0.42)) / sampleRate;
  const cosW0 = Math.cos(w0);
  const eqAlpha = Math.sin(w0) / (2 * 1.0);
  const a0 = 1 + eqAlpha / A;
  const b0 = (1 + eqAlpha * A) / a0;
  const b1 = (-2 * cosW0) / a0;
  const b2 = (1 - eqAlpha * A) / a0;
  const a1 = (-2 * cosW0) / a0;
  const a2 = (1 - eqAlpha / A) / a0;
  let ex1 = 0, ex2 = 0, ey1 = 0, ey2 = 0;

  let sumSq = 0;
  let activeCount = 0;

  for (let i = 0; i < sampleCount; i++) {
    const x = buf.readInt16LE(44 + i * 2) / 32768;
    const hp = alpha * (prevY + x - prevX);
    prevX = x;
    prevY = hp;

    const eq = b0 * hp + b1 * ex1 + b2 * ex2 - a1 * ey1 - a2 * ey2;
    ex2 = ex1; ex1 = hp;
    ey2 = ey1; ey1 = eq;

    floatBuf[i] = eq;
    if (Math.abs(eq) > 0.006) {
      sumSq += eq * eq;
      activeCount++;
    }
  }

  // 3. AGC controlado: só amplifica quando há fala real (evita bombear ruído de sala e causar alucinações no Whisper)
  const activeRatio = activeCount / Math.max(1, sampleCount);
  const activeRms = activeCount > 64 ? Math.sqrt(sumSq / activeCount) : 0;
  const targetRms = 0.12; // ~ -18.5 dBFS
  let gain = 1.0;
  if (activeRms >= 0.014 && activeRatio >= 0.06) {
    gain = Math.max(1.0, Math.min(3.5, targetRms / activeRms));
  }

  const out = Buffer.allocUnsafe(buf.length);
  buf.copy(out, 0, 0, 44);
  for (let i = 0; i < sampleCount; i++) {
    let s = floatBuf[i] * gain;
    // Soft-knee limiter em 0.94 para nunca distorcer consoantes fortes
    const mag = Math.abs(s);
    if (mag > 0.84) {
      const limited = 0.84 + 0.10 * Math.tanh((mag - 0.84) / 0.10);
      s = s < 0 ? -limited : limited;
    }
    const clamped = Math.max(-1, Math.min(1, s));
    out.writeInt16LE(clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767), 44 + i * 2);
  }
  return out;
}

export class GroqSTTProvider implements STTProvider {
  public readonly name = 'groq:whisper';
  public readonly model: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(options: GroqSTTOptions) {
    if (!options.apiKey) {
      throw new Error('GroqSTTProvider requer uma apiKey válida.');
    }
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? STT_TIMEOUT_MS;
    this.model = options.model || process.env.GROQ_STT_MODEL || 'whisper-large-v3';
    this.baseUrl = (options.baseUrl || 'https://api.groq.com/openai/v1').replace(/\/+$/, '');
  }

  public async transcribe(audioBuffer: Buffer, options: STTOptions = {}): Promise<STTResult> {
    return guardRequest(
      { provider: 'GroqSTTProvider', apiKey: this.apiKey, timeoutMs: this.timeoutMs },
      (signal) => this.requestTranscription(audioBuffer, options, signal)
    );
  }

  private async requestTranscription(
    audioBuffer: Buffer,
    options: STTOptions,
    signal: AbortSignal
  ): Promise<STTResult> {
    const startTime = Date.now();
    const { mime, filename } = detectAudioFormat(audioBuffer);

    if (mime === 'audio/wav' && isDigitalSilenceWav(audioBuffer)) {
      return {
        text: '',
        durationSeconds: Math.max(0, (audioBuffer.length - 44) / (16000 * 2)),
        provider: this.name,
        latencyMs: Date.now() - startTime,
      };
    }

    const processedAudio = mime === 'audio/wav' ? conditionWavForStt(audioBuffer) : audioBuffer;

    const formData = new FormData();
    const blob = new Blob([new Uint8Array(processedAudio)], { type: mime });
    formData.append('file', blob, filename);
    formData.append('model', this.model);
    formData.append('language', options.language || 'pt');
    formData.append('response_format', 'verbose_json');
    formData.append('temperature', '0');
    if (options.prompt) {
      formData.append('prompt', options.prompt);
    }

    const response = await fetch(`${this.baseUrl}/audio/transcriptions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: formData,
      signal,
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`[GroqSTTProvider] Erro na transcrição (${response.status}): ${errorText}`);
    }

    const data = (await response.json()) as any;
    const latencyMs = Date.now() - startTime;
    const durationSeconds = typeof data.duration === 'number' ? data.duration : (audioBuffer.length / (16000 * 2));
    let cleanText = (data.text || '').trim();

    if (Array.isArray(data.segments) && data.segments.length > 0 && cleanText) {
      const validSegments = data.segments.filter((s: any) => {
        const noSpeech = typeof s.no_speech_prob === 'number' ? s.no_speech_prob : 0;
        const avgLogprob = typeof s.avg_logprob === 'number' ? s.avg_logprob : 0;
        const compRatio = typeof s.compression_ratio === 'number' ? s.compression_ratio : 0;
        if (noSpeech >= 0.55) return false;
        if (noSpeech >= 0.35 && avgLogprob <= -0.75) return false;
        if (avgLogprob <= -1.0) return false;
        if (compRatio >= 2.4) return false;
        return true;
      });
      cleanText = validSegments
        .map((s: any) => String(s.text || '').trim())
        .filter(Boolean)
        .join(' ')
        .trim();
    }

    return {
      text: cleanText,
      durationSeconds,
      provider: this.name,
      latencyMs,
    };
  }

  public async isHealthy(): Promise<boolean> {
    return true;
  }

  public async prewarm(): Promise<number> {
    const start = Date.now();
    try {
      await fetch(`${this.baseUrl}/models`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
        },
      });
    } catch {}
    return Date.now() - start;
  }
}
