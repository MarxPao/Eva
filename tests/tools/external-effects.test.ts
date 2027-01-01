import { beforeEach, describe, expect, it, vi } from 'vitest';

// Nenhum teste pode discar nem abrir aplicativo de verdade.
const launched = vi.hoisted(() => [] as string[][]);
vi.mock('child_process', async (original) => ({
  ...(await original<typeof import('child_process')>()),
  execFile: (cmd: string, args: string[], ...rest: any[]) => {
    launched.push([cmd, ...args]);
    rest.at(-1)(cmd === 'adb' ? new Error('sem adb') : null, { stdout: '', stderr: '' });
  },
}));

import { AgentEngine } from '../../src/core/agent/agent-engine';
import { actionsStore } from '../../src/core/memory/actions-store';
import { evaStore } from '../../src/core/memory/eva-store';
import { lifeOsStore } from '../../src/core/memory/life-os-store';
import { FallbackOrchestrator } from '../../src/core/providers/fallback-orchestrator';
import { LLMCompletionResult, LLMProvider } from '../../src/core/providers/types';
import { ToolExecutor } from '../../src/core/tools/tool-executor';
import { createDefaultToolRegistry, realizarLigacaoTool } from '../../src/tools';

const registry = createDefaultToolRegistry();
const executor = new ToolExecutor(registry);
const ctx = { interactionId: 't', timestamp: new Date() };
const run = (tool: string, params: object) => executor.execute<any>(tool, params, ctx);
const approve = (r: Awaited<ReturnType<typeof run>>) =>
  executor.execute<any>(r.confirmation!.toolName, r.confirmation!.parameters, { ...ctx, confirmed: true });

const usage = { inputTokens: 1, outputTokens: 1 };
const says = (content: string): LLMCompletionResult => ({ content, usage, provider: 'm', model: 'm', latencyMs: 1 });
const calls = (name: string, args: Record<string, unknown>): LLMCompletionResult => ({
  content: null,
  toolCalls: [{ id: 'c1', name, rawArguments: JSON.stringify(args), parsedArguments: args }],
  usage,
  provider: 'm',
  model: 'm',
  latencyMs: 1,
});
function engineWith(...replies: LLMCompletionResult[]) {
  const generate = vi.fn<LLMProvider['generate']>();
  for (const r of replies) generate.mockResolvedValueOnce(r);
  const llm: LLMProvider = { name: 'm', model: 'm', generate, isHealthy: async () => true };
  return { generate, engine: new AgentEngine({ llmOrchestrator: new FallbackOrchestrator(llm), registry, executor }) };
}

beforeEach(() => {
  launched.length = 0;
  for (const c of actionsStore.listContacts()) actionsStore.removeContact(c.id);
  for (const e of lifeOsStore.listEvents()) lifeOsStore.deleteEvent(e.id);
  for (const b of lifeOsStore.listBills()) lifeOsStore.deleteBill(b.id);
});

describe('Ações com efeito externo só acontecem com confirmação', () => {
  it('ligação, WhatsApp e compra pedidas pelo modelo param na confirmação', async () => {
    actionsStore.upsertContact({ nome: 'Ana Lima', telefone: '11 90000-0001' });
    for (const [tool, params] of [
      ['realizar_ligacao', { destinatario: 'ana' }],
      ['realizar_ligacao', { destinatario: 'ana', canal: 'whatsapp', mensagemWhatsapp: 'oi' }],
      ['realizar_ligacao', { destinatario: '11 90000-0009' }],
      ['acionar_compra_app', { produto: 'pizza' }],
    ] as const) {
      expect((await run(tool, params)).status).toBe('confirmation_required');
    }
    expect(launched).toEqual([]);
  });

  it('a confirmação da ligação mostra o contato encontrado, não só o nome falado', async () => {
    actionsStore.upsertContact({ nome: 'Ana Lima', telefone: '11 90000-0001' });
    const asked = await run('realizar_ligacao', { destinatario: 'ana' });
    expect(asked.confirmation?.prompt).toContain('Ana Lima');
    expect((await approve(asked)).data.nome).toBe('Ana Lima');
    expect(launched.length).toBeGreaterThan(0);
  });

  it('uma confirmação vale só para a ação confirmada, não para a próxima que o modelo pedir', async () => {
    const { engine } = engineWith(calls('realizar_ligacao', { destinatario: '11 90000-0009' }));
    const result = await engine.confirmAction({
      toolName: 'destrancar_fechadura',
      prompt: '?',
      parameters: { porta: 'principal' },
    });
    expect(launched).toEqual([]);
    expect(result.requiresConfirmation).toBe(true);
    expect(result.pendingConfirmation?.toolName).toBe('realizar_ligacao');
  });

  it('se a ação confirmada falha, o modelo é informado da falha', async () => {
    const { engine, generate } = engineWith(says('Não consegui.'));
    await engine.confirmAction({ toolName: 'destrancar_fechadura', prompt: '?', parameters: {} });
    const sent = generate.mock.calls[0][0].map((m) => m.content).join('\n');
    expect(sent).toContain('FALHOU');
    expect(sent).not.toContain('confirmada e executada com resultado');
  });
});

