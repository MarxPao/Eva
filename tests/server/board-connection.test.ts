import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { FakeBoard, VoiceServer, sleep, waitFor } from '../helpers/voice-server';

const eva = new VoiceServer();
const board = new FakeBoard();

beforeAll(async () => {
  await board.start();
  await eva.start({ ESP32_IP: `127.0.0.1:${board.port}`, ESP32_SILENCE_TIMEOUT_MS: '1500' });
  await eva.openPage();
  await waitFor(() => board.connections > 0, 'a placa conectar');
}, 30_000);
beforeEach(() => eva.reset());
afterAll(async () => {
  board.stop();
  await eva.dispose();
});

describe('Conexão com a placa (servidor real, placa simulada)', () => {
  it('fala que chega de uma vez só vai inteira para a transcrição, sem perder o fim', async () => {
    board.speak(40_000);
    await waitFor(() => eva.events.some((e) => e.type === 'voice_interaction'), 'a resposta');
    expect(eva.sttSizes().at(-1)).toBe(40_000 + 44);
  });

  it('queda no meio da fala: libera a página, pede para repetir e não mistura com a fala seguinte', async () => {
    const before = board.connections;
    board.speak(20_000, { end: false });
    await waitFor(() => eva.status() === 'recording', 'a página mostrar que está ouvindo');
    board.drop();
    await waitFor(() => eva.status() === 'idle', 'a página ser liberada');
    await waitFor(() => board.connections > before, 'a placa reconectar');
    await waitFor(() => eva.spoken().length > 0, 'o aviso falado');
    expect(eva.spoken().join()).toMatch(/caiu no meio.*repetir/i);

    await sleep(300);
    expect(eva.spoken()).toHaveLength(1);
    await eva.reset();
    board.speak(8_000);
    await waitFor(() => eva.events.some((e) => e.type === 'voice_interaction'), 'a resposta');
    expect(eva.sttSizes().at(-1)).toBe(8_000 + 44);
  }, 15_000);
});
