import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { VoiceServer, waitFor } from '../helpers/voice-server';

const eva = new VoiceServer();
const call = (destinatario: string) => ({ llmTool: { name: 'realizar_ligacao', args: { destinatario } }, llmText: 'Pronto, resultado dito.' });
const calls = async () =>
  (await eva.get('/api/actions')).recentActions.filter((a: any) => a.tipo === 'ligacao').map((a: any) => a.destino);
const askCall = async (number: string) => {
  await eva.reset(call(number)); // encerra a fala anterior
  const { body } = await eva.post('/api/chat', { message: `Liga para ${number}` });
  expect(body.requiresConfirmation).toBe(true);
  return body.pendingConfirmation;
};

beforeAll(async () => {
  await eva.start();
  await eva.openPage();
}, 30_000);
afterAll(() => eva.dispose());

describe('Confirmação de ação sensível', () => {
  beforeEach(() => eva.reset());

  it('vale só para o pedido que a gerou, uma vez, com os dados que a Eva mostrou', async () => {
    const before = (await calls()).length;
    const first = await askCall('11 90000-0001');
    const second = await askCall('11 90000-0002');

    // Sem número de pedido, ou com o do pedido anterior, nada acontece.
    expect((await eva.post('/api/chat', { confirmed: true, pendingConfirmation: { ...second, id: undefined } })).status).toBe(409);
    expect((await eva.post('/api/chat', { confirmed: true, confirmationId: first.id })).status).toBe(409);
    expect((await eva.post('/api/chat', { message: 'Sim', confirmed: true })).status).toBe(409);
    expect(await calls()).toHaveLength(before);

    const tampered = { ...second, parameters: { destinatario: '11 90000-0009' } };
    const ok = await eva.post('/api/chat', { confirmed: true, confirmationId: second.id, pendingConfirmation: tampered, streamAudio: true });
    expect(ok.body.reply).toBe('Pronto, resultado dito.');
    expect((await calls())[0]).toBe('(11) 90000-0002');
    await waitFor(() => eva.spoken().includes('MP3:Pronto, resultado dito.'), 'a fala do resultado');

    eva.events.length = 0;
    const again = await eva.post('/api/chat', { confirmed: true, confirmationId: second.id, streamAudio: true });
    expect(again.status).toBe(409);
    expect(again.body.reply).toMatch(/não vale mais.*[Pp]eça de novo/);
    await waitFor(() => eva.spoken().some((t) => t.includes('não vale mais')), 'o aviso falado');
    expect(await calls()).toHaveLength(before + 1);
  }, 20_000);

  it('"sim" falado não autoriza nem vira resposta inventada; "não" cancela', async () => {
    const before = (await calls()).length;
    const pending = await askCall('11 90000-0003');
    await eva.reset({ sttText: 'Eva, sim.', llmText: 'Feito, liguei!' });
    expect((await eva.voice()).body.reply).toMatch(/confirme na tela/i);
    expect(eva.spoken().join()).not.toContain('Feito');

    await eva.reset({ sttText: 'Eva, não, cancela.', llmText: 'Feito, liguei!' });
    expect((await eva.voice()).body.reply).toMatch(/não vou fazer/i);
    expect(eva.events.some((e) => e.type === 'confirmation_closed' && e.id === pending.id)).toBe(true);
    expect((await eva.post('/api/chat', { confirmed: true, confirmationId: pending.id })).status).toBe(409);
    expect(await calls()).toHaveLength(before);

    // Sem nada esperando, "sim" é conversa comum.
    await eva.reset({ sttText: 'Eva, sim.', llmText: 'Que bom!' });
    expect((await eva.voice()).body.reply).toBe('Que bom!');
  }, 20_000);
});
