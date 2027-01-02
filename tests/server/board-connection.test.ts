import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { FakeBoard, VoiceServer, sleep, waitFor } from '../helpers/voice-server';

const eva = new VoiceServer();
const board = new FakeBoard();

beforeAll(async () => {
  await board.start();
  await eva.start({ ESP32_IP: `127.0.0.1:${board.port}`, ESP32_SILENCE_TIMEOUT_MS: '1500', ESP32_MAX_SPEECH_MS: '1500' });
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
    expect(eva.spoken().join()).toMatch(/cortada.*repetir/i);

    await sleep(300);
    expect(eva.spoken()).toHaveLength(1);
    await eva.reset();
    board.speak(8_000);
    await waitFor(() => eva.events.some((e) => e.type === 'voice_interaction'), 'a resposta');
    expect(eva.sttSizes().at(-1)).toBe(8_000 + 44);
  }, 15_000);

  it('placa travada com a conexão aberta: percebe o silêncio e reconecta', async () => {
    const before = board.connections;
    board.frozen = true;
    await waitFor(() => eva.events.some((e) => e.type === 'hw_status' && !e.connected), 'a página saber da queda');
    board.frozen = false;
    await waitFor(() => board.connections > before, 'a reconexão');
    await waitFor(() => eva.events.filter((e) => e.type === 'hw_status').at(-1)?.connected, 'a página saber da volta');
  }, 10_000);

  it('placa que nunca avisa o fim da fala: descarta, pede para repetir e continua ouvindo', async () => {
    board.speak(20_000, { end: false });
    await waitFor(() => eva.spoken().length > 0, 'o aviso falado');
    expect(eva.status()).toBe('idle');
    expect(eva.spoken().join()).toMatch(/repetir/i);
  }, 10_000);

  it('toque curto demais para ser fala: a página não fica presa em "ouvindo"', async () => {
    board.speak(400);
    await waitFor(() => eva.status() === 'idle', 'a página ser liberada');
    expect(eva.spoken()).toEqual([]);
  });

  it('serviço de voz fora do ar: a placa apita e a página fala com a voz do navegador', async () => {
    eva.setMode({ tts: 'down' });
    board.playedBytes = 0;
    board.speak(8_000);
    await waitFor(() => eva.events.some((e) => e.type === 'voice_interaction'), 'a resposta em texto');
    await waitFor(() => board.playedBytes > 0, 'o apito na placa');

    await eva.reset({ tts: 'down', sttText: '' });
    await eva.voice({ 'X-Voice-Trigger': 'button' });
    await waitFor(() => eva.events.some((e) => e.type === 'speak_text'), 'o aviso para a voz do navegador');
    expect(eva.events.find((e) => e.type === 'speak_text').text).toMatch(/não ouvi/i);
  });
});
