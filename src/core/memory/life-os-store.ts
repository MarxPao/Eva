import { EventEmitter } from 'events';
import { DatabaseSync } from 'node:sqlite';
import { evaStore } from './eva-store';
import { formatDateIso, normalizeDatePt, normalizeTimePt, normSearch, pad2, parseClockPt, parseWeekdaysPt } from './pt-datetime';

export { formatDateIso, normalizeDatePt, normalizeTimePt };

export interface CalendarEvent {
  id: string;
  titulo: string;
  data: string; // YYYY-MM-DD
  hora: string; // HH:MM
  local: string;
  notas: string;
  criadoEm: string;
}

export interface AlarmItem {
  id: string;
  horario: string; // HH:MM
  rotulo: string;
  diasSemana: string; // '' | 'todos' | 'uteis' | 'seg,qua,sex'
  ativo: boolean;
  proximoDisparoIso?: string;
  ultimoDisparoIso?: string;
  criadoEm: string;
}

export interface TimerItem {
  id: string;
  rotulo: string;
  duracaoMs: number;
  restanteMs: number;
  terminaEmIso?: string;
  status: 'rodando' | 'pausado' | 'concluido' | 'cancelado';
  criadoEm: string;
}

export interface TaskItem {
  id: string;
  titulo: string;
  prioridade: 'baixa' | 'media' | 'alta';
  concluida: boolean;
  concluidaEm?: string;
  criadoEm: string;
}

export interface ShoppingItem {
  id: string;
  item: string;
  quantidade: string;
  categoria: string;
  comprado: boolean;
  criadoEm: string;
}

export interface BillItem {
  id: string;
  nome: string;
  valor: number;
  vencimento: string; // YYYY-MM-DD
  recorrente: boolean;
  pago: boolean;
  pagoEm?: string;
  codigoBarras?: string;
  criadoEm: string;
  statusCalculado: 'pago' | 'vencido' | 'vence_hoje' | 'proximo' | 'futuro';
  diasParaVencimento: number;
}

/**
 * Converte durações em pt-BR ("5 minutos", "1h30", "45 segundos", "2m 30s", "1 hora e meia") para ms.
 */
export function parseDurationMs(raw: string): number {
  const txt = normSearch(raw);
  if (!txt) return 0;

  if (/meia\s+hora/.test(txt)) return 30 * 60_000;
  if (/1\s*hora\s+e\s+meia|uma\s+hora\s+e\s+meia/.test(txt)) return 90 * 60_000;

  let totalMs = 0;
  const regex = /(\d+(?:[.,]\d+)?)\s*(horas?|h|minutos?|min|m|segundos?|seg|s)\b/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(txt)) !== null) {
    const num = Number(match[1].replace(',', '.'));
    const unit = match[2];
    if (!Number.isFinite(num) || num <= 0) continue;
    if (unit.startsWith('h')) totalMs += num * 3_600_000;
    else if (unit.startsWith('m')) totalMs += num * 60_000;
    else totalMs += num * 1_000;
  }

  if (totalMs === 0) {
    const plainNum = Number(txt.replace(',', '.'));
    if (Number.isFinite(plainNum) && plainNum > 0) {
      totalMs = plainNum * 60_000; // assume minutos se vier número puro
    }
  }

  return Math.round(totalMs);
}

function computeNextAlarmIso(horario: string, diasSemana: string, now: Date = new Date()): string {
  const [hh, mm] = normalizeTimePt(horario).split(':').map(Number);
  const candidate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hh, mm, 0, 0);
  if (candidate.getTime() <= now.getTime()) {
    candidate.setDate(candidate.getDate() + 1);
  }
  const days = parseWeekdaysPt(diasSemana);
  while (days && !days.has(candidate.getDay())) {
    candidate.setDate(candidate.getDate() + 1);
  }
  return candidate.toISOString();
}

/**
 * Procura por id, depois por nome exato e só então por parte do nome.
 * Um pedido vazio não corresponde a nada: sem isso, apagar "" apagaria o primeiro item.
 */
