const WEEKDAYS: Record<string, number> = {
  domingo: 0,
  segunda: 1,
  terca: 2,
  quarta: 3,
  quinta: 4,
  sexta: 5,
  sabado: 6,
};
const WEEKDAY_ABBREVIATIONS = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sab'];

export function normSearch(text: string): string {
  return (text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

export function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatDateIso(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/**
 * Converte expressões de data em pt-BR ("hoje", "amanhã", "dia 15", "10/12", "2026-12-10", "sexta")
 * para YYYY-MM-DD.
 */
export function normalizeDatePt(raw: string, now: Date = new Date()): string {
  const txt = normSearch(raw || 'hoje');
  const base = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  if (!txt || txt === 'hoje') return formatDateIso(base);
  if (txt.includes('depois de amanha')) {
    base.setDate(base.getDate() + 2);
    return formatDateIso(base);
  }
  if (txt.includes('amanha')) {
    base.setDate(base.getDate() + 1);
    return formatDateIso(base);
  }

  // YYYY-MM-DD, com ou sem horário em seguida
  const isoMatch = txt.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)/);
  if (isoMatch) {
    return `${isoMatch[1]}-${pad2(Number(isoMatch[2]))}-${pad2(Number(isoMatch[3]))}`;
  }

  // DD/MM/YYYY ou DD/MM
  const brMatch = txt.match(/(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{2,4}))?/);
  if (brMatch) {
    const day = Number(brMatch[1]);
    const month = Number(brMatch[2]);
    let year = brMatch[3] ? Number(brMatch[3]) : now.getFullYear();
    if (year < 100) year += 2000;
    const candidate = new Date(year, month - 1, day);
    if (!brMatch[3] && candidate.getTime() < base.getTime()) {
      candidate.setFullYear(candidate.getFullYear() + 1);
    }
    return formatDateIso(candidate);
  }

  // "dia 15"
  const dayOnly = txt.match(/\bdia\s+(\d{1,2})\b/);
  if (dayOnly) {
    const day = Math.min(31, Math.max(1, Number(dayOnly[1])));
    // Pula os meses que não têm esse dia (ex: 31 em fevereiro).
    let month = now.getMonth();
    let candidate = new Date(now.getFullYear(), month, day);
    while (candidate.getDate() !== day || candidate.getTime() < base.getTime()) {
      month++;
      candidate = new Date(now.getFullYear(), month, day);
    }
    return formatDateIso(candidate);
  }

  // Dias da semana
  for (const [name, targetDow] of Object.entries(WEEKDAYS)) {
    if (txt.includes(name)) {
      let diff = (targetDow - base.getDay() + 7) % 7;
      if (diff === 0) diff = 7;
      base.setDate(base.getDate() + diff);
      return formatDateIso(base);
    }
  }

  return formatDateIso(base);
}

/**
 * Lê um horário falado ou escrito ("18:30", "7h30", "às 9 da noite", "meio-dia").
 * Com `allowBareNumber`, aceita também só o número ("7").
 */
export function parseClockPt(raw: string, allowBareNumber = false): { hour: number; minute: number } | null {
  const txt = normSearch(raw);
  const halfPast = /\be meia\b/.test(txt) ? 30 : 0;
  if (/\bmeio[\s-]dia\b/.test(txt)) return { hour: 12, minute: halfPast };
  if (/\bmeia[\s-]noite\b/.test(txt)) return { hour: 0, minute: halfPast };

  const m =
    txt.match(/(?<!\d)(\d{1,2}):(\d{2})/) ||
    txt.match(/\b(\d{1,2})\s*h(?:oras?|rs|s)?\s*(\d{2})?\b/) ||
    txt.match(/\bas\s+(\d{1,2})\b(?!\/)/) ||
    txt.match(/\b(\d{1,2})(?:\s+e\s+meia)?\s+da\s+(?:manha|tarde|noite|madrugada)\b/) ||
    (allowBareNumber ? txt.match(/(\d{1,2})/) : null);
  if (!m) return null;

  let hour = Number(m[1]);
  const minute = m[2] ? Number(m[2]) : halfPast;
  if (/\b(tarde|noite)\b/.test(txt) && hour >= 1 && hour < 12) hour += 12;
  else if (/\b(noite|madrugada)\b/.test(txt) && hour === 12) hour = 0;
  if (hour > 23 || minute > 59) return null;
  return { hour, minute };
}

/**
 * Normaliza horários ("7h", "7h30", "07:30", "3 da tarde") para HH:MM.
 * Sem horário nenhum vale 09:00. Recusa o que não entende: inventar um horário faria o alarme tocar na hora errada.
 */
export function normalizeTimePt(raw: string): string {
  if (!raw.trim()) return '09:00';
  const clock = parseClockPt(raw, true);
  if (!clock) throw new Error(`Nada foi salvo: não entendi o horário "${raw}". Diga, por exemplo, "07:30".`);
  return `${pad2(clock.hour)}:${pad2(clock.minute)}`;
}

/** Indica se o texto escolhe um dia, e não só um horário. */
export function mentionsDatePt(raw: string): boolean {
  const txt = normSearch(raw);
  return (
    /\bamanha\b|\bdia\s+\d{1,2}\b|\b\d{1,2}\/\d{1,2}\b|^\d{4}-\d{1,2}-\d{1,2}(?!\d)/.test(txt) ||
    Object.keys(WEEKDAYS).some((name) => txt.includes(name))
  );
}

/**
 * Dias da semana (0 = domingo) de uma recorrência: "todos", "uteis", "seg,qua,sex", "segunda a sexta".
 * Devolve null quando o texto não restringe os dias.
 */
export function parseWeekdaysPt(raw: string): Set<number> | null {
  const txt = normSearch(raw);
  if (/\buteis\b|\butil\b/.test(txt)) return new Set([1, 2, 3, 4, 5]);
  if (/\b(fim|fins|final|finais) de semana\b/.test(txt)) return new Set([0, 6]);

  const dow = (word: string) => WEEKDAY_ABBREVIATIONS.indexOf(word.slice(0, 3));
  const day = '(dom|seg|ter|qua|qui|sex|sab)[a-z]*(?:-feira)?';
  const days = new Set<number>();
  const range = txt.match(new RegExp(`\\b${day}\\s+(?:a|ate)\\s+${day}`));
  if (range) {
    const end = dow(range[2]);
    for (let d = dow(range[1]); ; d = (d + 1) % 7) {
      days.add(d);
      if (d === end) break;
    }
  }
  for (const m of txt.matchAll(new RegExp(`\\b${day}`, 'g'))) days.add(dow(m[1]));
  return days.size > 0 ? days : null;
}
