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
});
