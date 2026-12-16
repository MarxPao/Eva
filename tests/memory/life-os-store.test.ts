import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { EvaStore } from '../../src/core/memory/eva-store';
import { LifeOsStore, normalizeDatePt, parseDurationMs } from '../../src/core/memory/life-os-store';

describe('LifeOsStore (Agenda, Despertadores, Cronômetros, Tarefas, Compras e Contas)', () => {
  let eva: EvaStore;
  let life: LifeOsStore;

  beforeEach(() => {
    eva = new EvaStore(':memory:');
    life = new LifeOsStore(eva.getDatabase());
  });

  afterEach(() => {
    eva.close();
  });

  it('interpreta datas e durações em português corretamente', () => {
    const base = new Date(2026, 11, 2, 10, 0, 0); // 2026-12-02
    expect(normalizeDatePt('hoje', base)).toBe('2026-12-02');
    expect(normalizeDatePt('amanhã', base)).toBe('2026-12-03');
    expect(normalizeDatePt('dia 15', base)).toBe('2026-12-15');
    expect(normalizeDatePt('10/12', base)).toBe('2026-12-10');

    expect(parseDurationMs('5 minutos')).toBe(300_000);
    expect(parseDurationMs('45 segundos')).toBe(45_000);
    expect(parseDurationMs('1 hora e meia')).toBe(5_400_000);
    expect(parseDurationMs('1h 20m')).toBe(4_800_000);
  });

  it('gerencia eventos, despertadores com disparo e cronômetros com pausa/retomada', () => {
    const base = new Date(2026, 11, 2, 10, 0, 0);

    const ev = life.addEvent({ titulo: 'Dentista', data: 'amanhã', hora: '14:30', local: 'Centro', now: base });
    expect(ev.data).toBe('2026-12-03');
    expect(life.listEvents('amanhã', base)).toHaveLength(1);

    const alm = life.addAlarm({ horario: '10:05', rotulo: 'Remédio', diasSemana: 'todos', now: base });
    expect(alm.ativo).toBe(true);
    expect(life.checkDueAlarms(new Date(base.getTime() + 60_000))).toHaveLength(0);
    const firedAlarms = life.checkDueAlarms(new Date(base.getTime() + 6 * 60_000));
    expect(firedAlarms).toHaveLength(1);
    expect(firedAlarms[0].rotulo).toBe('Remédio');
    // Recorrente continua ativo para o próximo dia
    expect(life.listAlarms()[0].ativo).toBe(true);

    const tmr = life.startTimer(60_000, 'Café', base);
    const paused = life.controlTimer(tmr.id, 'pausar', new Date(base.getTime() + 20_000));
    expect(paused?.status).toBe('pausado');
    expect(paused?.restanteMs).toBe(40_000);
    const resumed = life.controlTimer(tmr.id, 'retomar', new Date(base.getTime() + 30_000));
    expect(resumed?.status).toBe('rodando');
    const firedTimers = life.checkDueTimers(new Date(base.getTime() + 75_000));
    expect(firedTimers).toHaveLength(1);
    expect(firedTimers[0].rotulo).toBe('Café');
  });

  it('suporta check verbal em tarefas, lista de compras e contas/boletos recorrentes', () => {
    const base = new Date(2026, 11, 2, 10, 0, 0);

    life.addTask('Comprar pilhas para o controle', 'alta');
    const checked = life.checkTask('comprar pilhas', true);
    expect(checked?.concluida).toBe(true);

    life.addShoppingItem('Leite integral', '2L', 'Mercado');
    life.addShoppingItem('Café em pó', '500g', 'Mercado');
    const bought = life.toggleShoppingItem('leite', true);
    expect(bought?.comprado).toBe(true);
    expect(life.clearBoughtShoppingItems()).toBe(1);
    expect(life.listShoppingItems(true)).toHaveLength(1);

    const bill = life.addBill({ nome: 'Conta de Luz', valor: 185.5, vencimento: '2026-12-05', recorrente: true, now: base });
    expect(bill.statusCalculado).toBe('proximo');
    const paidRes = life.payBill('luz', base);
    expect(paidRes?.paid.pago).toBe(true);
    expect(paidRes?.nextRecurring?.vencimento).toBe('2027-01-05');
    expect(life.getSnapshot(base).summary.totalPendingBills).toBe(185.5);
  });
});
