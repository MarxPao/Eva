import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { ChatMessage } from '../providers/types';
import { mentionsDatePt, normalizeDatePt, normSearch, parseClockPt, parseWeekdaysPt } from './pt-datetime';

export interface StoredFact {
  value: string;
  updatedAt: string;
}

export interface StoredReminder {
  id: string;
  texto: string;
  quando: string;
  triggerAtIso?: string;
  status: 'agendado' | 'disparado' | 'cancelado';
  criadoEm: string;
}

export interface StoredMessageRecord {
  id: number;
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  createdAt: string;
  tokenEst: number;
  compacted: boolean;
  blockId: number | null;
}

export interface CompactedBlock {
  id: number;
  level: number;
  startMsgId: number;
  endMsgId: number;
  messageCount: number;
  originalTokens: number;
  summaryTokens: number;
  topics: string[];
  summary: string;
  createdAt: string;
}

export interface MemorySearchResult {
  query: string;
  elapsedMs: number;
  blocks: Array<CompactedBlock & { score: number }>;
  messages: Array<StoredMessageRecord & { score: number }>;
}

export interface MemoryStats {
  totalMessages: number;
  activeMessages: number;
  compactedMessages: number;
  totalBlocks: number;
  estimatedTotalTokens: number;
  activeTokens: number;
  compactedSummaryTokens: number;
  compressionRatio: number;
  dbSizeBytes: number;
  dbPath: string;
}

const MAX_ACTIVE_MESSAGES = 20;
const AUTO_COMPACT_CHUNK_MIN = 4;

const PT_STOPWORDS = new Set([
  'a', 'o', 'as', 'os', 'um', 'uma', 'uns', 'umas', 'de', 'do', 'da', 'dos', 'das',
  'em', 'no', 'na', 'nos', 'nas', 'por', 'para', 'pra', 'com', 'sem', 'sob', 'sobre',
  'entre', 'ate', 'que', 'qual', 'quais', 'quem', 'onde', 'quando', 'como', 'porque',
  'e', 'ou', 'mas', 'nem', 'se', 'ja', 'mais', 'menos', 'muito', 'muita', 'pouco',
  'eu', 'tu', 'ele', 'ela', 'nos', 'eles', 'elas', 'me', 'te', 'meu', 'minha', 'seu',
  'sua', 'voce', 'voces', 'isso', 'isto', 'aquilo', 'esse', 'essa', 'este', 'esta',
  'ser', 'estar', 'ter', 'fazer', 'ir', 'ver', 'dar', 'saber', 'poder', 'querer',
  'eh', 'foi', 'era', 'sao', 'esta', 'estao', 'tem', 'tinha', 'vai', 'vou', 'pode',
  'sim', 'nao', 'oi', 'ola', 'eva', 'obrigado', 'obrigada', 'por', 'favor', 'tudo',
  'bem', 'aqui', 'ali', 'la', 'hoje', 'ontem', 'amanha', 'agora', 'depois', 'antes',
]);

export function estimateTokens(text: string): number {
  const len = (text || '').trim().length;
  if (len === 0) return 0;
  return Math.max(1, Math.ceil(len / 3.8));
}

function normalizeToken(word: string): string {
  return word
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '');
}

function extractKeywords(text: string, maxKeywords = 8): string[] {
  const words = (text || '').split(/\s+/);
  const freq = new Map<string, number>();

  for (const raw of words) {
    const clean = normalizeToken(raw);
    if (clean.length < 3 || PT_STOPWORDS.has(clean)) continue;
    freq.set(clean, (freq.get(clean) || 0) + 1);
  }

  return Array.from(freq.entries())
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .slice(0, maxKeywords)
    .map(([w]) => w);
}

