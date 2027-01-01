import { PassThrough } from 'stream';
import { afterEach, describe, expect, it, vi } from 'vitest';

const edge = vi.hoisted(() => ({ outputs: [] as Array<Buffer | Error> }));
vi.mock('msedge-tts', () => ({
  OUTPUT_FORMAT: {},
  MsEdgeTTS: class {
    _ws = { readyState: 1 };
    async setMetadata() {}
    toStream() {
      const audioStream = new PassThrough();
      const out = edge.outputs.shift() ?? new Error('sem resposta');
      if (out instanceof Error) setImmediate(() => audioStream.destroy(out));
      else audioStream.end(out);
      return { audioStream };
    }
    close() {}
  },
}));

import { DeepgramSTTProvider } from '../../src/core/providers/deepgram/deepgram-stt';
import { FallbackOrchestrator } from '../../src/core/providers/fallback-orchestrator';
import { GeminiLLMProvider } from '../../src/core/providers/gemini/gemini-llm';
import { GroqLLMProvider } from '../../src/core/providers/groq/groq-llm';
import { GroqSTTProvider } from '../../src/core/providers/groq/groq-stt';
import { EdgeTTSProvider } from '../../src/core/providers/tts/edge-tts';

const KEY = 'chave-inventada-para-teste';
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

/** Servidor que aceita a conexão e nunca responde; como o fetch real, respeita o signal. */
const hangingFetch = (_url: any, init: any) =>
  new Promise<Response>((_, reject) => {
    const fail = () => reject(init.signal.reason);
    if (init?.signal?.aborted) fail();
    init?.signal?.addEventListener('abort', fail);
  });

const msgs = [{ role: 'user' as const, content: 'oi' }];
const wav = Buffer.alloc(2000, 7);
const providers = (timeoutMs?: number) => ({
  groq: (signal?: AbortSignal) => new GroqLLMProvider({ apiKey: KEY, timeoutMs }).generate(msgs, { signal }),
  gemini: (signal?: AbortSignal) => new GeminiLLMProvider({ apiKey: KEY, timeoutMs }).generate(msgs, { signal }),
  whisper: () => new GroqSTTProvider({ apiKey: KEY, timeoutMs }).transcribe(wav),
  deepgram: () => new DeepgramSTTProvider({ apiKey: KEY, timeoutMs }).transcribe(wav),
});

describe('Provedor que não responde', () => {
  it.each(['groq', 'gemini', 'whisper', 'deepgram'] as const)('%s desiste no tempo limite', async (name) => {
    globalThis.fetch = vi.fn(hangingFetch) as any;
    await expect(providers(30)[name]()).rejects.toThrow(/tempo esgotado/i);
  }, 1000);

  it('groq desiste também quando a resposta começa e para no meio', async () => {
    globalThis.fetch = vi.fn(async (_u: any, init: any) => {
      const body = new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Olá"}}]}\n'));
          init.signal?.addEventListener('abort', () => c.error(init.signal.reason));
        },
      });
      return new Response(body, { status: 200 });
    }) as any;
    const llm = new GroqLLMProvider({ apiKey: KEY, timeoutMs: 30 });
    await expect(llm.generate(msgs, { onToken: () => {} })).rejects.toThrow(/tempo esgotado/i);
  }, 1000);

  it.each(['groq', 'gemini'] as const)('%s para na hora quando o usuário interrompe', async (name) => {
    globalThis.fetch = vi.fn(hangingFetch) as any;
    const abort = new AbortController();
    const pending = providers(60_000)[name](abort.signal);
    abort.abort();
    await expect(pending).rejects.toThrow();
  }, 1000);

  it('a espera do limite de uso do groq também termina na interrupção', async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: { message: 'try again in 9s' } }), { status: 429 })
    ) as any;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const abort = new AbortController();
    const pending = providers()['groq'](abort.signal);
    setTimeout(() => abort.abort(), 20);
    await expect(pending).rejects.toThrow();
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  }, 1000);

  it('o orquestrador para de tentar quando o tempo total acaba', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const op = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 40));
      throw new Error('fora do ar');
    });
    const orch = new FallbackOrchestrator([{ name: 'a' }, { name: 'b' }, { name: 'c' }], undefined, { totalTimeoutMs: 60 });
    await expect(orch.execute(op)).rejects.toThrow(/Falha em todos/);
    expect(op).toHaveBeenCalledTimes(2);
  });
});

describe('Chave de API nunca aparece em erro nem em log', () => {
  it.each(['groq', 'gemini', 'whisper', 'deepgram'] as const)('%s', async (name) => {
    const logged: string[] = [];
    for (const level of ['warn', 'error', 'log'] as const) {
      vi.spyOn(console, level).mockImplementation((...a) => void logged.push(a.map(String).join(' ')));
    }
    const urls: string[] = [];
    for (const failure of [
      async () => new Response(JSON.stringify({ error: { message: `Consumer 'api_key:${KEY}' suspended` } }), { status: 403 }),
      async (u: any) => { throw new TypeError(`Failed to parse URL from ${u} ${KEY}`); },
    ]) {
      globalThis.fetch = vi.fn((u: any) => { urls.push(String(u)); return failure(u); }) as any;
      const orch = new FallbackOrchestrator({ name });
      const err: any = await orch.execute(() => providers()[name]() as Promise<any>).catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(`${err.message} ${err.stack} ${err.cause ?? ''}`.includes(KEY)).toBe(false);
    }
    expect(logged.join('\n').includes(KEY)).toBe(false);
    expect(urls.some((u) => u.includes(KEY))).toBe(false);
  });
});

describe('Edge-TTS sem áudio', () => {
  it('tenta de novo e, se continuar vazio, avisa com erro em vez de devolver silêncio', async () => {
    edge.outputs = [Buffer.alloc(0), Buffer.from('audio')];
    expect((await new EdgeTTSProvider().synthesize('Olá')).audioBuffer.toString()).toBe('audio');
    edge.outputs = [Buffer.alloc(0), Buffer.alloc(0)];
    await expect(new EdgeTTSProvider().synthesize('Olá')).rejects.toThrow(/sem áudio/);
  });
});