describe('Apagar contato, conta ou evento', () => {
  const seed = {
    gerenciar_contatos: () => actionsStore.upsertContact({ nome: 'Ana Lima', telefone: '11 90000-0001' }),
    gerenciar_eventos: () => lifeOsStore.addEvent({ titulo: 'Dentista' }),
    gerenciar_contas: () => lifeOsStore.addBill({ nome: 'Luz', vencimento: 'amanhã' }),
  };
  const count = () =>
    actionsStore.listContacts().length + lifeOsStore.listEvents().length + lifeOsStore.listBills().length;

  it.each([
    ['gerenciar_contatos', { acao: 'remover', nome: 'ana' }, 'Ana Lima'],
    ['gerenciar_eventos', { acao: 'remover', titulo: 'dentista' }, 'Dentista'],
    ['gerenciar_contas', { acao: 'remover', nome: 'luz' }, 'Luz'],
  ] as const)('%s pede confirmação com o nome do item e só então apaga', async (tool, params, label) => {
    seed[tool]();
    const asked = await run(tool, params);
    expect(asked.status).toBe('confirmation_required');
    expect(asked.confirmation?.prompt).toContain(label);
    expect(count()).toBe(1);

    expect((await approve(asked)).data.sucesso).toBe(true);
    expect(count()).toBe(0);
  });

  it('o item apagado é o que foi confirmado, mesmo que outro parecido surja antes do "sim"', async () => {
    lifeOsStore.addEvent({ titulo: 'Reunião geral', data: 'amanhã' });
    const asked = await run('gerenciar_eventos', { acao: 'remover', titulo: 'reunião' });
    lifeOsStore.addEvent({ titulo: 'Reunião', data: 'hoje' });
    await approve(asked);
    expect(lifeOsStore.listEvents().map((e) => e.titulo)).toEqual(['Reunião']);
  });

  it('item inexistente responde que não encontrou, sem pedir confirmação', async () => {
    for (const [tool, params] of [
      ['gerenciar_contatos', { acao: 'remover', nome: 'zé' }],
      ['gerenciar_eventos', { acao: 'remover', titulo: 'zé' }],
      ['gerenciar_contas', { acao: 'remover', nome: 'zé' }],
      ['gerenciar_contas', { acao: 'remover' }],
    ] as const) {
      const res = await run(tool, params);
      expect(res.status).toBe('success');
      expect(res.data.sucesso).toBe(false);
    }
  });

  it('listar e criar continuam sem confirmação', async () => {
    expect((await run('gerenciar_contas', { acao: 'adicionar', nome: 'Gás' })).data.sucesso).toBe(true);
    expect((await run('gerenciar_contas', { acao: 'listar' })).status).toBe('success');
    expect((await run('gerenciar_eventos', { acao: 'criar', titulo: 'X' })).data.sucesso).toBe(true);
    expect((await run('gerenciar_contatos', { acao: 'listar' })).status).toBe('success');
  });
});

describe('Nome ambíguo: pergunta em vez de escolher o primeiro', () => {
  const expectQuestion = (res: Awaited<ReturnType<typeof run>>, ...options: string[]) => {
    expect(res.status).toBe('success');
    expect(res.data.sucesso).toBe(false);
    for (const o of options) expect(res.data.mensagem).toContain(o);
  };

  it('ligação e remoção de contato', async () => {
    actionsStore.upsertContact({ nome: 'Carlos Lima', telefone: '11 90000-0001' });
    actionsStore.upsertContact({ nome: 'Carlos Souza', telefone: '11 90000-0002' });
    expectQuestion(await run('realizar_ligacao', { destinatario: 'carlos' }), 'Carlos Lima', 'Carlos Souza');
    expectQuestion(await run('gerenciar_contatos', { acao: 'remover', nome: 'carlos' }), 'Carlos Lima', 'Carlos Souza');

    // O botão de ligar da página chama a ferramenta direto: também não pode escolher sozinho.
    const direct = await realizarLigacaoTool.execute({ destinatario: 'carlos' }, { ...ctx, confirmed: true });
    expect(direct.sucesso).toBe(false);
    expect(launched).toEqual([]);

    expect((await run('realizar_ligacao', { destinatario: 'carlos souza' })).confirmation?.prompt).toContain('Carlos Souza');
  });

  it('nome exato não é ambíguo', async () => {
    actionsStore.upsertContact({ nome: 'Ana', telefone: '11 90000-0001' });
    actionsStore.upsertContact({ nome: 'Ana Paula', telefone: '11 90000-0002' });
    expect((await run('realizar_ligacao', { destinatario: 'ana' })).confirmation?.parameters.destinatario).toBe('Ana');
  });

  it('eventos de mesmo nome se resolvem pela data', async () => {
    lifeOsStore.addEvent({ titulo: 'Consulta', data: 'hoje' });
    const tomorrow = lifeOsStore.addEvent({ titulo: 'Consulta', data: 'amanhã' });
    expectQuestion(await run('gerenciar_eventos', { acao: 'remover', titulo: 'consulta' }), 'Consulta', tomorrow.data);
    const asked = await run('gerenciar_eventos', { acao: 'remover', titulo: 'consulta', data: 'amanhã' });
    await approve(asked);
    expect(lifeOsStore.listEvents().map((e) => e.id)).not.toContain(tomorrow.id);
    expect(lifeOsStore.listEvents()).toHaveLength(1);
  });

  it('contas: pagar e remover', async () => {
    lifeOsStore.addBill({ nome: 'Cartão azul', vencimento: 'amanhã' });
    lifeOsStore.addBill({ nome: 'Cartão verde', vencimento: 'amanhã' });
    for (const acao of ['pagar', 'remover']) {
      expectQuestion(await run('gerenciar_contas', { acao, nome: 'cartão' }), 'Cartão azul', 'Cartão verde');
    }
    expect(lifeOsStore.listBills().every((b) => !b.pago)).toBe(true);
    expect((await run('gerenciar_contas', { acao: 'pagar', nome: 'cartão azul' })).data.sucesso).toBe(true);
  });
});

