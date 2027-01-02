import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { EvaStore } from '../../src/core/memory/eva-store';
import { LifeOsStore, normalizeDatePt, normalizeTimePt, parseDurationMs } from '../../src/core/memory/life-os-store';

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

  it('"dia 31" cai no próximo mês que tem dia 31', () => {
    expect(normalizeDatePt('dia 31', new Date(2026, 1, 10))).toBe('2026-03-31');
    expect(normalizeDatePt('dia 30', new Date(2026, 0, 31))).toBe('2026-03-30');
    expect(normalizeDatePt('dia 1', new Date(2026, 11, 15))).toBe('2027-01-01');
  });

  it('aceita data ISO acompanhada de horário', () => {
    expect(normalizeDatePt('2026-12-10T15:00:00', new Date(2026, 11, 2))).toBe('2026-12-10');
    expect(normalizeDatePt('2026-12-10 15:00', new Date(2026, 11, 2))).toBe('2026-12-10');
  });

  it('entende o período do dia nos horários', () => {
    expect(normalizeTimePt('3 da tarde')).toBe('15:00');
    expect(normalizeTimePt('8h30 da noite')).toBe('20:30');
    expect(normalizeTimePt('7 e meia da manhã')).toBe('07:30');
    expect(normalizeTimePt('meio-dia')).toBe('12:00');
    expect(normalizeTimePt('meia-noite')).toBe('00:00');
    for (const [raw, out] of [['7h', '07:00'], ['7h30', '07:30'], ['07:30', '07:30'], ['18', '18:00'], ['', '09:00']]) {
      expect(normalizeTimePt(raw)).toBe(out);
    }
  });

  it('despertador recorrente só toca nos dias escolhidos', () => {
    const wed = new Date(2026, 11, 2, 10, 0); // quarta-feira
    const next = (diasSemana: string) => {
      const d = new Date(life.addAlarm({ horario: '07:00', diasSemana, now: wed }).proximoDisparoIso!);
      return [d.getDate(), d.getHours()];
    };
    expect(next('seg,qua,sex')).toEqual([4, 7]);
    expect(next('sábado e domingo')).toEqual([5, 7]);
    expect(next('fim de semana')).toEqual([5, 7]);
    expect(next('quarta')).toEqual([9, 7]);
    expect(next('segunda a sexta')).toEqual([3, 7]);
    expect(next('uteis')).toEqual([3, 7]);
    expect(next('todos')).toEqual([3, 7]);
    expect(next('')).toEqual([3, 7]);
  });

  it('pedido sem alvo não apaga, marca nem paga o primeiro item', () => {
    life.addEvent({ titulo: 'Dentista' });
    life.addAlarm({ horario: '07:00' });
    life.addTask('Pilhas');
    life.addShoppingItem('Leite');
    life.addBill({ nome: 'Luz', vencimento: 'amanhã' });
    for (const empty of ['', '   ']) {
      expect(life.deleteEvent(empty)).toBe(false);
      expect(life.deleteAlarm(empty)).toBe(false);
      expect(life.toggleAlarm(empty)).toBeNull();
      expect(life.deleteTask(empty)).toBe(false);
      expect(life.checkTask(empty)).toBeNull();
      expect(life.deleteShoppingItem(empty)).toBe(false);
      expect(life.toggleShoppingItem(empty)).toBeNull();
      expect(life.deleteBill(empty)).toBe(false);
      expect(life.payBill(empty)).toBeNull();
    }
  });

  it('remover por nome prefere o título exato ao parecido', () => {
    life.addEvent({ titulo: 'Reunião de equipe', data: 'hoje' });
    life.addEvent({ titulo: 'Reunião', data: 'amanhã' });
    expect(life.deleteEvent('reuniao')).toBe(true);
    expect(life.listEvents().map((e) => e.titulo)).toEqual(['Reunião de equipe']);
  });

  it('botão de um cronômetro já encerrado não age sobre outro', () => {
    const old = life.startTimer(60_000, 'Café');
    life.startTimer(600_000, 'Forno');
    life.controlTimer(old.id, 'cancelar');
    expect(life.controlTimer(old.id, 'cancelar')).toBeNull();
    expect(life.listTimers()).toHaveLength(1);
  });

  it('eventos futuros continuam visíveis mesmo com muitos eventos passados', () => {
    const now = new Date(2026, 11, 2, 10, 0);
    for (let i = 0; i < 70; i++) life.addEvent({ titulo: `Antigo ${i}`, data: '2026-01-10', now });
    life.addEvent({ titulo: 'Consulta', data: '2026-12-20', now });
    const events = life.listEvents(undefined, now);
    expect(events).toHaveLength(60);
    expect(events.at(-1)?.titulo).toBe('Consulta');
    expect(life.deleteEvent('antigo 3')).toBe(true);
  });

  it('conta recorrente do dia 31 vence no último dia do mês seguinte', () => {
    const now = new Date(2026, 0, 31, 10, 0);
    life.addBill({ nome: 'Aluguel', vencimento: '2026-01-31', recorrente: true, now });
    expect(life.payBill('aluguel', now)?.nextRecurring?.vencimento).toBe('2026-02-28');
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

  it('despertador diário atrasado toca uma vez e não pula o próximo dia', () => {
    const day = (d: number, h: number, m: number, sec = 0) => new Date(2026, 11, d, h, m, sec);
    life.addAlarm({ horario: '07:00', diasSemana: 'todos', now: day(1, 20, 0) });
    // O computador ficou desligado e só voltou 30 s antes do horário do dia seguinte.
    expect(life.checkDueAlarms(day(3, 6, 59, 30))).toHaveLength(1);
    expect(life.checkDueAlarms(day(3, 6, 59, 32))).toHaveLength(0);
    expect(life.checkDueAlarms(day(3, 7, 0, 1))).toHaveLength(1);
    expect(life.checkDueAlarms(day(3, 7, 0, 3))).toHaveLength(0);
    expect(new Date(life.listAlarms()[0].proximoDisparoIso!)).toEqual(day(4, 7, 0));
  });
});
