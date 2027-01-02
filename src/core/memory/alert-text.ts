import { pad2 } from './pt-datetime';

const LATE_AFTER_MS = 2 * 60_000;
const NAMES = { lembrete: 'Lembrete', despertador: 'Despertador', cronometro: 'Cronômetro' };

/**
 * Frase falada quando um alerta vence. Nunca diz "Eva": o microfone da placa ouviria o próprio
 * alerta como um pedido.
 */
export function buildAlertText(kind: keyof typeof NAMES, label: string, dueIso: string | undefined, now = new Date()): string {
  const due = dueIso ? new Date(dueIso) : now;
  const clock = `${pad2(due.getHours())}:${pad2(due.getMinutes())}`;
  if (now.getTime() - due.getTime() > LATE_AFTER_MS) {
    const sameDay = due.toDateString() === now.toDateString();
    const when = sameDay ? `as ${clock}` : `${pad2(due.getDate())}/${pad2(due.getMonth() + 1)} às ${clock}`;
    return `${NAMES[kind]} atrasado, era para ${when}: ${label}.`;
  }
  if (kind === 'cronometro') return `O cronômetro terminou: ${label}.`;
  return kind === 'despertador' ? `Despertador das ${clock}: ${label}.` : `Lembrete: ${label}.`;
}