describe('Trocar dado que já existe', () => {
  const add = (extra: object) => run('gerenciar_contatos', { acao: 'adicionar', ...extra });

  it('telefone de contato existente: confirma mostrando o antigo e o novo', async () => {
    expect((await add({ nome: 'Ana Lima', telefone: '11 90000-0001', apelido: 'Aninha' })).data.sucesso).toBe(true);

    for (const nome of ['ana lima', 'aninha']) {
      const asked = await add({ nome, telefone: '11 90000-0002' });
      expect(asked.status).toBe('confirmation_required');
      for (const text of ['Ana Lima', '(11) 90000-0001', '(11) 90000-0002']) {
        expect(asked.confirmation?.prompt).toContain(text);
      }
      expect(actionsStore.listContacts()[0].telefoneFormatado).toBe('(11) 90000-0001');
    }

    await approve(await add({ nome: 'ana lima', telefone: '11 90000-0002' }));
    expect(actionsStore.listContacts().map((c) => c.telefoneFormatado)).toEqual(['(11) 90000-0002']);
  });

  it('apelido existente também não é trocado em silêncio', async () => {
    await add({ nome: 'Ana', telefone: '11 90000-0001', apelido: 'Aninha' });
    const asked = await add({ nome: 'Ana', telefone: '11 90000-0001', apelido: 'Nana' });
    expect(asked.confirmation?.prompt).toMatch(/Aninha.*Nana/);
  });

  it('contato novo, repetido igual ou só completado segue direto', async () => {
    await add({ nome: 'Ana', telefone: '11 90000-0001' });
    for (const extra of [
      { nome: 'Ana Paula', telefone: '11 90000-0003' },
      { nome: 'Ana', telefone: '(11) 90000-0001' },
      { nome: 'Ana', telefone: '11 90000-0001', apelido: 'Nana' },
    ]) {
      expect((await add(extra)).data.sucesso).toBe(true);
    }
    expect(actionsStore.listContacts()).toHaveLength(2);
  });

  it('evento, conta e lembrete de mesmo nome criam outro item, sem tocar no anterior', async () => {
    await run('gerenciar_eventos', { acao: 'criar', titulo: 'Consulta', data: 'hoje', hora: '10:00' });
    await run('gerenciar_eventos', { acao: 'criar', titulo: 'Consulta', data: 'amanhã', hora: '11:00' });
    expect(lifeOsStore.listEvents().map((e) => e.hora).sort()).toEqual(['10:00', '11:00']);

    await run('gerenciar_contas', { acao: 'adicionar', nome: 'Luz', valor: 10, vencimento: 'amanhã' });
    await run('gerenciar_contas', { acao: 'adicionar', nome: 'Luz', valor: 20, vencimento: 'amanhã' });
    expect(lifeOsStore.listBills().map((b) => b.valor).sort()).toEqual([10, 20]);

    const before = evaStore.listReminders(true).length;
    await run('criar_lembrete', { texto: 'remédio', quando: 'daqui a 5 minutos' });
    await run('criar_lembrete', { texto: 'remédio', quando: 'daqui a 9 minutos' });
    expect(evaStore.listReminders(true)).toHaveLength(before + 2);
  });

  it('memória: trocar um fato salvo confirma mostrando o antigo e o novo', async () => {
    const save = (valor: string, chave = 'cafe_preferido') => run('salvar_memoria', { chave, valor });
    expect((await save('sem açúcar')).data.sucesso).toBe(true);
    expect((await save(' sem açúcar ')).data.sucesso).toBe(true);
    expect((await save('chá', 'bebida')).data.sucesso).toBe(true);

    const asked = await save('com leite');
    expect(asked.status).toBe('confirmation_required');
    expect(asked.confirmation?.prompt).toMatch(/sem açúcar.*com leite/);
    expect(evaStore.getFacts().cafe_preferido.value).toBe('sem açúcar');

    await approve(asked);
    expect(evaStore.getFacts().cafe_preferido.value).toBe('com leite');
  });
});
