import crypto from 'crypto';
import { EventEmitter } from 'events';
import { DatabaseSync } from 'node:sqlite';
import { evaStore } from '../memory/eva-store';
import { MediaTrack } from './media-controller';

export interface YouTubeAuthStatus {
  configured: boolean;
  connected: boolean;
  redirectUri: string;
  clientIdPreview: string;
  account: {
    name: string;
    avatar: string;
    channelId: string;
  } | null;
}

export interface YouTubeSubscriptionItem {
  channelId: string;
  title: string;
  thumbnail: string;
  description: string;
}

export interface YouTubeUserPlaylist {
  id: string;
  title: string;
  thumbnail: string;
  itemCount: number;
  channelTitle: string;
}

interface StoredOAuthRow {
  provider: string;
  client_id: string;
  client_secret: string;
  access_token: string;
  refresh_token: string;
  expires_at: number;
  account_name: string;
  account_avatar: string;
  account_id: string;
  updated_at: string;
}

/**
 * Converte duração ISO-8601 do YouTube Data API (ex: "PT4M13S", "PT1H2M5S")
 * para segundos e string formatada ("4:13").
 */
export function parseIso8601Duration(iso?: string): { seconds: number; formatted: string } {
  if (!iso) return { seconds: 0, formatted: '0:00' };
  const m = iso.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i);
  if (!m) return { seconds: 0, formatted: '0:00' };
  const h = Number(m[1] || 0);
  const min = Number(m[2] || 0);
  const sec = Number(m[3] || 0);
  const total = h * 3600 + min * 60 + sec;
  if (h > 0) {
    return {
      seconds: total,
      formatted: `${h}:${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`,
    };
  }
  return {
    seconds: total,
    formatted: `${min}:${String(sec).padStart(2, '0')}`,
  };
}

export class YouTubeOAuthService extends EventEmitter {
  private db: DatabaseSync;
  private pendingStates = new Map<string, number>();
  private readonly provider = 'youtube';

  constructor(customDb?: DatabaseSync) {
    super();
    this.db = customDb ?? evaStore.getDatabase();
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS oauth_accounts (
        provider TEXT PRIMARY KEY,
        client_id TEXT NOT NULL DEFAULT '',
        client_secret TEXT NOT NULL DEFAULT '',
        access_token TEXT NOT NULL DEFAULT '',
        refresh_token TEXT NOT NULL DEFAULT '',
        expires_at INTEGER NOT NULL DEFAULT 0,
        account_name TEXT NOT NULL DEFAULT '',
        account_avatar TEXT NOT NULL DEFAULT '',
        account_id TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );
    `);
  }

  private getRow(): StoredOAuthRow | null {
    const row = this.db
      .prepare('SELECT * FROM oauth_accounts WHERE provider = ?')
      .get(this.provider) as StoredOAuthRow | undefined;
    return row ?? null;
  }

  private getCredentials(): { clientId: string; clientSecret: string } {
    const row = this.getRow();
    const clientId = (row?.client_id || process.env.GOOGLE_CLIENT_ID || process.env.YOUTUBE_CLIENT_ID || '').trim();
    const clientSecret = (row?.client_secret || process.env.GOOGLE_CLIENT_SECRET || process.env.YOUTUBE_CLIENT_SECRET || '').trim();
    return { clientId, clientSecret };
  }

  public getRedirectUri(port = process.env.PORT || 8080): string {
    return process.env.GOOGLE_REDIRECT_URI || `http://localhost:${port}/api/auth/youtube/callback`;
  }