function findItem<T extends { id: string }>(items: T[], idOrQuery: string, getName: (item: T) => string): T | undefined {
  const q = normSearch(idOrQuery);
  if (!q) return undefined;
  return (
    items.find((i) => i.id === idOrQuery) ||
    items.find((i) => normSearch(getName(i)) === q) ||
    items.find((i) => normSearch(getName(i)).includes(q))
  );
}

/** Todos os itens a que um nome falado pode se referir; mais de um significa ambiguidade. */
function findCandidates<T extends { id: string }>(items: T[], idOrQuery: string, getName: (item: T) => string): T[] {
  const q = normSearch(idOrQuery);
  if (!q) return [];
  const byId = items.filter((i) => i.id === idOrQuery);
  if (byId.length > 0) return byId;
  const exact = items.filter((i) => normSearch(getName(i)) === q);
  return exact.length > 0 ? exact : items.filter((i) => normSearch(getName(i)).includes(q));
}

export class LifeOsStore extends EventEmitter {
  private readonly db: DatabaseSync;

  constructor(database?: DatabaseSync) {
    super();
    this.db = database ?? evaStore.getDatabase();
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        titulo TEXT NOT NULL,
        data TEXT NOT NULL,
        hora TEXT NOT NULL DEFAULT '09:00',
        local TEXT NOT NULL DEFAULT '',
        notas TEXT NOT NULL DEFAULT '',
        criado_em TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_data ON events(data, hora);

      CREATE TABLE IF NOT EXISTS alarms (
        id TEXT PRIMARY KEY,
        horario TEXT NOT NULL,
        rotulo TEXT NOT NULL DEFAULT 'Despertador',
        dias_semana TEXT NOT NULL DEFAULT '',
        ativo INTEGER NOT NULL DEFAULT 1,
        proximo_disparo_iso TEXT DEFAULT NULL,
        ultimo_disparo_iso TEXT DEFAULT NULL,
        criado_em TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS timers (
        id TEXT PRIMARY KEY,
        rotulo TEXT NOT NULL DEFAULT 'Cronômetro',
        duracao_ms INTEGER NOT NULL,
        restante_ms INTEGER NOT NULL,
        termina_em_iso TEXT DEFAULT NULL,
        status TEXT NOT NULL DEFAULT 'rodando',
        criado_em TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        titulo TEXT NOT NULL,
        prioridade TEXT NOT NULL DEFAULT 'media',
        concluida INTEGER NOT NULL DEFAULT 0,
        concluida_em TEXT DEFAULT NULL,
        criado_em TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS shopping_items (
        id TEXT PRIMARY KEY,
        item TEXT NOT NULL,
        quantidade TEXT NOT NULL DEFAULT '1',
        categoria TEXT NOT NULL DEFAULT 'Geral',
        comprado INTEGER NOT NULL DEFAULT 0,
        criado_em TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS bills (
        id TEXT PRIMARY KEY,
        nome TEXT NOT NULL,
        valor REAL NOT NULL DEFAULT 0,
        vencimento TEXT NOT NULL,
        recorrente INTEGER NOT NULL DEFAULT 0,
        pago INTEGER NOT NULL DEFAULT 0,
        pago_em TEXT DEFAULT NULL,
        codigo_barras TEXT DEFAULT NULL,
        criado_em TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bills_venc ON bills(pago, vencimento);
    `);
  }

  private notifyUpdate(module: string): void {
    this.emit('update', { module, snapshot: this.getSnapshot() });
  }

  // =========================================================================
  // 1. EVENTOS / AGENDA
  // =========================================================================
  public addEvent(params: {
    titulo: string;
    data?: string;
    hora?: string;
    local?: string;
    notas?: string;
    now?: Date;
  }): CalendarEvent {
    const now = params.now ?? new Date();
    const ev: CalendarEvent = {
      id: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      titulo: params.titulo.trim(),
      data: normalizeDatePt(params.data || 'hoje', now),
      hora: normalizeTimePt(params.hora || '09:00'),
      local: (params.local || '').trim(),
      notas: (params.notas || '').trim(),
      criadoEm: now.toISOString(),
    };
    this.db
      .prepare('INSERT INTO events (id, titulo, data, hora, local, notas, criado_em) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(ev.id, ev.titulo, ev.data, ev.hora, ev.local, ev.notas, ev.criadoEm);
    this.notifyUpdate('events');
    return ev;
  }

  public listEvents(dateFilter?: string, now: Date = new Date()): CalendarEvent[] {
    let rows: any[];
    if (dateFilter && dateFilter.trim() && normSearch(dateFilter) !== 'todos') {
      const targetIso = normalizeDatePt(dateFilter, now);
      rows = this.db
        .prepare('SELECT id, titulo, data, hora, local, notas, criado_em FROM events WHERE data = ? ORDER BY hora ASC')
        .all(targetIso) as any[];
    } else {
      rows = this.db
        .prepare(
          // Os próximos eventos têm prioridade; os passados mais recentes completam o limite.
          `SELECT * FROM (
             SELECT id, titulo, data, hora, local, notas, criado_em FROM events
             ORDER BY data >= ?1 DESC, CASE WHEN data >= ?1 THEN data END ASC, data DESC, hora ASC LIMIT 60
           ) ORDER BY data ASC, hora ASC`
        )
        .all(formatDateIso(now)) as any[];
    }
    return rows.map((r) => ({
      id: r.id,
      titulo: r.titulo,
      data: r.data,
      hora: r.hora,
      local: r.local,
      notas: r.notas,
      criadoEm: r.criado_em,
    }));
  }

  public findEventCandidates(idOrQuery: string, data?: string, now: Date = new Date()): CalendarEvent[] {
    const rows = this.db
      .prepare('SELECT id, titulo, data, hora, local, notas, criado_em AS criadoEm FROM events ORDER BY data ASC, hora ASC')
      .all() as unknown as CalendarEvent[];
    const onDate = data?.trim() ? rows.filter((e) => e.data === normalizeDatePt(data, now)) : rows;
    return findCandidates(onDate, idOrQuery, (e) => e.titulo);
  }

  public deleteEvent(idOrQuery: string): boolean {
    const clean = (idOrQuery || '').trim();
    const res = this.db.prepare('DELETE FROM events WHERE id = ?').run(clean);
    if (Number(res.changes) > 0) {
      this.notifyUpdate('events');
      return true;
    }
    const rows = this.db.prepare('SELECT id, titulo FROM events ORDER BY data ASC, hora ASC').all() as Array<{
      id: string;
      titulo: string;
    }>;
    const match = findItem(rows, clean, (e) => e.titulo);
    if (!match) return false;
    this.db.prepare('DELETE FROM events WHERE id = ?').run(match.id);
    this.notifyUpdate('events');
    return true;
  }

  // =========================================================================
  // 2. DESPERTADORES
  // =========================================================================
  public addAlarm(params: {
    horario: string;
    rotulo?: string;
    diasSemana?: string;
    now?: Date;
  }): AlarmItem {
    const now = params.now ?? new Date();
    const horario = normalizeTimePt(params.horario);
    const diasSemana = (params.diasSemana || '').trim();
    const proximoDisparoIso = computeNextAlarmIso(horario, diasSemana, now);
    const alarm: AlarmItem = {
      id: `alm_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      horario,
      rotulo: (params.rotulo || 'Despertador').trim(),
      diasSemana,
      ativo: true,
      proximoDisparoIso,
      criadoEm: now.toISOString(),
    };
    this.db
      .prepare(
        `INSERT INTO alarms (id, horario, rotulo, dias_semana, ativo, proximo_disparo_iso, criado_em)
         VALUES (?, ?, ?, ?, 1, ?, ?)`
      )
      .run(alarm.id, alarm.horario, alarm.rotulo, alarm.diasSemana, alarm.proximoDisparoIso || null, alarm.criadoEm);
    this.notifyUpdate('alarms');
    return alarm;
  }

  public listAlarms(): AlarmItem[] {
    const rows = this.db
      .prepare(
        'SELECT id, horario, rotulo, dias_semana, ativo, proximo_disparo_iso, ultimo_disparo_iso, criado_em FROM alarms ORDER BY horario ASC'
      )
      .all() as any[];
    return rows.map((r) => ({
      id: r.id,
      horario: r.horario,
      rotulo: r.rotulo,
      diasSemana: r.dias_semana,
      ativo: Boolean(r.ativo),
      ...(r.proximo_disparo_iso ? { proximoDisparoIso: r.proximo_disparo_iso } : {}),
      ...(r.ultimo_disparo_iso ? { ultimoDisparoIso: r.ultimo_disparo_iso } : {}),
      criadoEm: r.criado_em,
    }));
  }

  /** Despertadores a que o nome ou o horário falado pode se referir; sem nenhum dos dois, todos. */
  public findAlarmCandidates(name?: string, time?: string): AlarmItem[] {
    const all = this.listAlarms();
    const clock = time?.trim() ? parseClockPt(time, true) : null;
    const atTime = (list: AlarmItem[]) =>
      clock ? list.filter((a) => a.horario === `${pad2(clock.hour)}:${pad2(clock.minute)}`) : list;
    if (!name?.trim()) return time?.trim() && !clock ? [] : atTime(all);
    const named = findCandidates(all, name, (a) => a.rotulo);
    return named.length > 0 ? atTime(named) : clock ? atTime(all) : [];
  }

  /** Cronômetros ativos a que o nome pode se referir; sem nome (ou só "cronômetro"), todos. */
  public findTimerCandidates(name?: string, now: Date = new Date()): TimerItem[] {
    const active = this.listTimers(false, now);
    const named = findCandidates(active, name || '', (t) => t.rotulo);
    const generic = /^(o |meu )?(cronometro|timer|temporizador)?$/.test(normSearch(name || ''));
    return named.length === 0 && generic ? active : named;
  }

  public toggleAlarm(idOrQuery: string, forceActive?: boolean, now: Date = new Date()): AlarmItem | null {
    const all = this.listAlarms();
    const target = findItem(all, idOrQuery, (a) => a.rotulo) || findItem(all, idOrQuery, (a) => a.horario);
    if (!target) return null;

    const nextActive = typeof forceActive === 'boolean' ? forceActive : !target.ativo;
    const nextIso = nextActive ? computeNextAlarmIso(target.horario, target.diasSemana, now) : null;
    this.db
      .prepare('UPDATE alarms SET ativo = ?, proximo_disparo_iso = ? WHERE id = ?')
      .run(nextActive ? 1 : 0, nextIso, target.id);
    this.notifyUpdate('alarms');
    return { ...target, ativo: nextActive, ...(nextIso ? { proximoDisparoIso: nextIso } : {}) };
  }

  public deleteAlarm(idOrQuery: string): boolean {
    const all = this.listAlarms();
    const target = findItem(all, idOrQuery, (a) => a.rotulo) || findItem(all, idOrQuery, (a) => a.horario);
    if (!target) return false;
    this.db.prepare('DELETE FROM alarms WHERE id = ?').run(target.id);
    this.notifyUpdate('alarms');
    return true;
  }

  public checkDueAlarms(now: Date = new Date()): AlarmItem[] {
    const nowMs = now.getTime();
    const active = this.listAlarms().filter((a) => a.ativo && a.proximoDisparoIso);
    const triggered: AlarmItem[] = [];

    for (const alarm of active) {
      const targetMs = Date.parse(alarm.proximoDisparoIso!);
      if (!Number.isFinite(targetMs) || targetMs > nowMs) continue;

      triggered.push(alarm);
      const isRecurring = Boolean(alarm.diasSemana && alarm.diasSemana.trim().length > 0);
      if (isRecurring) {
        const nextIso = computeNextAlarmIso(alarm.horario, alarm.diasSemana, now);
        this.db
          .prepare('UPDATE alarms SET proximo_disparo_iso = ?, ultimo_disparo_iso = ? WHERE id = ?')
          .run(nextIso, now.toISOString(), alarm.id);
      } else {
        this.db
          .prepare('UPDATE alarms SET ativo = 0, proximo_disparo_iso = NULL, ultimo_disparo_iso = ? WHERE id = ?')
          .run(now.toISOString(), alarm.id);
      }
    }

    if (triggered.length > 0) this.notifyUpdate('alarms');
    return triggered;
  }

  // =========================================================================
  // 3. CRONÔMETROS / TEMPORIZADORES
  // =========================================================================
  public startTimer(duracaoMs: number, rotulo = 'Cronômetro', now: Date = new Date()): TimerItem {
    const safeDur = Math.max(1000, Math.round(duracaoMs));
    const terminaEmIso = new Date(now.getTime() + safeDur).toISOString();
    const timer: TimerItem = {
      id: `tmr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      rotulo: (rotulo || 'Cronômetro').trim(),
      duracaoMs: safeDur,
      restanteMs: safeDur,
      terminaEmIso,
      status: 'rodando',
      criadoEm: now.toISOString(),
    };
    this.db
      .prepare(
        `INSERT INTO timers (id, rotulo, duracao_ms, restante_ms, termina_em_iso, status, criado_em)
         VALUES (?, ?, ?, ?, ?, 'rodando', ?)`
      )
      .run(timer.id, timer.rotulo, timer.duracaoMs, timer.restanteMs, terminaEmIso, timer.criadoEm);
    this.notifyUpdate('timers');
    return timer;
  }

  public listTimers(includeFinished = false, now: Date = new Date()): TimerItem[] {
    const sql = includeFinished
      ? 'SELECT id, rotulo, duracao_ms, restante_ms, termina_em_iso, status, criado_em FROM timers ORDER BY criado_em DESC LIMIT 20'
      : "SELECT id, rotulo, duracao_ms, restante_ms, termina_em_iso, status, criado_em FROM timers WHERE status IN ('rodando', 'pausado') ORDER BY criado_em DESC";
    const rows = this.db.prepare(sql).all() as any[];
    const nowMs = now.getTime();
    return rows.map((r) => {
      let restanteMs = Number(r.restante_ms);
      if (r.status === 'rodando' && r.termina_em_iso) {
        restanteMs = Math.max(0, Date.parse(r.termina_em_iso) - nowMs);
      }
      return {
        id: r.id,
        rotulo: r.rotulo,
        duracaoMs: Number(r.duracao_ms),
        restanteMs,
        ...(r.termina_em_iso ? { terminaEmIso: r.termina_em_iso } : {}),
        status: r.status,
        criadoEm: r.criado_em,
      };
    });
  }

  public controlTimer(
    idOrQuery: string | undefined,
    action: 'pausar' | 'retomar' | 'cancelar',
    now: Date = new Date()
  ): TimerItem | null {
    const active = this.listTimers(false, now);
    if (active.length === 0) return null;
    const q = normSearch(idOrQuery || '');
    // Um nome que não bate não pode mexer em outro cronômetro; sem nome, só vale se houver um.
    const target = q ? findItem(active, idOrQuery!, (t) => t.rotulo) : active.length === 1 ? active[0] : undefined;
    if (!target) return null;

    if (action === 'pausar' && target.status === 'rodando') {
      const rem = target.terminaEmIso ? Math.max(0, Date.parse(target.terminaEmIso) - now.getTime()) : target.restanteMs;
      this.db
        .prepare("UPDATE timers SET status = 'pausado', restante_ms = ?, termina_em_iso = NULL WHERE id = ?")
        .run(rem, target.id);
      this.notifyUpdate('timers');
      return { ...target, status: 'pausado', restanteMs: rem, terminaEmIso: undefined };
    }
    if (action === 'retomar' && target.status === 'pausado') {
      const endIso = new Date(now.getTime() + Math.max(1000, target.restanteMs)).toISOString();
      this.db
        .prepare("UPDATE timers SET status = 'rodando', termina_em_iso = ? WHERE id = ?")
        .run(endIso, target.id);
      this.notifyUpdate('timers');
      return { ...target, status: 'rodando', terminaEmIso: endIso };
    }
    if (action === 'cancelar') {
      this.db
        .prepare("UPDATE timers SET status = 'cancelado', restante_ms = 0, termina_em_iso = NULL WHERE id = ?")
        .run(target.id);
      this.notifyUpdate('timers');
      return { ...target, status: 'cancelado', restanteMs: 0, terminaEmIso: undefined };
    }
    return target;
  }

  public deleteTimer(id: string): boolean {
    const res = this.db.prepare('DELETE FROM timers WHERE id = ?').run(id);
    if (Number(res.changes) > 0) {
      this.notifyUpdate('timers');
      return true;
    }
    return false;
  }

  public checkDueTimers(now: Date = new Date()): TimerItem[] {
    const nowMs = now.getTime();
    const running = this.listTimers(false, now).filter((t) => t.status === 'rodando' && t.terminaEmIso);
    const done: TimerItem[] = [];

    for (const t of running) {
      if (Date.parse(t.terminaEmIso!) <= nowMs) {
        this.db.prepare("UPDATE timers SET status = 'concluido', restante_ms = 0 WHERE id = ?").run(t.id);
        done.push({ ...t, status: 'concluido', restanteMs: 0 });
      }
    }

    if (done.length > 0) this.notifyUpdate('timers');
    return done;
  }

  // =========================================================================
  // 4. LISTA DE TAREFAS (COM CHECK VERBAL)
  // =========================================================================
  public addTask(titulo: string, prioridade: 'baixa' | 'media' | 'alta' = 'media'): TaskItem {
    const task: TaskItem = {
      id: `tsk_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      titulo: titulo.trim(),
      prioridade,
      concluida: false,
      criadoEm: new Date().toISOString(),
    };
    this.db
      .prepare('INSERT INTO tasks (id, titulo, prioridade, concluida, criado_em) VALUES (?, ?, ?, 0, ?)')
      .run(task.id, task.titulo, task.prioridade, task.criadoEm);
    this.notifyUpdate('tasks');
    return task;
  }

  public listTasks(includeDone = true): TaskItem[] {
    const sql = includeDone
      ? 'SELECT id, titulo, prioridade, concluida, concluida_em, criado_em FROM tasks ORDER BY concluida ASC, criado_em DESC'
      : 'SELECT id, titulo, prioridade, concluida, concluida_em, criado_em FROM tasks WHERE concluida = 0 ORDER BY criado_em DESC';
    const rows = this.db.prepare(sql).all() as any[];
    return rows.map((r) => ({
      id: r.id,
      titulo: r.titulo,
      prioridade: r.prioridade,
      concluida: Boolean(r.concluida),
      ...(r.concluida_em ? { concluidaEm: r.concluida_em } : {}),
      criadoEm: r.criado_em,
    }));
  }

  public checkTask(idOrQuery: string, concluida?: boolean): TaskItem | null {
    const all = this.listTasks(true);
    const q = normSearch(idOrQuery);
    const target =
      findItem(all, idOrQuery, (t) => t.titulo) ||
      all.find((t) => q.split(/\s+/).filter((w) => w.length >= 3).some((w) => normSearch(t.titulo).includes(w)));
    if (!target) return null;

    const nextDone = typeof concluida === 'boolean' ? concluida : !target.concluida;
    const doneAt = nextDone ? new Date().toISOString() : null;
    this.db
      .prepare('UPDATE tasks SET concluida = ?, concluida_em = ? WHERE id = ?')
      .run(nextDone ? 1 : 0, doneAt, target.id);
    this.notifyUpdate('tasks');
    return { ...target, concluida: nextDone, ...(doneAt ? { concluidaEm: doneAt } : {}) };
  }

  public deleteTask(idOrQuery: string): boolean {
    const all = this.listTasks(true);
    const target = findItem(all, idOrQuery, (t) => t.titulo);
    if (!target) return false;
    this.db.prepare('DELETE FROM tasks WHERE id = ?').run(target.id);
    this.notifyUpdate('tasks');
    return true;
  }

  // =========================================================================
  // 5. LISTA DE COMPRAS
  // =========================================================================
  public addShoppingItem(item: string, quantidade = '1', categoria = 'Geral'): ShoppingItem {
    const entry: ShoppingItem = {
      id: `shp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      item: item.trim(),
      quantidade: (quantidade || '1').trim(),
      categoria: (categoria || 'Geral').trim(),
      comprado: false,
      criadoEm: new Date().toISOString(),
    };
    this.db
      .prepare('INSERT INTO shopping_items (id, item, quantidade, categoria, comprado, criado_em) VALUES (?, ?, ?, ?, 0, ?)')
      .run(entry.id, entry.item, entry.quantidade, entry.categoria, entry.criadoEm);
    this.notifyUpdate('shopping');
    return entry;
  }

  public listShoppingItems(includeBought = true): ShoppingItem[] {
    const sql = includeBought
      ? 'SELECT id, item, quantidade, categoria, comprado, criado_em FROM shopping_items ORDER BY comprado ASC, criado_em DESC'
      : 'SELECT id, item, quantidade, categoria, comprado, criado_em FROM shopping_items WHERE comprado = 0 ORDER BY criado_em DESC';
    const rows = this.db.prepare(sql).all() as any[];
    return rows.map((r) => ({
      id: r.id,
      item: r.item,
      quantidade: r.quantidade,
      categoria: r.categoria,
      comprado: Boolean(r.comprado),
      criadoEm: r.criado_em,
    }));
  }

  public toggleShoppingItem(idOrQuery: string, comprado?: boolean): ShoppingItem | null {
    const all = this.listShoppingItems(true);
    const target = findItem(all, idOrQuery, (s) => s.item);
    if (!target) return null;

    const nextBought = typeof comprado === 'boolean' ? comprado : !target.comprado;
    this.db.prepare('UPDATE shopping_items SET comprado = ? WHERE id = ?').run(nextBought ? 1 : 0, target.id);
    this.notifyUpdate('shopping');
    return { ...target, comprado: nextBought };
  }

  public clearBoughtShoppingItems(): number {
    const res = this.db.prepare('DELETE FROM shopping_items WHERE comprado = 1').run();
    const removed = Number(res.changes || 0);
    if (removed > 0) this.notifyUpdate('shopping');
    return removed;
  }

  public deleteShoppingItem(idOrQuery: string): boolean {
    const all = this.listShoppingItems(true);
    const target = findItem(all, idOrQuery, (s) => s.item);
    if (!target) return false;
    this.db.prepare('DELETE FROM shopping_items WHERE id = ?').run(target.id);
    this.notifyUpdate('shopping');
    return true;
  }

  // =========================================================================
  // 6. CONTAS & BOLETOS
  // =========================================================================
  private hydrateBill(r: any, now: Date = new Date()): BillItem {
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const [y, m, d] = String(r.vencimento || formatDateIso(now)).split('-').map(Number);
    const dueMs = new Date(y, (m || 1) - 1, d || 1).getTime();
    const diffDays = Math.round((dueMs - todayStart) / 86_400_000);
    const pago = Boolean(r.pago);

    let statusCalculado: BillItem['statusCalculado'] = 'futuro';
    if (pago) statusCalculado = 'pago';
    else if (diffDays < 0) statusCalculado = 'vencido';
    else if (diffDays === 0) statusCalculado = 'vence_hoje';
    else if (diffDays <= 5) statusCalculado = 'proximo';

    return {
      id: r.id,
      nome: r.nome,
      valor: Number(r.valor || 0),
      vencimento: r.vencimento,
      recorrente: Boolean(r.recorrente),
      pago,
      ...(r.pago_em ? { pagoEm: r.pago_em } : {}),
      ...(r.codigo_barras ? { codigoBarras: r.codigo_barras } : {}),
      criadoEm: r.criado_em,
      statusCalculado,
      diasParaVencimento: diffDays,
    };
  }

  public addBill(params: {
    nome: string;
    valor?: number;
    vencimento: string;
    recorrente?: boolean;
    codigoBarras?: string;
    now?: Date;
  }): BillItem {
    const now = params.now ?? new Date();
    const id = `bil_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const vencimento = normalizeDatePt(params.vencimento, now);
    const valor = Number.isFinite(Number(params.valor)) ? Number(params.valor) : 0;
    const recorrente = params.recorrente ? 1 : 0;
    const criadoEm = now.toISOString();

    this.db
      .prepare(
        `INSERT INTO bills (id, nome, valor, vencimento, recorrente, pago, codigo_barras, criado_em)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?)`
      )
      .run(id, params.nome.trim(), valor, vencimento, recorrente, params.codigoBarras || null, criadoEm);

    this.notifyUpdate('bills');
    return this.hydrateBill(
      { id, nome: params.nome.trim(), valor, vencimento, recorrente, pago: 0, codigo_barras: params.codigoBarras, criado_em: criadoEm },
      now
    );
  }

  public listBills(includePaid = true, now: Date = new Date()): BillItem[] {
    const sql = includePaid
      ? 'SELECT id, nome, valor, vencimento, recorrente, pago, pago_em, codigo_barras, criado_em FROM bills ORDER BY pago ASC, vencimento ASC'
      : 'SELECT id, nome, valor, vencimento, recorrente, pago, pago_em, codigo_barras, criado_em FROM bills WHERE pago = 0 ORDER BY vencimento ASC';
    const rows = this.db.prepare(sql).all() as any[];
    return rows.map((r) => this.hydrateBill(r, now));
  }

  /** Contas pendentes têm prioridade: o histórico pago só conta quando nenhuma pendente corresponde. */
  public findBillCandidates(idOrQuery: string, vencimento?: string, now: Date = new Date()): BillItem[] {
    const due = vencimento?.trim() ? normalizeDatePt(vencimento, now) : '';
    const bills = this.listBills(true, now).filter((b) => !due || b.vencimento === due);
    const pending = findCandidates(bills.filter((b) => !b.pago), idOrQuery, (b) => b.nome);
    return pending.length > 0 ? pending : findCandidates(bills, idOrQuery, (b) => b.nome);
  }

  public payBill(idOrQuery: string, now: Date = new Date()): { paid: BillItem; nextRecurring?: BillItem } | null {
    const pending = this.listBills(false, now);
    const target = findItem(pending, idOrQuery, (b) => b.nome);
    if (!target) return null;

    const pagoEm = now.toISOString();
    this.db.prepare('UPDATE bills SET pago = 1, pago_em = ? WHERE id = ?').run(pagoEm, target.id);

    let nextRecurring: BillItem | undefined;
    if (target.recorrente) {
      const [y, m, d] = target.vencimento.split('-').map(Number);
      // Mês seguinte, no último dia quando ele não tem o dia do vencimento (ex: 31/01 -> 28/02).
      const nextDate = new Date(y, m, Math.min(d, new Date(y, m + 1, 0).getDate()));
      nextRecurring = this.addBill({
        nome: target.nome,
        valor: target.valor,
        vencimento: formatDateIso(nextDate),
        recorrente: true,
        now,
      });
    } else {
      this.notifyUpdate('bills');
    }

    return {
      paid: { ...target, pago: true, pagoEm, statusCalculado: 'pago' },
      nextRecurring,
    };
  }

  public deleteBill(idOrQuery: string): boolean {
    const all = this.listBills(true);
    const target = findItem(all, idOrQuery, (b) => b.nome);
    if (!target) return false;
    this.db.prepare('DELETE FROM bills WHERE id = ?').run(target.id);
    this.notifyUpdate('bills');
    return true;
  }

  public getSnapshot(now: Date = new Date()) {
    const events = this.listEvents(undefined, now);
    const alarms = this.listAlarms();
    const timers = this.listTimers(false, now);
    const tasks = this.listTasks(true);
    const shopping = this.listShoppingItems(true);
    const bills = this.listBills(true, now);

    const pendingBills = bills.filter((b) => !b.pago);
    const totalPendingBills = Number(pendingBills.reduce((acc, b) => acc + b.valor, 0).toFixed(2));
    const overdueBillsCount = pendingBills.filter((b) => b.statusCalculado === 'vencido').length;
    const dueSoonBillsCount = pendingBills.filter(
      (b) => b.statusCalculado === 'vence_hoje' || b.statusCalculado === 'proximo'
    ).length;

    return {
      events,
      alarms,
      timers,
      tasks,
      shopping,
      bills,
      summary: {
        pendingTasks: tasks.filter((t) => !t.concluida).length,
        pendingShopping: shopping.filter((s) => !s.comprado).length,
        activeAlarms: alarms.filter((a) => a.ativo).length,
        runningTimers: timers.filter((t) => t.status === 'rodando').length,
        totalPendingBills,
        overdueBillsCount,
        dueSoonBillsCount,
      },
    };
  }
}

export const lifeOsStore = new LifeOsStore();