function buildFtsQuery(rawQuery: string): string {
  const tokens = rawQuery
    .split(/\s+/)
    .map(normalizeToken)
    .filter((t) => t.length >= 2 && !PT_STOPWORDS.has(t));

  const unique = Array.from(new Set(tokens)).slice(0, 8);
  if (unique.length === 0) {
    const fallback = rawQuery
      .split(/\s+/)
      .map(normalizeToken)
      .filter((t) => t.length >= 2);
    if (fallback.length === 0) return '';
    return fallback.slice(0, 4).map((t) => `"${t}"*`).join(' OR ');
  }
  return unique.map((t) => `"${t}"*`).join(' OR ');
}

function buildLocalCompactedSummary(messages: StoredMessageRecord[]): { summary: string; topics: string[] } {
  const allText = messages.map((m) => m.content).join(' ');
  const topics = extractKeywords(allText, 6);

  const highlights: string[] = [];
  let i = 0;
  while (i < messages.length) {
    const cur = messages[i];
    if (cur.role === 'user') {
      const next = messages[i + 1];
      const userSnippet = cur.content.replace(/\s+/g, ' ').trim().slice(0, 95);
      if (next && next.role === 'assistant') {
        const firstSentence =
          next.content
            .replace(/\s+/g, ' ')
            .trim()
            .split(/(?<=[.!?])\s+/)[0] || next.content;
        const asstSnippet = firstSentence.slice(0, 120);
        highlights.push(`P: ${userSnippet} → R: ${asstSnippet}`);
        i += 2;
        continue;
      }
      highlights.push(`Usuário: ${userSnippet}`);
    } else if (cur.role === 'assistant') {
      const asstSnippet = cur.content.replace(/\s+/g, ' ').trim().slice(0, 110);
      highlights.push(`EVA: ${asstSnippet}`);
    }
    i++;
  }

  // Limita a quantidade de linhas preservando início e fim do bloco para máxima densidade
  let selected = highlights;
  if (highlights.length > 6) {
    selected = [...highlights.slice(0, 3), ...highlights.slice(-3)];
  }

  const startDate = messages[0]?.createdAt ? messages[0].createdAt.slice(0, 16).replace('T', ' ') : '';
  const topicPrefix = topics.length > 0 ? `[Tópicos: ${topics.join(', ')}] ` : '';
  const summary = `${topicPrefix}(${startDate}, ${messages.length} msgs) ${selected.join(' | ')}`;
  return { summary, topics };
}

/**
 * Converte expressões temporais em português para um timestamp futuro.
 * Suporta formatos relativos ("daqui a 5 minutos", "em 30 segundos", "em 2h")
 * e horários, com ou sem dia ("às 18:30", "9 da noite", "amanhã às 9h", "sexta às 18h", "10/12 às 15h").
 */
export function parseReminderTime(quando: string, now: Date = new Date()): Date | null {
  const text = normSearch(quando);
  if (!text) return null;

  // ISO com fuso explícito já é um instante exato
  if (/^\d{4}-\d{2}-\d{2}t\d{2}:\d{2}.*(z|[+-]\d{2}:\d{2})$/.test(text)) {
    const exact = new Date(text.toUpperCase());
    return exact.getTime() > now.getTime() ? exact : null;
  }

  if (/\b(?:em|daqui(?:\s+a)?)\s+meia\s+hora\b/.test(text)) {
    return new Date(now.getTime() + 30 * 60_000);
  }
  const relMatch = text.match(
    /\b(?:em|daqui(?:\s+a)?)\s+(\d+|uma?)\s*(segundos?|seg|s|minutos?|min|m|horas?|h|dias?)\b/
  );
  if (relMatch) {
    const amount = relMatch[1].startsWith('u') ? 1 : Number(relMatch[1]);
    const unit = relMatch[2];
    if (!Number.isFinite(amount) || amount <= 0) return null;

    if (unit.startsWith('d')) {
      const target = new Date(now.getTime());
      target.setDate(target.getDate() + amount);
      const clock = parseClockPt(text.slice(relMatch.index! + relMatch[0].length));
      if (clock) target.setHours(clock.hour, clock.minute, 0, 0);
      return target;
    }

    let multiplierMs = 60_000;
    if (unit.startsWith('s')) multiplierMs = 1_000;
    else if (unit.startsWith('h')) multiplierMs = 3_600_000;

    return new Date(now.getTime() + amount * multiplierMs);
  }

  const clock = parseClockPt(text);
  if (!clock) return null;

  if (mentionsDatePt(text)) {
    const [year, month, day] = normalizeDatePt(text, now).split('-').map(Number);
    const target = new Date(year, month - 1, day, clock.hour, clock.minute, 0, 0);
    // "sexta às 18h" dito na própria sexta, antes das 18h, é hoje; "sexta que vem" não.
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), clock.hour, clock.minute);
    const isWeekday = parseWeekdaysPt(text)?.has(now.getDay()) && !/\d\/\d|\bdia\s+\d|que vem|proxim|amanha/.test(text);
    if (isWeekday && today.getTime() > now.getTime()) return today;
    return target.getTime() > now.getTime() ? target : null;
  }

  const target = new Date(now.getTime());
  target.setHours(clock.hour, clock.minute, 0, 0);
  if (target.getTime() <= now.getTime()) target.setDate(target.getDate() + 1);
  return target;
}