  public saveClientCredentials(clientId: string, clientSecret: string): YouTubeAuthStatus {
    const cleanId = clientId.trim();
    const cleanSecret = clientSecret.trim();
    if (!cleanId || !cleanSecret) {
      throw new Error('Informe o Client ID e o Client Secret do Google OAuth.');
    }
    const existing = this.getRow();
    const now = new Date().toISOString();
    if (existing) {
      this.db
        .prepare('UPDATE oauth_accounts SET client_id = ?, client_secret = ?, updated_at = ? WHERE provider = ?')
        .run(cleanId, cleanSecret, now, this.provider);
    } else {
      this.db
        .prepare(
          `INSERT INTO oauth_accounts (provider, client_id, client_secret, updated_at)
           VALUES (?, ?, ?, ?)`
        )
        .run(this.provider, cleanId, cleanSecret, now);
    }
    const status = this.getStatus();
    this.emit('auth_update', status);
    return status;
  }

  public getStatus(): YouTubeAuthStatus {
    const row = this.getRow();
    const { clientId, clientSecret } = this.getCredentials();
    const configured = Boolean(clientId && clientSecret);
    const connected = Boolean(configured && (row?.refresh_token || (row?.access_token && row.expires_at > Date.now())));

    return {
      configured,
      connected,
      redirectUri: this.getRedirectUri(),
      clientIdPreview: clientId ? `${clientId.slice(0, 14)}...${clientId.slice(-8)}` : '',
      account: connected
        ? {
            name: row?.account_name || 'Conta YouTube',
            avatar: row?.account_avatar || '',
            channelId: row?.account_id || '',
          }
        : null,
    };
  }

