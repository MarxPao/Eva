import { EventEmitter } from 'events';
import { DatabaseSync } from 'node:sqlite';
import { evaStore } from './eva-store';
import { MediaTrack } from '../media/media-controller';

export interface ContactItem {
  id: string;
  nome: string;
  telefone: string; // dígitos normalizados com DDI/DDD (ex: 5532999887766)
  telefoneFormatado: string;
  apelido: string;
  categoria: string;
  whatsapp: boolean;
  criadoEm: string;
}

export interface ActionLogItem {
  id: string;
  tipo: 'ligacao' | 'compra';
  app: string;
  titulo: string;
  detalhe: string;
  destino: string;
  url: string;
  status: 'executado' | 'preparado' | 'cancelado';
  criadoEm: string;
}

export interface MediaHistoryItem extends MediaTrack {
  playedAt: string;
  playCount: number;
}

export interface MediaChannelItem {
  name: string;
  thumbnail: string;
  category: string;
  followedAt: string;
}

export interface MediaPlaylistItem {
  id: string;
  nome: string;
  criadoEm: string;
  tracks: MediaTrack[];
}

export interface MediaLibrarySnapshot {
  history: MediaHistoryItem[];
  channels: MediaChannelItem[];
  playlists: MediaPlaylistItem[];
  favorites: MediaTrack[];
}

export interface ActionsSnapshot {
  contacts: ContactItem[];
  favorites: MediaTrack[];
  recentActions: ActionLogItem[];
  mediaLibrary: MediaLibrarySnapshot;
}

