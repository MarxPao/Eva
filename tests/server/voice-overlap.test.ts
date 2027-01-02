import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { VoiceServer, sleep } from '../helpers/voice-server';

const eva = new VoiceServer();

beforeAll(async () => {
  await eva.start();
  await eva.openPage();
}, 30_000);
beforeEach(() => eva.reset());
afterAll(() => eva.dispose());

describe('Duas falas ao mesmo tempo', () => {
  const heard = () => eva.events.filter((e) => e.type === 'stt_heard' && e.accepted).map((e) => e.text);
  async function overlap(firstDelayMs: number) {
    eva.setMode({ sttText: 'Eva, qual a primeira pergunta?', sttDelayMs: firstDelayMs, llmDelayMs: 300 });
    const first = eva.voice();
    await sleep(200);
    eva.setMode({ sttText: 'Eva, qual a segunda pergunta?', llmText: 'Resposta da segunda.' });
    const second = eva.voice();
    const replies = [(await first).body, (await second).body];
    await sleep(100);
    return replies;
  }

  it('a transcrição mais lenta não troca a ordem das falas: vale a última', async () => {
    const [first, second] = await overlap(900);
    expect(heard()).toEqual(['Eva, qual a primeira pergunta?', 'Eva, qual a segunda pergunta?']);
    expect(first.aborted).toBe(true);
    expect(second.reply).toBe('Resposta da segunda.');
    expect(eva.spoken()).toEqual(['MP3:Resposta da segunda.']);
  });

  it('fala presa na transcrição não segura a seguinte e não volta depois dela', async () => {
    const [first, second] = await overlap(4_500);
    expect(second.reply).toBe('Resposta da segunda.');
    expect(first).toMatchObject({ ignored: true, reason: 'superseded' });
    expect(heard()).toEqual(['Eva, qual a segunda pergunta?']);
  }, 10_000);

  it('a mesma frase ouvida pelo computador e pela placa vira um pedido só', async () => {
    const [pc, placa] = await Promise.all([eva.voice(), eva.voice({ 'X-Voice-Source': 'esp32' })]);
    expect([pc.body.reason, placa.body.reason].filter((r) => r === 'duplicate')).toHaveLength(1);
    expect(heard()).toHaveLength(1);
    await sleep(100);
    expect(eva.spoken()).toHaveLength(1);
  });
});
