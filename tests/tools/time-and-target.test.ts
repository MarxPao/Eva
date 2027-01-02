process.env.EVA_STORE_PATH = ':memory:';
import { beforeEach, describe, expect, it } from 'vitest';
import { ToolExecutor } from '../../src/core/tools/tool-executor';
import { ToolRegistry } from '../../src/core/tools/tool-registry';
import { evaStore } from '../../src/core/memory/eva-store';
import { lifeOsStore } from '../../src/core/memory/life-os-store';
import { criarLembreteTool } from '../../src/tools/low-risk/criar-lembrete';
import { gerenciarCronometroTool, gerenciarDespertadorTool, gerenciarEventosTool } from '../../src/tools/low-risk/organizacao';

const registry = new ToolRegistry();
for (const t of [criarLembreteTool, gerenciarCronometroTool, gerenciarDespertadorTool, gerenciarEventosTool] as any[]) {
  registry.register(t);
}
const executor = new ToolExecutor(registry);
const run = async (name: string, params: object) =>
  (await executor.execute<any>(name, params, { interactionId: 't', timestamp: new Date() })).data;

beforeEach(() => {
  for (const a of lifeOsStore.listAlarms()) lifeOsStore.deleteAlarm(a.id);
  for (const t of lifeOsStore.listTimers(true)) lifeOsStore.deleteTimer(t.id);
});

describe('horário não entendido', () => {
  it('lembrete que nunca tocaria não é salvo e pede o horário', async () => {
    const before = evaStore.listReminders(true).length;
    for (const quando of ['mais tarde', 'amanhã', '01/01/2020 às 10:00']) {
      const out = await run('criar_lembrete', { texto: 'regar as plantas', quando });
      expect(out.sucesso, quando).toBe(false);
      expect(out.erro).toMatch(/Nada foi salvo.*hor[aá]rio/);
    }
    expect(evaStore.listReminders(true)).toHaveLength(before);
    expect((await run('criar_lembrete', { texto: 'regar', quando: 'daqui a 5 minutos' })).sucesso).toBe(true);
  });

  it('despertador e evento não viram 9 da manhã por conta própria', async () => {
    expect((await run('gerenciar_despertador', { acao: 'criar', horario: 'cedinho' })).sucesso).toBe(false);
    expect((await run('gerenciar_despertador', { acao: 'criar', horario: '25:70' })).sucesso).toBe(false);
    expect(lifeOsStore.listAlarms()).toHaveLength(0);
    expect((await run('gerenciar_eventos', { acao: 'criar', titulo: 'Aula', hora: 'de tardinha' })).sucesso).toBe(false);
    expect(lifeOsStore.findEventCandidates('Aula')).toHaveLength(0);
  });
});

describe('nome que não aponta para um só', () => {
  it('cronômetro: nome errado não mexe em outro; sem nome só vale se houver um', async () => {
    lifeOsStore.startTimer(60_000, 'Bolo');
    expect((await run('gerenciar_cronometro', { acao: 'cancelar', rotulo: 'Café' })).sucesso).toBe(false);
    expect(lifeOsStore.listTimers(false)).toHaveLength(1);
    expect((await run('gerenciar_cronometro', { acao: 'pausar', rotulo: 'cronômetro' })).cronometro.rotulo).toBe('Bolo');

    lifeOsStore.startTimer(60_000, 'Chá');
    expect((await run('gerenciar_cronometro', { acao: 'cancelar' })).mensagem).toMatch(/Bolo.*Chá|Chá.*Bolo/);
    expect(lifeOsStore.listTimers(false)).toHaveLength(2);
    expect((await run('gerenciar_cronometro', { acao: 'cancelar', rotulo: 'chá' })).sucesso).toBe(true);
  });

  it('despertador: pergunta qual quando há mais de um, e aceita o horário falado', async () => {
    await run('gerenciar_despertador', { acao: 'criar', horario: '07:00' });
    await run('gerenciar_despertador', { acao: 'criar', horario: '19:00' });
    const out = await run('gerenciar_despertador', { acao: 'remover', rotulo: 'despertador' });
    expect(out).toMatchObject({ sucesso: false });
    expect(out.mensagem).toMatch(/07:00.*19:00/);
    expect(lifeOsStore.listAlarms()).toHaveLength(2);
    expect((await run('gerenciar_despertador', { acao: 'remover', horario: '7 da noite' })).sucesso).toBe(true);
    expect(lifeOsStore.listAlarms().map((a) => a.horario)).toEqual(['07:00']);
  });
});
