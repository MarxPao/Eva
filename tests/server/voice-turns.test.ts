import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { VoiceServer, sleep } from '../helpers/voice-server';

const eva = new VoiceServer();

beforeAll(async () => {
  await eva.start();
  await eva.openPage();
}, 30_000);
beforeEach(() => eva.reset());
afterAll(() => eva.dispose());

describe('Áudio vazio', () => {
  it('quem apertou o botão ouve que nada foi entendido', async () => {
    for (const body of [new Uint8Array(4000), new Uint8Array(20)]) {
      await eva.reset({ sttText: '' });
      await eva.post('/api/pipeline/voice', body, { 'X-Wake-Word-Mode': 'direct', 'X-Voice-Trigger': 'button' });
      await sleep(100);
      expect(eva.spoken().join()).toMatch(/não ouvi/i);
    }
  });

  it('na escuta contínua, silêncio e ruído não fazem a Eva falar sozinha', async () => {
    eva.setMode({ sttText: '' });
    await eva.voice({ 'X-Wake-Word-Mode': 'required' });
    await eva.voice({ 'X-Wake-Word-Mode': 'direct' }); // janela logo após uma resposta
    await sleep(100);
    expect(eva.spoken()).toEqual([]);
  });
});

describe('Áudio que a placa manda por HTTP, sem dizer o modo', () => {
  it('conversa da sala sem chamar a Eva não vira comando', async () => {
    eva.setMode({ sttText: 'Apaga a luz da sala agora.' });
    const { body } = await eva.post('/api/pipeline/voice', new Uint8Array(4000).fill(9));
    expect(body).toMatchObject({ ignored: true, reason: 'missing_wake_word' });
    expect(eva.spoken()).toEqual([]);
  });
});

describe('Interrupção de um turno demorado', () => {
  it('pedido novo cancela o anterior mesmo depois de vários segundos pensando', async () => {
    eva.setMode({ llmDelayMs: 7_000, llmText: 'Resposta antiga e atrasada.' });
    const first = eva.post('/api/chat', { message: 'Me conta uma história', streamAudio: true });
    await sleep(4_500); // mais que a janela inicial de fala
    eva.setMode({ llmText: 'Resposta nova.' });
    await eva.post('/api/chat', { message: 'Deixa pra lá, que dia é hoje', streamAudio: true });
    expect((await first).body.reply).toBe('');
    await sleep(100);
    expect(eva.spoken()).toEqual(['MP3:Resposta nova.']);
  }, 15_000);
});

describe('Resposta lenta', () => {
  it('avisa que ainda está pensando e depois responde', async () => {
    eva.setMode({ llmDelayMs: 7_000 });
    await eva.voice();
    await sleep(100);
    expect(eva.spoken()[0]).toMatch(/um momento/i);
    expect(eva.spoken().at(-1)).toContain('Paris');
    await eva.reset();
    await eva.voice();
    await sleep(100);
    expect(eva.spoken()).toEqual(['MP3:A capital da França é Paris.']);
  }, 15_000);
});
