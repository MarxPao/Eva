import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import net from 'net';
import { FakeBoard, VoiceServer, sleep, waitFor } from '../helpers/voice-server';

const eva = new VoiceServer();
const board = new FakeBoard();

beforeAll(async () => {
  await board.start();
  await eva.start({ ESP32_IP: `127.0.0.1:${board.port}` });
  await eva.openPage();
  await waitFor(() => board.connections > 0, 'a placa conectar');
}, 30_000);
afterAll(async () => {
  board.stop();
  await eva.dispose();
});

describe('O processo aguenta o dia', () => {
  it('erro solto em uma biblioteca fica no registro e não derruba a Eva', async () => {
    await eva.reset({ tts: 'stray' });
    expect((await eva.voice()).status).toBe(200);
    await sleep(200);
    expect(eva.output).toContain('falha solta no serviço de voz');
    await eva.reset();
    expect((await eva.voice()).body.reply).toContain('Paris');
  });

  it('porta ocupada: encerra dizendo o motivo, sem ficar meio viva', async () => {
    const second = new VoiceServer();
    await expect(second.start({ PORT: new URL(eva.base).port })).rejects.toThrow(/porta .* ocupada/i);
    await second.dispose();
  }, 10_000);

  it('página que parou de ler é desligada em vez de acumular áudio na memória', async () => {
    const { port } = new URL(eva.base);
    const stalled = net.connect(Number(port), '127.0.0.1');
    await new Promise<void>((r) => stalled.once('connect', () => r()));
    stalled.write(`GET /api/serial/stream HTTP/1.1\r\nHost: localhost:${port}\r\n\r\n`);
    await new Promise((r) => stalled.once('data', r));
    stalled.pause();
    let closed = false;
    stalled.on('error', () => {});
    stalled.on('close', () => (closed = true));

    const filler = 'x'.repeat(60_000);
    for (let i = 0; i < 600; i++) {
      board.json({ type: 'teste', filler });
      if (i % 50 === 0) await sleep(10);
    }
    await sleep(300);
    expect(eva.output).toMatch(/página.*parou de ler/i);
    stalled.resume();
    await waitFor(() => closed, 'a conexão parada ser encerrada');
    expect((await eva.get('/api/status')).status).toBe('online');
  }, 15_000);
});