  public createAuthUrl(): string {
    const { clientId } = this.getCredentials();
    if (!clientId) {
      throw new Error('Credenciais Google OAuth não configuradas. Informe Client ID e Client Secret primeiro.');
    }

    const state = crypto.randomBytes(16).toString('hex');
    this.pendingStates.set(state, Date.now() + 10 * 60 * 1000);

    // Limpa states expirados
    const now = Date.now();
    for (const [k, exp] of this.pendingStates.entries()) {
      if (exp < now) this.pendingStates.delete(k);
    }

    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: this.getRedirectUri(),
      response_type: 'code',
      scope: 'https://www.googleapis.com/auth/youtube.readonly openid profile',
      access_type: 'offline',
      prompt: 'consent',
      state,
    });

    return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
  }

  public async handleCallback(code: string, state: string): Promise<YouTubeAuthStatus> {
    const exp = this.pendingStates.get(state);
    if (!exp || exp < Date.now()) {
      throw new Error('Sessão de login expirada ou inválida (state). Tente conectar novamente.');
    }
    this.pendingStates.delete(state);

    const { clientId, clientSecret } = this.getCredentials();
    if (!clientId || !clientSecret) {
      throw new Error('Client ID/Secret ausentes ao concluir OAuth.');
    }

    const body = new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: this.getRedirectUri(),
      grant_type: 'authorization_code',
    });

    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });

    const tokenData = (await tokenRes.json()) as any;
    if (!tokenRes.ok || !tokenData.access_token) {
      throw new Error(`Falha no login Google OAuth: ${tokenData.error_description || tokenData.error || tokenRes.status}`);
    }

    const expiresAt = Date.now() + Number(tokenData.expires_in || 3600) * 1000;
    const existing = this.getRow();
    const refreshToken = tokenData.refresh_token || existing?.refresh_token || '';
    const now = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO oauth_accounts (provider, client_id, client_secret, access_token, refresh_token, expires_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(provider) DO UPDATE SET
           client_id = excluded.client_id,
           client_secret = excluded.client_secret,
           access_token = excluded.access_token,
           refresh_token = CASE WHEN excluded.refresh_token != '' THEN excluded.refresh_token ELSE oauth_accounts.refresh_token END,
           expires_at = excluded.expires_at,
           updated_at = excluded.updated_at`
      )
      .run(this.provider, clientId, clientSecret, tokenData.access_token, refreshToken, expiresAt, now);

    // Busca perfil real do canal do usuário no YouTube
    await this.syncAccountProfile(tokenData.access_token);

    const status = this.getStatus();
    this.emit('auth_update', status);
    return status;
  }

  private async syncAccountProfile(accessToken: string): Promise<void> {
    try {
      const res = await fetch('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (res.ok) {
        const data = (await res.json()) as any;
        const ch = data.items?.[0];
        if (ch) {
          const name = ch.snippet?.title || 'Conta YouTube';
          const avatar = ch.snippet?.thumbnails?.default?.url || ch.snippet?.thumbnails?.medium?.url || '';
          const channelId = ch.id || '';
          this.db
            .prepare('UPDATE oauth_accounts SET account_name = ?, account_avatar = ?, account_id = ?, updated_at = ? WHERE provider = ?')
            .run(name, avatar, channelId, new Date().toISOString(), this.provider);
          return;
        }
      }
      // Fallback para Google userinfo se o usuário ainda não criou um canal YouTube
      const uRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (uRes.ok) {
        const u = (await uRes.json()) as any;
        this.db
          .prepare('UPDATE oauth_accounts SET account_name = ?, account_avatar = ?, updated_at = ? WHERE provider = ?')
          .run(u.name || u.email || 'Conta Google', u.picture || '', new Date().toISOString(), this.provider);
      }
    } catch {}
  }

  public disconnect(): YouTubeAuthStatus {
    const existing = this.getRow();
    if (existing) {
      this.db
        .prepare(
          `UPDATE oauth_accounts
           SET access_token = '', refresh_token = '', expires_at = 0, account_name = '', account_avatar = '', account_id = '', updated_at = ?
           WHERE provider = ?`
        )
        .run(new Date().toISOString(), this.provider);
    }
    const status = this.getStatus();
    this.emit('auth_update', status);
    return status;
  }

  public async getValidAccessToken(): Promise<string> {
    const row = this.getRow();
    if (!row) throw new Error('Conta YouTube não conectada.');
    if (row.access_token && row.expires_at > Date.now() + 60_000) {
      return row.access_token;
    }
    if (!row.refresh_token) {
      throw new Error('Sessão YouTube expirada. Reconecte sua conta Google.');
    }

    const { clientId, clientSecret } = this.getCredentials();
    const body = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: row.refresh_token,
      grant_type: 'refresh_token',
    });

    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    const data = (await res.json()) as any;
    if (!res.ok || !data.access_token) {
      throw new Error(`Falha ao renovar token Google: ${data.error_description || data.error || res.status}`);
    }

    const expiresAt = Date.now() + Number(data.expires_in || 3600) * 1000;
    this.db
      .prepare('UPDATE oauth_accounts SET access_token = ?, expires_at = ?, updated_at = ? WHERE provider = ?')
      .run(data.access_token, expiresAt, new Date().toISOString(), this.provider);
    return data.access_token;
  }

  private async ytApiGet(endpoint: string, params: Record<string, string>): Promise<any> {
    const token = await this.getValidAccessToken();
    const qs = new URLSearchParams(params).toString();
    const res = await fetch(`https://www.googleapis.com/youtube/v3/${endpoint}?${qs}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = (await res.json()) as any;
    if (!res.ok) {
      throw new Error(data?.error?.message || `YouTube API erro ${res.status}`);
    }
    return data;
  }

  public async getMySubscriptions(limit = 30): Promise<YouTubeSubscriptionItem[]> {
    const data = await this.ytApiGet('subscriptions', {
      part: 'snippet',
      mine: 'true',
      maxResults: String(Math.min(50, limit)),
      order: 'alphabetical',
    });
    return (data.items || []).map((it: any) => ({
      channelId: it.snippet?.resourceId?.channelId || '',
      title: it.snippet?.title || 'Canal',
      thumbnail: it.snippet?.thumbnails?.medium?.url || it.snippet?.thumbnails?.default?.url || '',
      description: it.snippet?.description || '',
    }));
  }

  public async getMyPlaylists(limit = 25): Promise<YouTubeUserPlaylist[]> {
    const data = await this.ytApiGet('playlists', {
      part: 'snippet,contentDetails',
      mine: 'true',
      maxResults: String(Math.min(50, limit)),
    });
    return (data.items || []).map((it: any) => ({
      id: it.id,
      title: it.snippet?.title || 'Playlist',
      thumbnail: it.snippet?.thumbnails?.medium?.url || it.snippet?.thumbnails?.default?.url || '',
      itemCount: Number(it.contentDetails?.itemCount || 0),
      channelTitle: it.snippet?.channelTitle || '',
    }));
  }

  public async getMyLikedVideos(limit = 20): Promise<MediaTrack[]> {
    const data = await this.ytApiGet('videos', {
      part: 'snippet,contentDetails',
      myRating: 'like',
      maxResults: String(Math.min(50, limit)),
    });
    return (data.items || []).map((it: any) => {
      const dur = parseIso8601Duration(it.contentDetails?.duration);
      return {
        videoId: it.id,
        title: it.snippet?.title || 'Vídeo',
        author: it.snippet?.channelTitle || 'YouTube',
        duration: dur.formatted,
        seconds: dur.seconds,
        thumbnail: it.snippet?.thumbnails?.medium?.url || it.snippet?.thumbnails?.high?.url || '',
        url: `https://www.youtube.com/watch?v=${it.id}`,
        source: 'youtube' as const,
      };
    });
  }

  public async getPlaylistTracks(playlistId: string, limit = 25): Promise<MediaTrack[]> {
    const data = await this.ytApiGet('playlistItems', {
      part: 'snippet,contentDetails',
      playlistId,
      maxResults: String(Math.min(50, limit)),
    });
    return (data.items || [])
      .filter((it: any) => it.contentDetails?.videoId && it.snippet?.title !== 'Private video' && it.snippet?.title !== 'Deleted video')
      .map((it: any) => {
        const videoId = it.contentDetails.videoId;
        return {
          videoId,
          title: it.snippet?.title || 'Vídeo',
          author: it.snippet?.videoOwnerChannelTitle || it.snippet?.channelTitle || 'YouTube',
          duration: '—',
          seconds: 0,
          thumbnail: it.snippet?.thumbnails?.medium?.url || it.snippet?.thumbnails?.default?.url || '',
          url: `https://www.youtube.com/watch?v=${videoId}`,
          source: 'youtube' as const,
        };
      });
  }

  public async getChannelUploads(channelId: string, limit = 15): Promise<{ title: string; thumbnail: string; tracks: MediaTrack[] }> {
    const chData = await this.ytApiGet('channels', {
      part: 'snippet,contentDetails',
      id: channelId,
    });
    const ch = chData.items?.[0];
    if (!ch) throw new Error('Canal não encontrado na YouTube API.');
    const uploadsId = ch.contentDetails?.relatedPlaylists?.uploads;
    const tracks = uploadsId ? await this.getPlaylistTracks(uploadsId, limit) : [];
    return {
      title: ch.snippet?.title || 'Canal',
      thumbnail: ch.snippet?.thumbnails?.medium?.url || ch.snippet?.thumbnails?.default?.url || '',
      tracks,
    };
  }

  public async getMyOverview(): Promise<{
    account: YouTubeAuthStatus['account'];
    subscriptions: YouTubeSubscriptionItem[];
    playlists: YouTubeUserPlaylist[];
    likedVideos: MediaTrack[];
  }> {
    const [subscriptions, playlists, likedVideos] = await Promise.all([
      this.getMySubscriptions(30).catch(() => []),
      this.getMyPlaylists(25).catch(() => []),
      this.getMyLikedVideos(20).catch(() => []),
    ]);
    return {
      account: this.getStatus().account,
      subscriptions,
      playlists,
      likedVideos,
    };
  }
}

export const youtubeOAuth = new YouTubeOAuthService();