export class EvaStore {
  private readonly dbPath: string;
  private readonly legacyJsonPath: string | null;
  private readonly db: DatabaseSync;

  constructor(customPath?: string) {
    const envPath = process.env.EVA_STORE_PATH;
    const chosen = customPath || envPath;

    if (chosen) {
      if (chosen === ':memory:') {
        this.dbPath = ':memory:';
        this.legacyJsonPath = null;
      } else if (chosen.toLowerCase().endsWith('.json')) {
        this.legacyJsonPath = chosen;
        this.dbPath = chosen.replace(/\.json$/i, '.db');
      } else {
        this.dbPath = chosen;
        this.legacyJsonPath = null;
      }
    } else if (process.env.VITEST) {
      this.dbPath = ':memory:';
      this.legacyJsonPath = null;
    } else {
      const dataDir = path.join(process.cwd(), 'data');
      this.dbPath = path.join(dataDir, 'eva-memory.db');
      this.legacyJsonPath = path.join(dataDir, 'eva-store.json');
    }

    if (this.dbPath !== ':memory:') {
      const dir = path.dirname(this.dbPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
    }

    this.db = new DatabaseSync(this.dbPath);
    this.initSchema();
    this.migrateLegacyJsonIfNeeded();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL,
        token_est INTEGER NOT NULL DEFAULT 1,
        compacted INTEGER NOT NULL DEFAULT 0,
        block_id INTEGER DEFAULT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_messages_compacted ON messages(compacted, id);
      CREATE INDEX IF NOT EXISTS idx_messages_block ON messages(block_id, id);

      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        content,
        content='messages',
        content_rowid='id',
        tokenize='unicode61 remove_diacritics 2'
      );

      CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content);
      END;

      CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, content) VALUES('delete', old.id, old.content);
      END;

      CREATE TABLE IF NOT EXISTS compacted_blocks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        level INTEGER NOT NULL DEFAULT 1,
        start_msg_id INTEGER NOT NULL,
        end_msg_id INTEGER NOT NULL,
        message_count INTEGER NOT NULL,
        original_tokens INTEGER NOT NULL,
        summary_tokens INTEGER NOT NULL,
        topics TEXT NOT NULL DEFAULT '[]',
        summary TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS compacted_fts USING fts5(
        summary,
        topics,
        content='compacted_blocks',
        content_rowid='id',
        tokenize='unicode61 remove_diacritics 2'
      );

      CREATE TRIGGER IF NOT EXISTS compacted_ai AFTER INSERT ON compacted_blocks BEGIN
        INSERT INTO compacted_fts(rowid, summary, topics) VALUES (new.id, new.summary, new.topics);
      END;

      CREATE TRIGGER IF NOT EXISTS compacted_ad AFTER DELETE ON compacted_blocks BEGIN
        INSERT INTO compacted_fts(compacted_fts, rowid, summary, topics) VALUES('delete', old.id, old.summary, old.topics);
      END;

      CREATE TABLE IF NOT EXISTS facts (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS reminders (
        id TEXT PRIMARY KEY,
        texto TEXT NOT NULL,
        quando TEXT NOT NULL,
        trigger_at_iso TEXT DEFAULT NULL,
        status TEXT NOT NULL DEFAULT 'agendado',
        criado_em TEXT NOT NULL
      );
    `);
  }

  private migrateLegacyJsonIfNeeded(): void {
    if (!this.legacyJsonPath || !fs.existsSync(this.legacyJsonPath)) return;
    try {
      const counts = this.db
        .prepare('SELECT (SELECT COUNT(*) FROM messages) AS m, (SELECT COUNT(*) FROM facts) AS f, (SELECT COUNT(*) FROM reminders) AS r')
        .get() as any;
      if ((counts?.m || 0) > 0 || (counts?.f || 0) > 0 || (counts?.r || 0) > 0) {
        return;
      }

      const raw = fs.readFileSync(this.legacyJsonPath, 'utf8');
      const parsed = JSON.parse(raw);

      if (parsed.facts && typeof parsed.facts === 'object') {
        const stmt = this.db.prepare('INSERT OR REPLACE INTO facts (key, value, updated_at) VALUES (?, ?, ?)');
        for (const [k, v] of Object.entries<any>(parsed.facts)) {
          if (v && typeof v.value === 'string') {
            stmt.run(k, v.value, v.updatedAt || new Date().toISOString());
          }
        }
      }

      if (Array.isArray(parsed.reminders)) {
        const stmt = this.db.prepare(
          'INSERT OR REPLACE INTO reminders (id, texto, quando, trigger_at_iso, status, criado_em) VALUES (?, ?, ?, ?, ?, ?)'
        );
        for (const rem of parsed.reminders) {
          if (rem?.id && rem?.texto) {
            stmt.run(
              rem.id,
              rem.texto,
              rem.quando || '',
              rem.triggerAtIso || null,
              rem.status || 'agendado',
              rem.criadoEm || new Date().toISOString()
            );
          }
        }
      }

      if (Array.isArray(parsed.conversationHistory)) {
        const stmt = this.db.prepare(
          'INSERT INTO messages (role, content, created_at, token_est, compacted) VALUES (?, ?, ?, ?, 0)'
        );
        const nowIso = new Date().toISOString();
        for (const msg of parsed.conversationHistory) {
          if (msg?.role && msg?.content) {
            stmt.run(msg.role, String(msg.content), nowIso, estimateTokens(String(msg.content)));
          }
        }
      }
    } catch (err) {
      console.warn('[EvaStore] Aviso ao migrar eva-store.json legado:', err);
    }
  }

  public getConversationHistory(limit = MAX_ACTIVE_MESSAGES): ChatMessage[] {
    const rows = this.db
      .prepare(
        `SELECT role, content FROM (
           SELECT id, role, content FROM messages WHERE compacted = 0 ORDER BY id DESC LIMIT ?
         ) ORDER BY id ASC`
      )
      .all(limit) as Array<{ role: ChatMessage['role']; content: string }>;

    return rows.map((r) => ({ role: r.role, content: r.content }));
  }

  public appendTurn(userText: string, assistantText: string): void {
    const userTrim = (userText || '').trim();
    const assistantTrim = (assistantText || '').trim();
    if (!userTrim && !assistantTrim) return;

    const nowIso = new Date().toISOString();
    const insert = this.db.prepare(
      'INSERT INTO messages (role, content, created_at, token_est, compacted) VALUES (?, ?, ?, ?, 0)'
    );

    if (userTrim) {
      insert.run('user', userTrim, nowIso, estimateTokens(userTrim));
    }
    if (assistantTrim) {
      insert.run('assistant', assistantTrim, nowIso, estimateTokens(assistantTrim));
    }

    // Auto-compactação sem perda quando a janela ativa excede MAX_ACTIVE_MESSAGES
    const activeRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM messages WHERE compacted = 0').get() as any;
    const activeCount = Number(activeRow?.cnt || 0);
    if (activeCount > MAX_ACTIVE_MESSAGES) {
      const overflow = activeCount - MAX_ACTIVE_MESSAGES;
      if (overflow >= AUTO_COMPACT_CHUNK_MIN) {
        this.compactOldestMessages(overflow);
      }
    }
  }

  /**
   * Compacta manualmente as mensagens ativas mais antigas mantendo `keepRecent` turnos recentes intactos.
   */
  public compactNow(keepRecent = 8): CompactedBlock | null {
    const activeRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM messages WHERE compacted = 0').get() as any;
    const activeCount = Number(activeRow?.cnt || 0);
    const toCompact = activeCount - Math.max(0, keepRecent);
    if (toCompact < 2) return null;
    return this.compactOldestMessages(toCompact);
  }

  private compactOldestMessages(count: number): CompactedBlock | null {
    const rows = this.db
      .prepare(
        'SELECT id, role, content, created_at, token_est, compacted, block_id FROM messages WHERE compacted = 0 ORDER BY id ASC LIMIT ?'
      )
      .all(count) as any[];

    if (rows.length === 0) return null;

    const records: StoredMessageRecord[] = rows.map((r) => ({
      id: Number(r.id),
      role: r.role,
      content: r.content,
      createdAt: r.created_at,
      tokenEst: Number(r.token_est),
      compacted: Boolean(r.compacted),
      blockId: r.block_id !== null ? Number(r.block_id) : null,
    }));

    const startMsgId = records[0].id;
    const endMsgId = records[records.length - 1].id;
    const originalTokens = records.reduce((acc, m) => acc + m.tokenEst, 0);
    const { summary, topics } = buildLocalCompactedSummary(records);
    const summaryTokens = estimateTokens(summary);
    const createdAt = new Date().toISOString();

    const insertBlock = this.db.prepare(
      `INSERT INTO compacted_blocks
        (level, start_msg_id, end_msg_id, message_count, original_tokens, summary_tokens, topics, summary, created_at)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const info = insertBlock.run(
      startMsgId,
      endMsgId,
      records.length,
      originalTokens,
      summaryTokens,
      JSON.stringify(topics),
      summary,
      createdAt
    );

    const blockId = Number(info.lastInsertRowid);
    this.db
      .prepare('UPDATE messages SET compacted = 1, block_id = ? WHERE id >= ? AND id <= ? AND compacted = 0')
      .run(blockId, startMsgId, endMsgId);

    return {
      id: blockId,
      level: 1,
      startMsgId,
      endMsgId,
      messageCount: records.length,
      originalTokens,
      summaryTokens,
      topics,
      summary,
      createdAt,
    };
  }

  public listCompactedBlocks(limit = 20): CompactedBlock[] {
    const rows = this.db
      .prepare(
        `SELECT id, level, start_msg_id, end_msg_id, message_count, original_tokens, summary_tokens, topics, summary, created_at
         FROM compacted_blocks ORDER BY id DESC LIMIT ?`
      )
      .all(limit) as any[];

    return rows.map((r) => ({
      id: Number(r.id),
      level: Number(r.level),
      startMsgId: Number(r.start_msg_id),
      endMsgId: Number(r.end_msg_id),
      messageCount: Number(r.message_count),
      originalTokens: Number(r.original_tokens),
      summaryTokens: Number(r.summary_tokens),
      topics: (() => {
        try {
          const parsed = JSON.parse(r.topics || '[]');
          return Array.isArray(parsed) ? parsed : [];
        } catch {
          return [];
        }
      })(),
      summary: r.summary,
      createdAt: r.created_at,
    }));
  }

  public expandBlock(blockId: number): { block: CompactedBlock | null; messages: StoredMessageRecord[] } {
    const blockRow = this.db
      .prepare(
        `SELECT id, level, start_msg_id, end_msg_id, message_count, original_tokens, summary_tokens, topics, summary, created_at
         FROM compacted_blocks WHERE id = ?`
      )
      .get(blockId) as any;

    if (!blockRow) {
      return { block: null, messages: [] };
    }

    const msgRows = this.db
      .prepare(
        `SELECT id, role, content, created_at, token_est, compacted, block_id
         FROM messages
         WHERE block_id = ? OR (id >= ? AND id <= ?)
         ORDER BY id ASC`
      )
      .all(blockId, Number(blockRow.start_msg_id), Number(blockRow.end_msg_id)) as any[];

    const block: CompactedBlock = {
      id: Number(blockRow.id),
      level: Number(blockRow.level),
      startMsgId: Number(blockRow.start_msg_id),
      endMsgId: Number(blockRow.end_msg_id),
      messageCount: Number(blockRow.message_count),
      originalTokens: Number(blockRow.original_tokens),
      summaryTokens: Number(blockRow.summary_tokens),
      topics: (() => {
        try { return JSON.parse(blockRow.topics || '[]'); } catch { return []; }
      })(),
      summary: blockRow.summary,
      createdAt: blockRow.created_at,
    };

    const messages: StoredMessageRecord[] = msgRows.map((r) => ({
      id: Number(r.id),
      role: r.role,
      content: r.content,
      createdAt: r.created_at,
      tokenEst: Number(r.token_est),
      compacted: Boolean(r.compacted),
      blockId: r.block_id !== null ? Number(r.block_id) : null,
    }));

    return { block, messages };
  }

  /**
   * Busca local ultrarrápida (SQLite FTS5 + BM25) em toda a memória arquivada (mensagens originais + blocos compactados).
   */
  public searchMemory(query: string, limit = 6, onlyArchived = false): MemorySearchResult {
    const t0 = performance.now();
    const ftsQuery = buildFtsQuery(query);
    if (!ftsQuery) {
      return { query, elapsedMs: Number((performance.now() - t0).toFixed(2)), blocks: [], messages: [] };
    }

    let blocks: Array<CompactedBlock & { score: number }> = [];
    let messages: Array<StoredMessageRecord & { score: number }> = [];

    try {
      const blockRows = this.db
        .prepare(
          `SELECT cb.id, cb.level, cb.start_msg_id, cb.end_msg_id, cb.message_count,
                  cb.original_tokens, cb.summary_tokens, cb.topics, cb.summary, cb.created_at,
                  bm25(compacted_fts) AS score
           FROM compacted_fts
           JOIN compacted_blocks cb ON cb.id = compacted_fts.rowid
           WHERE compacted_fts MATCH ?
           ORDER BY score ASC
           LIMIT ?`
        )
        .all(ftsQuery, Math.max(1, Math.min(10, limit))) as any[];

      blocks = blockRows.map((r) => ({
        id: Number(r.id),
        level: Number(r.level),
        startMsgId: Number(r.start_msg_id),
        endMsgId: Number(r.end_msg_id),
        messageCount: Number(r.message_count),
        originalTokens: Number(r.original_tokens),
        summaryTokens: Number(r.summary_tokens),
        topics: (() => { try { return JSON.parse(r.topics || '[]'); } catch { return []; } })(),
        summary: r.summary,
        createdAt: r.created_at,
        score: Number(r.score || 0),
      }));
    } catch {}

    try {
      const whereArchived = onlyArchived ? 'AND m.compacted = 1' : '';
      const msgRows = this.db
        .prepare(
          `SELECT m.id, m.role, m.content, m.created_at, m.token_est, m.compacted, m.block_id,
                  bm25(messages_fts) AS score
           FROM messages_fts
           JOIN messages m ON m.id = messages_fts.rowid
           WHERE messages_fts MATCH ? ${whereArchived}
           ORDER BY score ASC
           LIMIT ?`
        )
        .all(ftsQuery, Math.max(1, Math.min(15, limit))) as any[];

      messages = msgRows.map((r) => ({
        id: Number(r.id),
        role: r.role,
        content: r.content,
        createdAt: r.created_at,
        tokenEst: Number(r.token_est),
        compacted: Boolean(r.compacted),
        blockId: r.block_id !== null ? Number(r.block_id) : null,
        score: Number(r.score || 0),
      }));
    } catch {}

    return {
      query,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      blocks,
      messages,
    };
  }

  /**
   * Monta o bloco compacto de memória de longo prazo (resumos recentes + recall FTS5 local <5ms)
   * para injeção no System Prompt mantendo a janela ativa enxuta e rápida.
   */
  public getRelevantMemoryPromptBlock(userQuery?: string): string {
    const sections: string[] = [];

    const recentBlocks = this.listCompactedBlocks(3).reverse();
    if (recentBlocks.length > 0) {
      const lines = recentBlocks.map((b) => `- [Bloco #${b.id}] ${b.summary}`).join('\n');
      sections.push(`RESUMOS COMPACTADOS DE CONVERSAS ANTERIORES (use expandir_memoria(bloco_id) se precisar do texto original):\n${lines}`);
    }

    if (userQuery && userQuery.trim().length >= 3) {
      const recall = this.searchMemory(userQuery, 4, true);
      if (recall.messages.length > 0) {
        const lines = recall.messages
          .map((m) => {
            const who = m.role === 'user' ? 'Usuário' : 'EVA';
            const blk = m.blockId ? `Bloco #${m.blockId}` : `Msg #${m.id}`;
            return `- [${blk} · ${m.createdAt.slice(0, 10)}] ${who}: ${m.content.slice(0, 220)}`;
          })
          .join('\n');
        sections.push(`TRECHOS ARQUIVADOS RELEVANTES (busca local em ${recall.elapsedMs}ms):\n${lines}`);
      }
    }

    return sections.join('\n\n');
  }

  public getMemoryStats(): MemoryStats {
    const mStats = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total_msgs,
           SUM(CASE WHEN compacted = 0 THEN 1 ELSE 0 END) AS active_msgs,
           SUM(CASE WHEN compacted = 1 THEN 1 ELSE 0 END) AS compacted_msgs,
           COALESCE(SUM(token_est), 0) AS total_tokens,
           COALESCE(SUM(CASE WHEN compacted = 0 THEN token_est ELSE 0 END), 0) AS active_tokens
         FROM messages`
      )
      .get() as any;

    const bStats = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total_blocks,
           COALESCE(SUM(original_tokens), 0) AS orig_tokens,
           COALESCE(SUM(summary_tokens), 0) AS sum_tokens
         FROM compacted_blocks`
      )
      .get() as any;

    let dbSizeBytes = 0;
    if (this.dbPath !== ':memory:' && fs.existsSync(this.dbPath)) {
      try {
        dbSizeBytes = fs.statSync(this.dbPath).size;
      } catch {}
    }

    const origBlockTokens = Number(bStats?.orig_tokens || 0);
    const sumBlockTokens = Number(bStats?.sum_tokens || 0);
    const compressionRatio =
      origBlockTokens > 0 ? Number(((1 - sumBlockTokens / origBlockTokens) * 100).toFixed(1)) : 0;

    return {
      totalMessages: Number(mStats?.total_msgs || 0),
      activeMessages: Number(mStats?.active_msgs || 0),
      compactedMessages: Number(mStats?.compacted_msgs || 0),
      totalBlocks: Number(bStats?.total_blocks || 0),
      estimatedTotalTokens: Number(mStats?.total_tokens || 0),
      activeTokens: Number(mStats?.active_tokens || 0),
      compactedSummaryTokens: sumBlockTokens,
      compressionRatio: Math.max(0, compressionRatio),
      dbSizeBytes,
      dbPath: this.dbPath,
    };
  }

  public clearHistory(includeArchive = false): void {
    if (includeArchive) {
      this.db.exec('DELETE FROM messages; DELETE FROM compacted_blocks;');
    } else {
      this.db.prepare('DELETE FROM messages WHERE compacted = 0').run();
    }
  }

  public setFact(key: string, value: string): StoredFact {
    const cleanKey = key.trim();
    const cleanVal = value.trim();
    const updatedAt = new Date().toISOString();
    this.db
      .prepare('INSERT OR REPLACE INTO facts (key, value, updated_at) VALUES (?, ?, ?)')
      .run(cleanKey, cleanVal, updatedAt);
    return { value: cleanVal, updatedAt };
  }

  public getFacts(): Record<string, StoredFact> {
    const rows = this.db.prepare('SELECT key, value, updated_at FROM facts ORDER BY updated_at DESC').all() as any[];
    const out: Record<string, StoredFact> = {};
    for (const r of rows) {
      out[r.key] = { value: r.value, updatedAt: r.updated_at };
    }
    return out;
  }

  public getFactsPromptBlock(): string {
    const entries = Object.entries(this.getFacts());
    if (entries.length === 0) return '';
    const lines = entries.map(([k, v]) => `- ${k}: ${v.value}`).join('\n');
    return `MEMÓRIA PERSISTENTE SOBRE O USUÁRIO:\n${lines}`;
  }

  public addReminder(texto: string, quando: string, now: Date = new Date()): StoredReminder {
    const triggerAt = parseReminderTime(quando, now);
    const reminder: StoredReminder = {
      id: `rem_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      texto: texto.trim(),
      quando: quando.trim(),
      ...(triggerAt ? { triggerAtIso: triggerAt.toISOString() } : {}),
      status: 'agendado',
      criadoEm: now.toISOString(),
    };
    this.db
      .prepare(
        'INSERT INTO reminders (id, texto, quando, trigger_at_iso, status, criado_em) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run(
        reminder.id,
        reminder.texto,
        reminder.quando,
        reminder.triggerAtIso || null,
        reminder.status,
        reminder.criadoEm
      );
    return reminder;
  }

  public listReminders(includeTriggered = false): StoredReminder[] {
    const sql = includeTriggered
      ? 'SELECT id, texto, quando, trigger_at_iso, status, criado_em FROM reminders ORDER BY criado_em ASC'
      : "SELECT id, texto, quando, trigger_at_iso, status, criado_em FROM reminders WHERE status = 'agendado' ORDER BY criado_em ASC";

    const rows = this.db.prepare(sql).all() as any[];
    return rows.map((r) => ({
      id: r.id,
      texto: r.texto,
      quando: r.quando,
      ...(r.trigger_at_iso ? { triggerAtIso: r.trigger_at_iso } : {}),
      status: r.status,
      criadoEm: r.criado_em,
    }));
  }

  public checkDueReminders(now: Date = new Date()): StoredReminder[] {
    const nowMs = now.getTime();
    const pending = this.listReminders(false);
    const due: StoredReminder[] = [];
    const markStmt = this.db.prepare("UPDATE reminders SET status = 'disparado' WHERE id = ?");

    for (const rem of pending) {
      if (!rem.triggerAtIso) continue;
      const triggerMs = Date.parse(rem.triggerAtIso);
      if (Number.isFinite(triggerMs) && triggerMs <= nowMs) {
        markStmt.run(rem.id);
        due.push({ ...rem, status: 'disparado' });
      }
    }

    return due;
  }

  public startReminderScheduler(
    onTrigger: (reminder: StoredReminder) => void | Promise<void>,
    intervalMs = 5000,
    canDeliver: () => boolean = () => true
  ): () => void {
    const timer = setInterval(async () => {
      if (!canDeliver()) return;
      let due: StoredReminder[] = [];
      try {
        due = this.checkDueReminders(new Date());
      } catch (err) {
        console.error('[EvaStore] Erro ao verificar lembretes; nova tentativa em seguida:', err);
      }
      for (const rem of due) {
        try {
          await onTrigger(rem);
        } catch (err) {
          console.error(`[EvaStore] Erro ao disparar lembrete '${rem.id}':`, err);
        }
      }
    }, intervalMs);

    return () => clearInterval(timer);
  }

  public getDatabase(): DatabaseSync {
    return this.db;
  }

  public close(): void {
    try {
      this.db.close();
    } catch {}
  }
}

export const evaStore = new EvaStore();
