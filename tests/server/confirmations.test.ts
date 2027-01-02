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

  it('ligar e comprar pelos botões da página também perguntam antes', async () => {
    const before = (await eva.get('/api/actions')).recentActions.length;
    for (const [route, body] of [
      ['/api/actions/call', { destinatario: '11 90000-0004' }],
      ['/api/actions/shop', { produto: 'café' }],
    ] as const) {
      const asked = await eva.post(route, body);
      expect(asked.status).toBe(409);
      expect(asked.body.confirmation.prompt).toMatch(/^Posso/);
    }
    expect((await eva.get('/api/actions')).recentActions).toHaveLength(before);

    // A confirmação de uma compra não serve para ligar.
    const shop = (await eva.post('/api/actions/shop', { produto: 'café' })).body.confirmation;
    expect((await eva.post('/api/actions/call', { confirmationId: shop.id })).status).toBe(409);
    expect((await eva.post('/api/actions/shop', { confirmationId: shop.id })).body.sucesso).toBe(true);
  });
});

describe('Formulário de contatos', () => {
  const save = (body: object) => eva.post('/api/actions/contacts', body);
  const contacts = async () => (await eva.get('/api/actions')).contacts;

  it('mostra o que vai trocar e só troca depois do sim', async () => {
    // Um contato novo entra direto.
    const saved = await save({ nome: 'Bia Teste', telefone: '11 90000-0010', apelido: 'Bibi', categoria: 'Trabalho', whatsapp: false });
    expect(saved.body.success).toBe(true);

    // Repetir o mesmo cadastro não apaga categoria nem WhatsApp.
    await save({ nome: 'Bia Teste', telefone: '11 90000-0010' });
    expect((await contacts())[0]).toMatchObject({ categoria: 'Trabalho', whatsapp: false, apelido: 'Bibi' });

    const change = { nome: 'bia teste', telefone: '11 90000-0011', apelido: 'Bia', categoria: 'Família', whatsapp: true };
    const asked = await save(change);
    expect(asked.status).toBe(409);
    for (const text of ['90000-0010', '90000-0011', 'Bibi', 'Trabalho', 'Família', 'WhatsApp']) {
      expect(asked.body.confirmation.prompt).toContain(text);
    }
    expect((await contacts())[0]).toMatchObject({ telefoneFormatado: '(11) 90000-0010', categoria: 'Trabalho' });

    // O "sim" salva o que foi mostrado, não o que vier junto.
    const ok = await save({ ...change, telefone: '11 90000-0099', confirmationId: asked.body.confirmation.id });
    expect(ok.body.contact).toMatchObject({ telefoneFormatado: '(11) 90000-0011', categoria: 'Família', whatsapp: true });
    expect(await contacts()).toHaveLength(1);
  });

  it('a pergunta antiga não vale depois de uma nova', async () => {
    const old = (await save({ nome: 'Bia Teste', telefone: '11 90000-0012' })).body.confirmation;
    const latest = (await save({ nome: 'Bia Teste', telefone: '11 90000-0013' })).body.confirmation;
    expect((await save({ confirmationId: old.id })).status).toBe(409);
    expect((await contacts())[0].telefoneFormatado).toBe('(11) 90000-0011');
    expect((await save({ confirmationId: latest.id })).body.contact.telefoneFormatado).toBe('(11) 90000-0013');
  });

  it('apagar contato também pergunta', async () => {
    const id = (await contacts())[0].id;
    const remove = async (body: object) => {
      const res = await fetch(`${eva.base}/api/actions/contacts`, { method: 'DELETE', body: JSON.stringify(body) });
      return { status: res.status, body: (await res.json()) as any };
    };
    const asked = await remove({ id });
    expect(asked.status).toBe(409);
    expect(asked.body.confirmation.prompt).toContain('Bia Teste');
    expect(await contacts()).toHaveLength(1);
    expect((await remove({ confirmationId: asked.body.confirmation.id })).body.success).toBe(true);
    expect(await contacts()).toHaveLength(0);
  });
});
