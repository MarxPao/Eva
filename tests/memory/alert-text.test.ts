import { describe, expect, it } from 'vitest';
import { buildAlertText } from '../../src/core/memory/alert-text';
import { hasEvaWakeWord } from '../../src/core/agent/barge-in';

const due = new Date(2026, 11, 3, 7, 0);
const after = (min: number) => new Date(due.getTime() + min * 60_000);

describe('Texto falado dos alertas', () => {
  it('na hora, diz só o necessário', () => {
    expect(buildAlertText('lembrete', 'regar as plantas', due.toISOString(), after(0))).toBe('Lembrete: regar as plantas.');
    expect(buildAlertText('despertador', 'Acordar', due.toISOString(), after(1))).toBe('Despertador das 07:00: Acordar.');
    expect(buildAlertText('cronometro', 'Bolo', due.toISOString(), after(0))).toBe('O cronômetro terminou: Bolo.');
  });

  it('atrasado, avisa de quando era', () => {
    expect(buildAlertText('lembrete', 'regar as plantas', due.toISOString(), after(30)))
      .toBe('Lembrete atrasado, era para as 07:00: regar as plantas.');
    expect(buildAlertText('despertador', 'Acordar', due.toISOString(), after(60 * 24)))
      .toBe('Despertador atrasado, era para 03/12 às 07:00: Acordar.');
  });

  it('não chama a Eva pelo nome: o microfone ouviria o próprio alerta como pedido', () => {
    for (const kind of ['lembrete', 'despertador', 'cronometro'] as const) {
      expect(hasEvaWakeWord(buildAlertText(kind, 'ligar', due.toISOString(), after(30)))).toBe(false);
    }
  });
});
