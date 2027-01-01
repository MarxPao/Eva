import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import { TTSProvider, TTSOptions, TTSResult } from '../types';
import { normalizeForSpeech, escapeSsml } from './speech-normalizer';

export interface EdgeTTSProviderOptions {
  voice?: string;
  outputFormat?: any;
}

export class EdgeTTSProvider implements TTSProvider {
  public readonly name = 'edge-tts';
  private readonly voice: string;
  private readonly outputFormat: any;
  private ttsInstance: MsEdgeTTS | null = null;
  private initPromise: Promise<MsEdgeTTS> | null = null;
  private lastHealthyAt = 0;

  constructor(options: EdgeTTSProviderOptions = {}) {
    this.voice = options.voice || 'pt-BR-FranciscaNeural';
    this.outputFormat = options.outputFormat || OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3;
  }

  private async ensureInitialized(): Promise<MsEdgeTTS> {
    if (this.ttsInstance) {
      const ws = (this.ttsInstance as any)._ws;
      if (!ws || ws.readyState !== 1) {
        this.initPromise = null;
        this.ttsInstance = null;
      }
    }
    if (!this.initPromise) {
      this.initPromise = (async () => {
        const instance = new MsEdgeTTS({
          connectionTimeoutMs: 2500,
          synthesisTimeoutMs: 3500,
        } as any);
        await instance.setMetadata(this.voice, this.outputFormat);
        this.ttsInstance = instance;
        this.lastHealthyAt = Date.now();
        return instance;
      })().catch((err) => {
        this.initPromise = null;
        this.ttsInstance = null;
        throw err;
      });
    }
    return this.initPromise;
  }

  public async synthesize(text: string, options: TTSOptions = {}): Promise<TTSResult> {
    const startTime = Date.now();
    const spokenText = normalizeForSpeech(text);
    if (!spokenText) {
      return {
        audioBuffer: Buffer.alloc(0),
        characterCount: 0,
        provider: this.name,
        latencyMs: Date.now() - startTime,
      };
    }
    const ssmlSafeText = escapeSsml(spokenText);

    const executeSynthesis = async (onChunk?: (c: Buffer) => void): Promise<TTSResult> => {
      const tts = await this.ensureInitialized();
      const streamResult = tts.toStream(ssmlSafeText);
      const chunks: Buffer[] = [];

      await new Promise<void>((resolve, reject) => {
        streamResult.audioStream.on('data', (chunk: Buffer) => {
          this.lastHealthyAt = Date.now();
          chunks.push(chunk);
          if (onChunk) {
            try { onChunk(chunk); } catch {}
          }
        });
        streamResult.audioStream.on('end', () => {
          this.lastHealthyAt = Date.now();
          resolve();
        });
        streamResult.audioStream.on('error', (err: any) => {
          reject(err);
        });
      });

      const audioBuffer = Buffer.concat(chunks);
      if (audioBuffer.length === 0) {
        throw new Error('[EdgeTTSProvider] Síntese concluída sem áudio');
      }
      const latencyMs = Date.now() - startTime;

      return {
        audioBuffer,
        characterCount: spokenText.length,
        provider: this.name,
        latencyMs,
      };
    };

    try {
      return await executeSynthesis(options.onChunk);
    } catch {
      this.initPromise = null;
      this.ttsInstance = null;
      // Na nova tentativa não re-emite pedaços (evita áudio duplicado)
      return await executeSynthesis();
    }
  }

  private keepAliveTimer: any = null;

  /**
   * Se a conexão ficou ociosa (o Edge esfria o socket e a 1ª síntese fica ~650ms mais lenta),
   * abre uma conexão nova em segundo plano. Chamar quando o usuário começa a falar,
   * em paralelo com o STT, para que a resposta encontre o socket quente.
   */
  public refreshIfIdle(idleMs = 8000): void {
    if (Date.now() - this.lastHealthyAt < idleMs) return;
    const old = this.ttsInstance as any;
    this.ttsInstance = null;
    this.initPromise = null;
    this.lastHealthyAt = Date.now();
    this.ensureInitialized()
      .then(() => { try { old?.close?.(); } catch {} })
      .catch(() => {});
  }

  /**
   * Pré-aquece a conexão WebSocket e o handshake TLS com os servidores Edge-TTS.
   * Mantém o socket aquecido via ping a cada 15s para respostas em ~300-500ms.
   */
  public async prewarm(): Promise<number> {
    const start = Date.now();
    await this.ensureInitialized();
    this.startKeepAlive();
    return Date.now() - start;
  }

  private startKeepAlive(): void {
    if (this.keepAliveTimer) return;
    this.keepAliveTimer = setInterval(async () => {
      try {
        const tts = this.ttsInstance as any;
        const ws = tts?._ws;
        if (ws && ws.readyState === 1 /* OPEN */) {
          if (typeof ws.ping === 'function') {
            ws.ping();
            this.lastHealthyAt = Date.now();
            return;
          }
          if (Date.now() - this.lastHealthyAt < 50000) {
            return;
          }
        }
        try { tts?.close?.(); } catch {}
        this.initPromise = null;
        this.ttsInstance = null;
        await this.ensureInitialized();
      } catch {}
    }, 15000);
  }

  public stopKeepAlive(): void {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
  }

  public async isHealthy(): Promise<boolean> {
    return true;
  }
}