function normSearch(text: string): string {
  return (text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

export function normalizeBrazilianPhone(raw: string): { digits: string; formatted: string; telUri: string; waNumber: string } {
  const onlyDigits = (raw || '').replace(/\D+/g, '');
  if (!onlyDigits) {
    return { digits: '', formatted: raw || '', telUri: '', waNumber: '' };
  }

  // Números de emergência ou serviços curtos (ex: 190, 192, 193, 1052)
  if (onlyDigits.length <= 5) {
    return {
      digits: onlyDigits,
      formatted: onlyDigits,
      telUri: `tel:${onlyDigits}`,
      waNumber: onlyDigits,
    };
  }

  let digits = onlyDigits;
  if (digits.startsWith('0') && digits.length >= 11) {
    digits = digits.slice(1);
  }
  const withCountry = digits.startsWith('55') && digits.length >= 12 ? digits : `55${digits}`;
  const local = withCountry.startsWith('55') ? withCountry.slice(2) : withCountry;

  let formatted = withCountry;
  if (local.length === 11) {
    formatted = `(${local.slice(0, 2)}) ${local.slice(2, 7)}-${local.slice(7)}`;
  } else if (local.length === 10) {
    formatted = `(${local.slice(0, 2)}) ${local.slice(2, 6)}-${local.slice(6)}`;
  } else if (local.length === 9) {
    formatted = `${local.slice(0, 5)}-${local.slice(5)}`;
  } else if (local.length === 8) {
    formatted = `${local.slice(0, 4)}-${local.slice(4)}`;
  }

  return {
    digits: withCountry,
    formatted,
    telUri: `tel:+${withCountry}`,
    waNumber: withCountry,
  };
}

export class ActionsStore extends EventEmitter {
  private db: DatabaseSync;

  constructor(customDb?: DatabaseSync) {
    super();
    this.db = customDb ?? evaStore.getDatabase();
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS contacts (
        id TEXT PRIMARY KEY,
        nome TEXT NOT NULL,
        telefone TEXT NOT NULL,
        telefone_formatado TEXT NOT NULL,
        apelido TEXT NOT NULL DEFAULT '',
        categoria TEXT NOT NULL DEFAULT 'Pessoal',
        whatsapp INTEGER NOT NULL DEFAULT 1,
        criado_em TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS media_favorites (
        video_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        author TEXT NOT NULL,
        duration TEXT NOT NULL DEFAULT '0:00',
        seconds INTEGER NOT NULL DEFAULT 0,
        thumbnail TEXT NOT NULL DEFAULT '',
        url TEXT NOT NULL DEFAULT '',
        criado_em TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS action_logs (
        id TEXT PRIMARY KEY,
        tipo TEXT NOT NULL,
        app TEXT NOT NULL,
        titulo TEXT NOT NULL,
        detalhe TEXT NOT NULL DEFAULT '',
        destino TEXT NOT NULL DEFAULT '',
        url TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'executado',
        criado_em TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS media_history (
        video_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        author TEXT NOT NULL,
        duration TEXT NOT NULL DEFAULT '0:00',
        seconds INTEGER NOT NULL DEFAULT 0,
        thumbnail TEXT NOT NULL DEFAULT '',
        url TEXT NOT NULL DEFAULT '',
        play_count INTEGER NOT NULL DEFAULT 1,
        played_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS media_channels (
        channel_name TEXT PRIMARY KEY,
        thumbnail TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL DEFAULT 'Artista / Canal',
        followed_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS media_playlists (
        id TEXT PRIMARY KEY,
        nome TEXT NOT NULL,
        criado_em TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS media_playlist_tracks (
        playlist_id TEXT NOT NULL,
        video_id TEXT NOT NULL,
        title TEXT NOT NULL,
        author TEXT NOT NULL,
        duration TEXT NOT NULL DEFAULT '0:00',
        seconds INTEGER NOT NULL DEFAULT 0,
        thumbnail TEXT NOT NULL DEFAULT '',
        url TEXT NOT NULL DEFAULT '',
        added_at TEXT NOT NULL,
        PRIMARY KEY (playlist_id, video_id)
      );

      CREATE INDEX IF NOT EXISTS idx_contacts_nome ON contacts(nome);
      CREATE INDEX IF NOT EXISTS idx_action_logs_criado ON action_logs(criado_em);
      CREATE INDEX IF NOT EXISTS idx_media_history_played ON media_history(played_at);
    `);
  }

  private notify(module: 'contacts' | 'favorites' | 'actions' | 'media_library', action: string): void {
    this.emit('update', {
      module,
      action,
      snapshot: this.getSnapshot(),
    });
  }

  // =========================================================================
  // 1. CONTATOS LOCAIS
  // =========================================================================

  public listContacts(query?: string): ContactItem[] {
    const rows = this.db
      .prepare('SELECT * FROM contacts ORDER BY nome COLLATE NOCASE ASC')
      .all() as any[];

    const items: ContactItem[] = rows.map((r) => ({
      id: r.id,
      nome: r.nome,
      telefone: r.telefone,
      telefoneFormatado: r.telefone_formatado,
      apelido: r.apelido || '',
      categoria: r.categoria || 'Pessoal',
      whatsapp: r.whatsapp === 1,
      criadoEm: r.criado_em,
    }));

    if (!query || !query.trim()) return items;
    const q = normSearch(query);
    const qDigits = query.replace(/\D+/g, '');
    return items.filter(
      (c) =>
        normSearch(c.nome).includes(q) ||
        normSearch(c.apelido).includes(q) ||
        normSearch(c.categoria).includes(q) ||
        (qDigits.length >= 4 && c.telefone.includes(qDigits))
    );
  }

  /** Contato cujo nome (ou, na falta dele, apelido) é exatamente o informado, sem contar acentos e maiúsculas. */
  private findContactExact(name: string): ContactItem | null {
    const q = normSearch(name);
    if (!q) return null;
    const all = this.listContacts();
    return all.find((c) => normSearch(c.nome) === q) || all.find((c) => normSearch(c.apelido) === q) || null;
  }

  /**
   * Contatos a que um nome falado pode se referir: o de nome ou apelido exato ou, na falta dele,
   * todos os que têm uma palavra começando assim, ou o telefone. Mais de um significa ambiguidade.
   */
  public findContactCandidates(query: string): ContactItem[] {
    const q = normSearch(query);
    if (!q) return [];
    const all = this.listContacts();
    const byId = all.filter((c) => c.id === query);
    if (byId.length > 0) return byId;
    const byName = all.filter((c) => normSearch(c.nome) === q);
    if (byName.length > 0) return byName;
    const byNickname = all.filter((c) => normSearch(c.apelido) === q);
    if (byNickname.length > 0) return byNickname;

    const startsWord = (text: string) => ` ${normSearch(text)}`.includes(` ${q}`);
    const partial = all.filter((c) => startsWord(c.nome) || startsWord(c.apelido));
    if (partial.length > 0) return partial;
    const qDigits = query.replace(/\D+/g, '');
    return qDigits.length >= 4 ? all.filter((c) => c.telefone.includes(qDigits)) : [];
  }

  public findContactBestMatch(query: string): ContactItem | null {
    return this.findContactCandidates(query)[0] ?? null;
  }

  public upsertContact(input: {
    nome: string;
    telefone: string;
    apelido?: string;
    categoria?: string;
    whatsapp?: boolean;
  }): ContactItem {
    if (!input.nome.trim()) {
      throw new Error('Informe o nome do contato.');
    }
    const phone = normalizeBrazilianPhone(input.telefone);
    if (!phone.digits) {
      throw new Error('Informe um número de telefone válido.');
    }

    const existing = this.findContactExact(input.nome);
    const matchedByNickname = !!existing && normSearch(existing.nome) !== normSearch(input.nome);
    const now = new Date().toISOString();
    const id = existing ? existing.id : `cnt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const item: ContactItem = {
      id,
      nome: matchedByNickname ? existing.nome : input.nome.trim(),
      telefone: phone.digits,
      telefoneFormatado: phone.formatted,
      apelido: (input.apelido || existing?.apelido || '').trim(),
      categoria: (input.categoria || existing?.categoria || 'Pessoal').trim(),
      whatsapp: input.whatsapp !== undefined ? !!input.whatsapp : (existing?.whatsapp ?? true),
      criadoEm: existing?.criadoEm || now,
    };

    this.db
      .prepare(
        `INSERT INTO contacts (id, nome, telefone, telefone_formatado, apelido, categoria, whatsapp, criado_em)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           nome = excluded.nome,
           telefone = excluded.telefone,
           telefone_formatado = excluded.telefone_formatado,
           apelido = excluded.apelido,
           categoria = excluded.categoria,
           whatsapp = excluded.whatsapp`
      )
      .run(
        item.id,
        item.nome,
        item.telefone,
        item.telefoneFormatado,
        item.apelido,
        item.categoria,
        item.whatsapp ? 1 : 0,
        item.criadoEm
      );

    this.notify('contacts', existing ? 'updated' : 'created');
    return item;
  }

  public removeContact(idOrName: string): ContactItem | null {
    const q = normSearch(idOrName);
    if (!q) return null;
    const all = this.listContacts();
    const partial = all.filter((c) => normSearch(c.nome).includes(q));
    // Parte do nome só vale quando aponta para um único contato.
    const found =
      all.find((c) => c.id === idOrName) || this.findContactExact(idOrName) || (partial.length === 1 ? partial[0] : null);
    if (!found) return null;
    this.db.prepare('DELETE FROM contacts WHERE id = ?').run(found.id);
    this.notify('contacts', 'deleted');
    return found;
  }

  // =========================================================================
  // 2. FAVORITOS DE MÍDIA (YOUTUBE)
  // =========================================================================

  public listFavorites(): MediaTrack[] {
    const rows = this.db
      .prepare('SELECT * FROM media_favorites ORDER BY criado_em DESC')
      .all() as any[];

    return rows.map((r) => ({
      videoId: r.video_id,
      title: r.title,
      author: r.author,
      duration: r.duration || '0:00',
      seconds: Number(r.seconds || 0),
      thumbnail: r.thumbnail || '',
      url: r.url || `https://www.youtube.com/watch?v=${r.video_id}`,
      source: 'youtube' as const,
    }));
  }

  public isFavorite(videoId: string): boolean {
    const row = this.db.prepare('SELECT 1 FROM media_favorites WHERE video_id = ?').get(videoId);
    return !!row;
  }

  public toggleFavorite(track: MediaTrack): { favorited: boolean; favorites: MediaTrack[] } {
    const exists = this.isFavorite(track.videoId);
    if (exists) {
      this.db.prepare('DELETE FROM media_favorites WHERE video_id = ?').run(track.videoId);
    } else {
      this.db
        .prepare(
          `INSERT OR REPLACE INTO media_favorites (video_id, title, author, duration, seconds, thumbnail, url, criado_em)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          track.videoId,
          track.title,
          track.author || 'YouTube',
          track.duration || '0:00',
          track.seconds || 0,
          track.thumbnail || '',
          track.url || `https://www.youtube.com/watch?v=${track.videoId}`,
          new Date().toISOString()
        );
    }
    this.notify('favorites', exists ? 'removed' : 'added');
    return { favorited: !exists, favorites: this.listFavorites() };
  }

  public removeFavorite(videoId: string): boolean {
    const res = this.db.prepare('DELETE FROM media_favorites WHERE video_id = ?').run(videoId);
    if (Number(res.changes || 0) > 0) {
      this.notify('favorites', 'removed');
      return true;
    }
    return false;
  }

  // =========================================================================
  // 3. HISTÓRICO DE AÇÕES (LIGAÇÕES & COMPRAS EM APPS)
  // =========================================================================

  public logAction(input: Omit<ActionLogItem, 'id' | 'criadoEm'>): ActionLogItem {
    const item: ActionLogItem = {
      id: `act_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      ...input,
      criadoEm: new Date().toISOString(),
    };
    this.db
      .prepare(
        `INSERT INTO action_logs (id, tipo, app, titulo, detalhe, destino, url, status, criado_em)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        item.id,
        item.tipo,
        item.app,
        item.titulo,
        item.detalhe,
        item.destino,
        item.url,
        item.status,
        item.criadoEm
      );
    this.notify('actions', 'logged');
    return item;
  }

  public listRecentActions(limit = 20): ActionLogItem[] {
    const rows = this.db
      .prepare('SELECT * FROM action_logs ORDER BY criado_em DESC LIMIT ?')
      .all(limit) as any[];
    return rows.map((r) => ({
      id: r.id,
      tipo: r.tipo as 'ligacao' | 'compra',
      app: r.app,
      titulo: r.titulo,
      detalhe: r.detalhe || '',
      destino: r.destino || '',
      url: r.url || '',
      status: r.status as ActionLogItem['status'],
      criadoEm: r.criado_em,
    }));
  }

  // =========================================================================
  // 4. BIBLIOTECA DE MÍDIA (HISTÓRICO, CANAIS SEGUIDOS & PLAYLISTS)
  // =========================================================================

  public recordMediaPlay(track: MediaTrack): MediaHistoryItem {
    const now = new Date().toISOString();
    const existing = this.db
      .prepare('SELECT play_count FROM media_history WHERE video_id = ?')
      .get(track.videoId) as any;
    const playCount = existing ? Number(existing.play_count || 0) + 1 : 1;

    this.db
      .prepare(
        `INSERT INTO media_history (video_id, title, author, duration, seconds, thumbnail, url, play_count, played_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(video_id) DO UPDATE SET
           title = excluded.title,
           author = excluded.author,
           duration = excluded.duration,
           seconds = excluded.seconds,
           thumbnail = CASE WHEN excluded.thumbnail != '' THEN excluded.thumbnail ELSE media_history.thumbnail END,
           url = excluded.url,
           play_count = excluded.play_count,
           played_at = excluded.played_at`
      )
      .run(
        track.videoId,
        track.title,
        track.author || 'YouTube',
        track.duration || '0:00',
        track.seconds || 0,
        track.thumbnail || '',
        track.url || `https://www.youtube.com/watch?v=${track.videoId}`,
        playCount,
        now
      );

    this.notify('media_library', 'history_recorded');
    return { ...track, playedAt: now, playCount };
  }

  public listMediaHistory(limit = 40): MediaHistoryItem[] {
    const rows = this.db
      .prepare('SELECT * FROM media_history ORDER BY played_at DESC LIMIT ?')
      .all(limit) as any[];
    return rows.map((r) => ({
      videoId: r.video_id,
      title: r.title,
      author: r.author || 'YouTube',
      duration: r.duration || '0:00',
      seconds: Number(r.seconds || 0),
      thumbnail: r.thumbnail || '',
      url: r.url || `https://www.youtube.com/watch?v=${r.video_id}`,
      source: 'youtube' as const,
      playedAt: r.played_at,
      playCount: Number(r.play_count || 1),
    }));
  }

  public clearMediaHistory(): void {
    this.db.prepare('DELETE FROM media_history').run();
    this.notify('media_library', 'history_cleared');
  }

  public listChannels(): MediaChannelItem[] {
    const rows = this.db
      .prepare('SELECT * FROM media_channels ORDER BY followed_at DESC')
      .all() as any[];
    return rows.map((r) => ({
      name: r.channel_name,
      thumbnail: r.thumbnail || '',
      category: r.category || 'Artista / Canal',
      followedAt: r.followed_at,
    }));
  }

  public toggleChannel(name: string, thumbnail = '', category = 'Artista / Canal'): { following: boolean; channels: MediaChannelItem[] } {
    const clean = (name || '').trim();
    if (!clean) throw new Error('Informe o nome do canal ou artista.');
    const existing = this.db
      .prepare('SELECT channel_name FROM media_channels WHERE LOWER(channel_name) = LOWER(?)')
      .get(clean) as any;

    if (existing) {
      this.db.prepare('DELETE FROM media_channels WHERE channel_name = ?').run(existing.channel_name);
      this.notify('media_library', 'channel_unfollowed');
      return { following: false, channels: this.listChannels() };
    }

    this.db
      .prepare('INSERT INTO media_channels (channel_name, thumbnail, category, followed_at) VALUES (?, ?, ?, ?)')
      .run(clean, thumbnail, category, new Date().toISOString());
    this.notify('media_library', 'channel_followed');
    return { following: true, channels: this.listChannels() };
  }

  public listPlaylists(): MediaPlaylistItem[] {
    const pRows = this.db.prepare('SELECT * FROM media_playlists ORDER BY criado_em DESC').all() as any[];
    return pRows.map((p) => {
      const tRows = this.db
        .prepare('SELECT * FROM media_playlist_tracks WHERE playlist_id = ? ORDER BY added_at ASC')
        .all(p.id) as any[];
      return {
        id: p.id,
        nome: p.nome,
        criadoEm: p.criado_em,
        tracks: tRows.map((r) => ({
          videoId: r.video_id,
          title: r.title,
          author: r.author || 'YouTube',
          duration: r.duration || '0:00',
          seconds: Number(r.seconds || 0),
          thumbnail: r.thumbnail || '',
          url: r.url || `https://www.youtube.com/watch?v=${r.video_id}`,
          source: 'youtube' as const,
        })),
      };
    });
  }

  public createPlaylist(nome: string): MediaPlaylistItem {
    const clean = (nome || '').trim();
    if (!clean) throw new Error('Informe o nome da playlist.');
    const id = `pl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const now = new Date().toISOString();
    this.db.prepare('INSERT INTO media_playlists (id, nome, criado_em) VALUES (?, ?, ?)').run(id, clean, now);
    this.notify('media_library', 'playlist_created');
    return { id, nome: clean, criadoEm: now, tracks: [] };
  }

  public deletePlaylist(playlistId: string): boolean {
    this.db.prepare('DELETE FROM media_playlist_tracks WHERE playlist_id = ?').run(playlistId);
    const res = this.db.prepare('DELETE FROM media_playlists WHERE id = ?').run(playlistId);
    if (Number(res.changes || 0) > 0) {
      this.notify('media_library', 'playlist_deleted');
      return true;
    }
    return false;
  }

  public addTrackToPlaylist(playlistId: string, track: MediaTrack): MediaPlaylistItem[] {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO media_playlist_tracks (playlist_id, video_id, title, author, duration, seconds, thumbnail, url, added_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        playlistId,
        track.videoId,
        track.title,
        track.author || 'YouTube',
        track.duration || '0:00',
        track.seconds || 0,
        track.thumbnail || '',
        track.url || `https://www.youtube.com/watch?v=${track.videoId}`,
        new Date().toISOString()
      );
    this.notify('media_library', 'playlist_track_added');
    return this.listPlaylists();
  }

  public removeTrackFromPlaylist(playlistId: string, videoId: string): MediaPlaylistItem[] {
    this.db
      .prepare('DELETE FROM media_playlist_tracks WHERE playlist_id = ? AND video_id = ?')
      .run(playlistId, videoId);
    this.notify('media_library', 'playlist_track_removed');
    return this.listPlaylists();
  }

  public getMediaLibrarySnapshot(): MediaLibrarySnapshot {
    return {
      history: this.listMediaHistory(40),
      channels: this.listChannels(),
      playlists: this.listPlaylists(),
      favorites: this.listFavorites(),
    };
  }

  public getSnapshot(): ActionsSnapshot {
    return {
      contacts: this.listContacts(),
      favorites: this.listFavorites(),
      recentActions: this.listRecentActions(20),
      mediaLibrary: this.getMediaLibrarySnapshot(),
    };
  }
}

export const actionsStore = new ActionsStore();
