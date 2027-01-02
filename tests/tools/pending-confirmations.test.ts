import { describe, expect, it } from 'vitest';
import { PendingConfirmations, readConfirmationAnswer } from '../../src/core/tools/pending-confirmations';

const ask = (toolName: string) => ({ toolName, prompt: '?', parameters: { a: 1 } });

describe('Confirmações pendentes', () => {
  it('uma só por vez, de uso único, com prazo', () => {
    let now = 0;
    const pending = new PendingConfirmations(120_000, () => now);
    const a = pending.ask(ask('x'));
    const b = pending.ask(ask('y'));
    expect(a.id).not.toBe(b.id);
    expect(pending.take(a.id)).toBeNull();
    expect(pending.take(b.id, 'x')).toBeNull();
    expect(pending.take(undefined)).toBeNull();
    expect(pending.take(b.id)?.toolName).toBe('y');
    expect(pending.take(b.id)).toBeNull();

    const late = pending.ask(ask('z'));
    now = 120_001;
    expect(pending.current()).toBeNull();
    expect(pending.take(late.id)).toBeNull();
  });

  it('reconhece só respostas curtas de sim ou não', () => {
    for (const t of ['Sim.', 'sim, pode', 'Pode sim!', 'Confirmo', 'Ok']) expect(readConfirmationAnswer(t), t).toBe('sim');
    for (const t of ['Não.', 'não, cancela', 'Cancela', 'deixa pra lá']) expect(readConfirmationAnswer(t), t).toBe('nao');
    for (const t of ['pode tocar uma música', 'não esquece de regar', 'sim, e que horas são', 'cancela o timer', '']) {
      expect(readConfirmationAnswer(t), t).toBeNull();
    }
  });
});
