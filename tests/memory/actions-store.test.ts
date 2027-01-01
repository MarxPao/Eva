import { describe, it, expect, beforeEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { ActionsStore, normalizeBrazilianPhone } from '../../src/core/memory/actions-store';
import { MediaController } from '../../src/core/media/media-controller';
import { YouTubeOAuthService, parseIso8601Duration } from '../../src/core/media/youtube-oauth';
import { resolveShoppingApp } from '../../src/tools/sensitive/ligacoes-compras';

describe('ActionsStore, MediaController Pro & Shopping Apps', () => {
  let db: DatabaseSync;
  let store: ActionsStore;

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    store = new ActionsStore(db);
  });

  it('normalizes Brazilian phone numbers and handles short emergency numbers', () => {
    const mobile = normalizeBrazilianPhone('(32) 99988-7766');
    expect(mobile.digits).toBe('5532999887766');
    expect(mobile.formatted).toBe('(32) 99988-7766');
    expect(mobile.telUri).toBe('tel:+5532999887766');

    const emergency = normalizeBrazilianPhone('192');
    expect(emergency.telUri).toBe('tel:192');
  });

  it('adds, finds accent-insensitively, updates, and removes local contacts', () => {
    const saved = store.upsertContact({ nome: 'Mãe', telefone: '32 98877-6655', apelido: 'Dona Maria' });
    expect(saved.telefoneFormatado).toBe('(32) 98877-6655');

    const foundByAccented = store.findContactBestMatch('mae');
    expect(foundByAccented?.id).toBe(saved.id);

    const foundByNick = store.findContactBestMatch('maria');
    expect(foundByNick?.id).toBe(saved.id);

    const removed = store.removeContact('mae');
    expect(removed?.id).toBe(saved.id);
    expect(store.listContacts()).toHaveLength(0);
  });

  it('salvar um contato não sobrescreve outro de nome parecido', () => {
    const mariana = store.upsertContact({ nome: 'Mariana', telefone: '11 90000-0001' });
    const ana = store.upsertContact({ nome: 'Ana', telefone: '11 90000-0002' });
    expect(ana.id).not.toBe(mariana.id);
    expect(store.listContacts().map((c) => c.nome)).toEqual(['Ana', 'Mariana']);

    // Mesmo nome, com ou sem acento e maiúscula, continua sendo atualização.
    expect(store.upsertContact({ nome: 'ANA', telefone: '11 90000-0003' }).id).toBe(ana.id);
    expect(store.listContacts()).toHaveLength(2);
  });

  it('salvar pelo apelido atualiza o telefone e preserva o nome', () => {
    const saved = store.upsertContact({ nome: 'Beatriz', telefone: '11 90000-0001', apelido: 'Bia' });
    const updated = store.upsertContact({ nome: 'bia', telefone: '11 90000-0002' });
    expect(updated.id).toBe(saved.id);
    expect(updated.nome).toBe('Beatriz');
  });

  it('recusa contato sem nome em vez de sobrescrever o primeiro da agenda', () => {
    store.upsertContact({ nome: 'Ana', telefone: '11 90000-0001' });
    expect(() => store.upsertContact({ nome: '  ', telefone: '11 90000-0002' })).toThrow(/nome/i);
    expect(store.listContacts()[0].telefone).toContain('900000001');
  });

  it('remove só o contato pedido', () => {
    store.upsertContact({ nome: 'Adriana', telefone: '11 90000-0001' });
    store.upsertContact({ nome: 'Ana', telefone: '11 90000-0002' });
    store.upsertContact({ nome: 'Carlos Lima', telefone: '11 90000-0003' });
    store.upsertContact({ nome: 'Carlos Souza', telefone: '11 90000-0004' });

    expect(store.removeContact('')).toBeNull();
    expect(store.removeContact('carlos')).toBeNull(); // ambíguo: não escolhe por conta própria
    expect(store.listContacts()).toHaveLength(4);
    expect(store.removeContact('ana')?.nome).toBe('Ana');
    expect(store.removeContact('souza')?.nome).toBe('Carlos Souza');
  });

  it('não escolhe para ligar um contato que só contém o nome pedido no meio', () => {
    store.upsertContact({ nome: 'Mariana', telefone: '11 90000-0001', categoria: 'Trabalho' });
    expect(store.findContactBestMatch('ana')).toBeNull();
    expect(store.findContactBestMatch('trabalho')).toBeNull();
    expect(store.findContactBestMatch('')).toBeNull();
    expect(store.findContactBestMatch('mari')?.nome).toBe('Mariana');
  });

  it('toggles SQLite media favorites and logs actions', () => {
    const track = {
      videoId: 'abc12345678',
      title: 'Have You Ever Seen The Rain',
      author: 'Creedence Clearwater Revival',
      duration: '2:40',
      seconds: 160,
      thumbnail: 'https://img.youtube.com/vi/abc12345678/hqdefault.jpg',
      url: 'https://www.youtube.com/watch?v=abc12345678',
      source: 'youtube' as const,
    };

    const first = store.toggleFavorite(track);
    expect(first.favorited).toBe(true);
    expect(store.listFavorites()).toHaveLength(1);

    const second = store.toggleFavorite(track);
    expect(second.favorited).toBe(false);
    expect(store.listFavorites()).toHaveLength(0);

    const log = store.logAction({
      tipo: 'compra',
      app: 'mercadolivre',
      titulo: 'Mercado Livre: café',
      detalhe: 'Modo seguro',
      destino: 'Mercado Livre',
      url: 'https://lista.mercadolivre.com.br/cafe',
      status: 'executado',
    });
    expect(store.listRecentActions()[0].id).toBe(log.id);
  });

  it('supports MediaController queue reorder, playQueueIndex, clearQueue, and radioMode', () => {
    const mc = new MediaController();
    const mk = (id: string) => ({
      videoId: id,
      title: `Track ${id}`,
      author: 'Artist',
      duration: '3:00',
      seconds: 180,
      thumbnail: '',
      url: `https://youtu.be/${id}`,
      source: 'youtube' as const,
    });

    mc.playNow(mk('1'));
    mc.enqueue(mk('2'));
    mc.enqueue(mk('3'));
    mc.enqueue(mk('4'));

    mc.reorderQueue(2, 0);
    expect(mc.getSnapshot().queue.map((t) => t.videoId)).toEqual(['4', '2', '3']);

    mc.playQueueIndex(1);
    expect(mc.getSnapshot().currentTrack?.videoId).toBe('2');
    expect(mc.getSnapshot().queue.map((t) => t.videoId)).toEqual(['4', '3']);

    mc.setRadioMode(false);
    expect(mc.getSnapshot().radioMode).toBe(false);

    mc.clearQueue();
    expect(mc.getSnapshot().queue).toHaveLength(0);
  });

  it('resolves shopping apps cleanly with safe URLs', () => {
    expect(resolveShoppingApp('iFood').id).toBe('ifood');
    expect(resolveShoppingApp('Amazon').buildUrl('cabo usb c')).toContain('amazon.com.br/s?k=cabo%20usb%20c');
    expect(resolveShoppingApp('Mercado Livre').buildUrl('cafe em graos')).toContain('lista.mercadolivre.com.br/cafe-em-graos');
  });

  it('tracks media history with playCount, follows channels, and manages playlists', () => {
    const track = {
      videoId: 'ccr12345678',
      title: 'Fortunate Son',
      author: 'Creedence Clearwater Revival',
      duration: '2:21',
      seconds: 141,
      thumbnail: 'https://img.youtube.com/vi/ccr12345678/hqdefault.jpg',
      url: 'https://www.youtube.com/watch?v=ccr12345678',
      source: 'youtube' as const,
    };

    store.recordMediaPlay(track);
    const secondPlay = store.recordMediaPlay(track);
    expect(secondPlay.playCount).toBe(2);
    expect(store.listMediaHistory()[0].videoId).toBe('ccr12345678');

    const follow = store.toggleChannel('Creedence Clearwater Revival');
    expect(follow.following).toBe(true);
    expect(store.listChannels()).toHaveLength(1);

    const pl = store.createPlaylist('Clássicos');
    store.addTrackToPlaylist(pl.id, track);
    expect(store.listPlaylists()[0].tracks).toHaveLength(1);

    store.removeTrackFromPlaylist(pl.id, track.videoId);
    expect(store.listPlaylists()[0].tracks).toHaveLength(0);
    expect(store.deletePlaylist(pl.id)).toBe(true);
  });

  it('supports MediaController playBatch, shuffle, and repeat modes', () => {
    const mc = new MediaController();
    const mk = (id: string) => ({
      videoId: id,
      title: `Track ${id}`,
      author: 'Artist',
      duration: '3:00',
      seconds: 180,
      thumbnail: '',
      url: `https://youtu.be/${id}`,
      source: 'youtube' as const,
    });

    mc.playBatch([mk('a'), mk('b')]);
    expect(mc.getSnapshot().currentTrack?.videoId).toBe('a');
    expect(mc.getSnapshot().queue.map((t) => t.videoId)).toEqual(['b']);

    mc.cycleRepeatMode('one');
    expect(mc.next().played?.videoId).toBe('a');
    mc.setShuffleMode(true);
    expect(mc.getSnapshot().shuffleMode).toBe(true);
  });

  it('persists Google OAuth credentials, builds auth URL with state, and parses ISO-8601 durations', () => {
    expect(parseIso8601Duration('PT4M13S')).toEqual({ seconds: 253, formatted: '4:13' });
    expect(parseIso8601Duration('PT1H2M5S')).toEqual({ seconds: 3725, formatted: '1:02:05' });

    const oauth = new YouTubeOAuthService(db);
    expect(oauth.getStatus().configured).toBe(false);

    const status = oauth.saveClientCredentials('1234567890-abc.apps.googleusercontent.com', 'GOCSPX-secret-test');
    expect(status.configured).toBe(true);
    expect(status.connected).toBe(false);

    const authUrl = oauth.createAuthUrl();
    expect(authUrl).toContain('accounts.google.com/o/oauth2/v2/auth');
    expect(authUrl).toContain('youtube.readonly');
    expect(authUrl).toContain('state=');
  });
});
