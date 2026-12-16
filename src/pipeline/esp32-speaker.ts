import { MPEGDecoder } from 'mpg123-decoder';

let sharedDecoder: MPEGDecoder | null = null;
let decoderReadyPromise: Promise<MPEGDecoder> | null = null;

// Controle de fluxo sincronizado com o ring buffer de 16 KB do ESP32
const ESP32_RING_CAPACITY = 16383;
let remoteFreeBytes = 14336;
let lastFlowUpdateMs = 0;

export function updateEsp32SpeakerFlowControl(freeBytes: number): void {
  if (!Number.isFinite(freeBytes)) return;
  remoteFreeBytes = Math.max(0, Math.min(ESP32_RING_CAPACITY, Math.floor(freeBytes)));
  lastFlowUpdateMs = Date.now();
}

export function resetEsp32SpeakerFlowControl(): void {
  remoteFreeBytes = 14336;
  lastFlowUpdateMs = 0;
}

async function getDecoder(): Promise<MPEGDecoder> {
  if (!decoderReadyPromise) {
    decoderReadyPromise = (async () => {
      const decoder = new MPEGDecoder();
      await decoder.ready;
      sharedDecoder = decoder;
      return decoder;
    })();
  }
  return decoderReadyPromise;
}

/**
 * Decodifica um buffer MP3 (ex: 24kHz mono do Edge-TTS) para PCM 16-bit signed LE mono puro.
 * O volume final seguro (para o falante 8Ω/0.5W) é aplicado no ESP32 via spkGain.
 */
export async function decodeMp3ToPcm16(
  mp3Buffer: Buffer,
  gain = 1.0
): Promise<{ pcm: Buffer; sampleRate: number }> {
  const decoder = await getDecoder();
  const decoded = decoder.decode(new Uint8Array(mp3Buffer));
  decoder.reset();

  const mono = decoded.channelData[0];
  if (!mono || mono.length === 0) {
    return { pcm: Buffer.alloc(0), sampleRate: decoded.sampleRate || 24000 };
  }

  // Normalização de pico: leva cada frase a ~-1 dBFS (máx. 4x) para usar toda a faixa sem clipar.
  let peak = 0;
  for (let i = 0; i < mono.length; i++) {
    const a = Math.abs(mono[i]);
    if (a > peak) peak = a;
  }
  const norm = peak > 0.001 ? Math.min(4, 0.89 / peak) : 1;
  const totalGain = gain * norm;

  const pcm16 = new Int16Array(mono.length);
  for (let i = 0; i < mono.length; i++) {
    const s = Math.max(-1, Math.min(1, mono[i] * totalGain));
    pcm16[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
  }

  return {
    pcm: Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength),
    sampleRate: decoded.sampleRate || 24000,
  };
}

/**
 * Gera uma senoide limpa em PCM 16-bit mono (com fade-in/out de 10ms) para diagnóstico de áudio via Wi-Fi.
 */
export function generateTestTonePcm(
  freqHz = 440,
  durationMs = 1200,
  sampleRate = 24000,
  amplitude = 0.85
): Buffer {
  const totalSamples = Math.floor((sampleRate * durationMs) / 1000);
  const fadeSamples = Math.floor((sampleRate * 10) / 1000);
  const pcm16 = new Int16Array(totalSamples);
  const step = (2 * Math.PI * freqHz) / sampleRate;
  for (let i = 0; i < totalSamples; i++) {
    let env = 1.0;
    if (i < fadeSamples) env = i / fadeSamples;
    else if (i > totalSamples - fadeSamples) env = (totalSamples - i) / fadeSamples;
    const v = Math.sin(step * i) * amplitude * env;
    pcm16[i] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
  }
  return Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
}

/**
 * Transmite PCM 16-bit mono via WebSocket binário para o ESP32 (MAX98357A),
 * usando chunks de 1024 bytes (~21.3ms @ 24kHz) + cadência tempo-real + flow_control do ESP32.
 */
export async function streamPcmToEsp32(
  ws: { send: (data: Buffer | Uint8Array) => void; readyState?: number; bufferedAmount?: number },
  pcmBuffer: Buffer,
  sampleRate = 24000,
  abortSignal?: AbortSignal,
  chunkBytes = 1024,
  clock?: EspStreamClock
): Promise<void> {
  if (pcmBuffer.length === 0) return;

  // Cadência por relógio (não por setTimeout fixo, que no Windows atrasa ~15ms por chamada
  // e deixava o envio mais lento que a reprodução → underruns/picotes).
  // Mantém sempre ~LEAD_BYTES à frente da posição de reprodução estimada do ESP32.
  const bytesPerMs = (sampleRate * 2) / 1000;
  const LEAD_BYTES = 10240; // ~213ms de folga dentro do ring de 16 KB
  const start = clock ? clock.start : Date.now();
  const base = clock ? clock.sent : 0;
  let offset = 0;

  while (offset < pcmBuffer.length) {
    if (abortSignal?.aborted) break;
    if (ws.readyState !== undefined && ws.readyState !== 1 /* OPEN */) break;

    const played = (Date.now() - start) * bytesPerMs;
    const flowFresh = Date.now() - lastFlowUpdateMs < 300;
    const canSend =
      base + offset - played < LEAD_BYTES && (!flowFresh || remoteFreeBytes >= chunkBytes + 1024);

    if (!canSend) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      continue;
    }

    const slice = pcmBuffer.subarray(offset, Math.min(offset + chunkBytes, pcmBuffer.length));
    try {
      ws.send(slice);
      remoteFreeBytes = Math.max(0, remoteFreeBytes - slice.length);
    } catch {
      break;
    }
    offset += slice.length;
  }
  if (clock) clock.sent = base + offset;
}

/** Relógio compartilhado entre várias chamadas de streamPcmToEsp32 de um mesmo fluxo contínuo. */
export interface EspStreamClock {
  start: number;
  sent: number;
}

/**
 * Decodificador MP3 contínuo para áudio que chega em pedaços (streaming do TTS).
 * Mantém o estado entre pedaços e aplica um ganho de normalização que só diminui
 * (nunca sobe no meio da frase), para não gerar variações de volume.
 */
export class StreamingMp3ToPcm {
  private decoder: MPEGDecoder | null = null;
  private ready: Promise<void>;
  private peak = 0.3;
  public sampleRate = 24000;

  constructor(private readonly baseGain = 1.0) {
    const d = new MPEGDecoder();
    this.ready = d.ready.then(() => {
      this.decoder = d;
    });
  }

  async decode(mp3Chunk: Buffer): Promise<Buffer> {
    await this.ready;
    const decoded = this.decoder!.decode(new Uint8Array(mp3Chunk));
    if (decoded.sampleRate) this.sampleRate = decoded.sampleRate;
    const mono = decoded.channelData[0];
    if (!mono || mono.length === 0) return Buffer.alloc(0);
    for (let i = 0; i < mono.length; i++) {
      const a = Math.abs(mono[i]);
      if (a > this.peak) this.peak = a;
    }
    const g = this.baseGain * Math.min(4, 0.89 / this.peak);
    const pcm16 = new Int16Array(mono.length);
    for (let i = 0; i < mono.length; i++) {
      const v = Math.max(-1, Math.min(1, mono[i] * g));
      pcm16[i] = v < 0 ? Math.round(v * 32768) : Math.round(v * 32767);
    }
    return Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
  }

  free(): void {
    try { this.decoder?.free(); } catch {}
    this.decoder = null;
  }
}
