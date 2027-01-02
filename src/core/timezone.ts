const DEFAULT_TIMEZONE = 'America/Sao_Paulo';

/** Fuso do usuário: EVA_TIMEZONE, se for válido, ou o de Brasília. */
export function getUserTimezone(): string {
  const chosen = process.env.EVA_TIMEZONE?.trim();
  if (!chosen) return DEFAULT_TIMEZONE;
  try {
    new Intl.DateTimeFormat('pt-BR', { timeZone: chosen });
    return chosen;
  } catch {
    console.warn(`[AVISO] EVA_TIMEZONE inválido; usando ${DEFAULT_TIMEZONE}.`);
    return DEFAULT_TIMEZONE;
  }
}

/**
 * Alarmes, lembretes e agenda fazem conta com a hora local do processo. Sem isto, um computador
 * configurado em outro fuso tocaria o despertador das 7h em outra hora.
 */
export function applyUserTimezone(): void {
  process.env.TZ = getUserTimezone();
}
