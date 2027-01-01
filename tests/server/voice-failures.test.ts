import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChildProcess, spawn } from 'child_process';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ROOT = path.join(__dirname, '..', '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eva-falhas-'));
const modeFile = path.join(dir, 'mode.json');
const setMode = (mode: { stt?: string; llm?: string; tts?: string }) => fs.writeFileSync(modeFile, JSON.stringify(mode));

let child: ChildProcess;
let base = '';
let output = '';
const events: any[] = [];
const sse = new AbortController();

const spoken = () =>
  events.filter((e) => e.type === 'audio_sentence_chunk').map((e) => Buffer.from(e.data, 'base64').toString());

async function voice(mode: 'direct' | 'required') {
  events.length = 0;
  const res = await fetch(`${base}/api/pipeline/voice`, {
    method: 'POST',
    headers: { 'X-Wake-Word-Mode': mode, 'X-Voice-Source': 'pc' },
    body: new Uint8Array(4000).fill(9),
  });
  const body: any = await res.json();
  await new Promise((r) => setTimeout(r, 100)); // entrega dos eventos SSE
  return { status: res.status, body };
}
/** Encerra a proteção de eco do turno anterior, como a página faz ao parar de tocar. */
const stopSpeaking = () =>
  fetch(`${base}/api/speaker/state`, { method: 'POST', body: JSON.stringify({ speaking: false }) });

beforeAll(async () => {
  setMode({});
  const port = await new Promise<number>((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const p = (probe.address() as net.AddressInfo).port;
      probe.close(() => resolve(p));
    });
  });
  base = `http://127.0.0.1:${port}`;
  child = spawn(
    process.execPath,
    ['--require', path.join(ROOT, 'tests/helpers/offline-providers.cjs'), '--import', 'tsx', 'src/server.ts'],
    {
      cwd: ROOT,
      env: {
        ...process.env, PORT: String(port), EVA_STORE_PATH: ':memory:', ESP32_IP: '127.0.0.1',
        EVA_TEST_MODE_FILE: modeFile, GROQ_API_KEYS: 'chave-de-teste', GEMINI_API_KEYS: '', DEEPGRAM_API_KEYS: '',
      },
    }
  );
  child.stdout!.on('data', (d) => (output += d));
  child.stderr!.on('data', (d) => (output += d));

  const deadline = Date.now() + 20_000;
  for (;;) {
    try {
      if ((await fetch(`${base}/api/status`)).ok) break;
    } catch {}
    if (Date.now() > deadline) throw new Error(`O servidor não subiu:\n${output}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  const stream = await fetch(`${base}/api/serial/stream`, { signal: sse.signal });
  void (async () => {
    let buf = '';
    for await (const chunk of stream.body as any) {
      buf += Buffer.from(chunk).toString();
      const parts = buf.split('\n\n');
      buf = parts.pop()!;
      for (const p of parts) events.push(JSON.parse(p.slice(6)));
    }
  })().catch(() => {});
}, 25_000);

afterAll(() => {
  sse.abort();
  child?.kill();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('Turno de voz com provedor em falha (servidor real, provedores simulados)', () => {
  it('transcrição fora do ar: avisa por voz, libera a página e não repete o aviso a cada ruído', async () => {
    setMode({ stt: 'down' });
    const first = await voice('required');
    expect(first.status).toBe(500);
    expect(spoken().join()).toMatch(/não consegui/i);
    expect(events.filter((e) => e.type === 'voice_status').at(-1)?.state).toBe('idle');

    await stopSpeaking();
    await voice('required');
    expect(spoken()).toEqual([]);
    expect(events.filter((e) => e.type === 'voice_status').at(-1)?.state).toBe('idle');

    // Quem apertou o botão para falar sempre recebe o aviso.
    await stopSpeaking();
    await voice('direct');
    expect(spoken().join()).toMatch(/não consegui/i);
  });

  it('modelo no limite de uso: diz que falhou e não guarda o aviso como conversa', async () => {
    await stopSpeaking();
    setMode({ llm: 'limit' });
    const { status, body } = await voice('direct');
    expect(status).toBe(200);
    expect(body.reply).toMatch(/limite/i);
    expect(spoken().join()).toMatch(/limite/i);
    const memory: any = await (await fetch(`${base}/api/memory`)).json();
    expect(memory.historyCount).toBe(0);
  }, 15_000);

  it('voz fora do ar: a resposta chega em texto', async () => {
    await stopSpeaking();
    setMode({ tts: 'down' });
    const { status, body } = await voice('direct');
    expect(status).toBe(200);
    expect(body.reply).toContain('Paris');
    expect(events.find((e) => e.type === 'voice_interaction')?.audioStreamed).toBe(false);
  });

  it('depois das falhas, o turno seguinte responde normalmente', async () => {
    await stopSpeaking();
    setMode({});
    const { body } = await voice('direct');
    expect(body.reply).toContain('Paris');
    expect(spoken().join()).toContain('Paris');
    expect(output.includes('chave-de-teste')).toBe(false);
  });
});
