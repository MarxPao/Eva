import { z } from 'zod';
import yts from 'yt-search';
import { ToolDefinition } from '../../core/tools/types';
import { mediaController, MediaTrack } from '../../core/media/media-controller';

export async function searchYouTubeVideos(query: string, limit = 5): Promise<MediaTrack[]> {
  const res = await yts(query);
  const videos = (res.videos || []).slice(0, Math.max(1, Math.min(limit, 10)));
  return videos.map((v) => ({
    videoId: v.videoId,
    title: v.title,
    author: v.author?.name || 'YouTube',
    duration: v.timestamp || '0:00',
    seconds: v.seconds || 0,
    thumbnail: v.thumbnail || v.image || '',
    url: v.url,
    source: 'youtube' as const,
  }));
}

export function extractYouTubePlaylistId(input: string): string | null {
  const raw = (input || '').trim();
  if (!raw) return null;
  const fromUrl = raw.match(/[?&]list=([a-zA-Z0-9_-]+)/);
  if (fromUrl) return fromUrl[1];
  if (/^(PL|RD|OLAK|UU|FL|LL)[a-zA-Z0-9_-]{8,}$/.test(raw)) return raw;
  return null;
}

export async function fetchYouTubePlaylistByUrl(urlOrId: string): Promise<{
  listId: string;
  title: string;
  author: string;
  tracks: MediaTrack[];
}> {
  const listId = extractYouTubePlaylistId(urlOrId);
  if (!listId) {
    throw new Error('Link de playlist inválido. Cole um link do YouTube contendo "list=..."');
  }
  const res = await (yts as any)({ listId });
  const rawVideos = Array.isArray((res as any)?.videos) ? (res as any).videos : [];
  const tracks: MediaTrack[] = rawVideos
    .filter((v: any) => v?.videoId && v.title !== '[Deleted video]' && v.title !== '[Private video]')
    .slice(0, 50)
    .map((v: any) => ({
      videoId: v.videoId,
      title: v.title || 'Faixa',
      author: v.author?.name || (res as any)?.author?.name || 'YouTube',
      duration: v.duration?.timestamp || v.timestamp || '0:00',
      seconds: Number(v.duration?.seconds || v.seconds || 0),
      thumbnail: v.thumbnail || `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`,
      url: `https://www.youtube.com/watch?v=${v.videoId}`,
      source: 'youtube' as const,
    }));

  return {
    listId,
    title: (res as any)?.title || `Playlist YouTube (${listId.slice(0, 8)})`,
    author: (res as any)?.author?.name || 'YouTube',
    tracks,
  };
}

export const TocarYoutubeSchema = z.object({
  query: z.string().min(2, 'Informe o nome da música, artista, podcast ou vídeo').describe('O que tocar no YouTube (ex: "lo-fi beats", "podcast Flow IA", "Legião Urbana Tempo Perdido")'),
  modo: z.enum(['agora', 'fila']).optional().describe('Se "agora" (padrão), toca imediatamente; se "fila", adiciona na fila de reprodução'),
  tipo: z.enum(['musica', 'podcast', 'video', 'qualquer']).optional().describe('Tipo de conteúdo desejado para refinar a busca'),
});

export type TocarYoutubeParams = z.infer<typeof TocarYoutubeSchema>;

export const tocarYoutubeTool: ToolDefinition<TocarYoutubeParams, any> = {
  name: 'tocar_youtube',
  description: 'Busca e reproduz músicas, podcasts, playlists ou vídeos do YouTube imediatamente ou adiciona na fila de reprodução da EVA.',
  sensitivity: 'low',
  requiresConfirmation: false,
  schema: TocarYoutubeSchema,
  execute: async (params) => {
    const modo = params.modo || 'agora';
    const refinedQuery =
      params.tipo === 'podcast' && !/podcast/i.test(params.query)
        ? `${params.query} podcast`
        : params.query;

    const results = await searchYouTubeVideos(refinedQuery, 6);
    if (results.length === 0) {
      return {
        sucesso: false,
        mensagem: `Não encontrei resultados no YouTube para "${params.query}".`,
      };
    }

    // Prioriza faixas completas (>= 60s, evitando Shorts) e envia IDs alternativos caso o vídeo #1 bloqueie embed (erro 101/150)
    const ordered = [
      ...results.filter((v) => v.seconds >= 60),
      ...results.filter((v) => v.seconds < 60),
    ];
    const primary = ordered[0];
    const track: MediaTrack = {
      ...primary,
      fallbackVideoIds: ordered.slice(1, 5).map((v) => v.videoId),
    };
    if (modo === 'fila') {
      const { startedImmediately, snapshot } = mediaController.enqueue(track);
      return {
        sucesso: true,
        acao: startedImmediately ? 'tocando_agora' : 'adicionado_na_fila',
        titulo: track.title,
        canal: track.author,
        duracao: track.duration,
        videoId: track.videoId,
        url: track.url,
        tamanhoFila: snapshot.queue.length,
      };
    }

    const snapshot = mediaController.playNow(track);
    return {
      sucesso: true,
      acao: 'tocando_agora',
      titulo: track.title,
      canal: track.author,
      duracao: track.duration,
      videoId: track.videoId,
      url: track.url,
      tamanhoFila: snapshot.queue.length,
    };
  },
};

export const BuscarYoutubeSchema = z.object({
  query: z.string().min(2, 'Informe o termo de busca').describe('Termo para pesquisar músicas, podcasts ou vídeos no YouTube'),
  limite: z.number().int().min(1).max(5).optional().describe('Quantidade de resultados (1 a 5, padrão 3)'),
});

export type BuscarYoutubeParams = z.infer<typeof BuscarYoutubeSchema>;

export const buscarYoutubeTool: ToolDefinition<BuscarYoutubeParams, any> = {
  name: 'buscar_youtube',
  description: 'Pesquisa opções de músicas, podcasts ou vídeos no YouTube sem iniciar a reprodução automaticamente.',
  sensitivity: 'low',
  requiresConfirmation: false,
  schema: BuscarYoutubeSchema,
  execute: async (params) => {
    const tracks = await searchYouTubeVideos(params.query, params.limite || 3);
    return {
      query: params.query,
      total: tracks.length,
      resultados: tracks.map((t, i) => ({
        posicao: i + 1,
        titulo: t.title,
        canal: t.author,
        duracao: t.duration,
        videoId: t.videoId,
        url: t.url,
      })),
    };
  },
};

export const ControlarMidiaSchema = z.object({
  acao: z
    .enum(['pausar', 'retomar', 'proxima', 'anterior', 'parar', 'volume', 'avancar', 'voltar', 'status'])
    .describe('Ação de controle do player de mídia da EVA'),
  valor: z
    .number()
    .optional()
    .describe('Para "volume": 0 a 100. Para "avancar"/"voltar": segundos (padrão 15).'),
});

export type ControlarMidiaParams = z.infer<typeof ControlarMidiaSchema>;

export const controlarMidiaTool: ToolDefinition<ControlarMidiaParams, any> = {
  name: 'controlar_midia',
  description: 'Controla a reprodução atual do YouTube na EVA: pausar, retomar, próxima faixa, anterior, parar, ajustar volume, avançar/voltar segundos ou consultar o que está tocando.',
  sensitivity: 'low',
  requiresConfirmation: false,
  schema: ControlarMidiaSchema,
  execute: async (params) => {
    switch (params.acao) {
      case 'pausar': {
        const snap = mediaController.pause();
        return { acao: 'pausar', estado: snap.state, faixaAtual: snap.currentTrack?.title || null };
      }
      case 'retomar': {
        const snap = mediaController.resume();
        return { acao: 'retomar', estado: snap.state, faixaAtual: snap.currentTrack?.title || null };
      }
      case 'parar': {
        const snap = mediaController.stop();
        return { acao: 'parar', estado: snap.state };
      }
      case 'proxima': {
        const { played, snapshot } = mediaController.next();
        return {
          acao: 'proxima',
          estado: snapshot.state,
          faixaAtual: played?.title || null,
          canal: played?.author || null,
          restantesNaFila: snapshot.queue.length,
        };
      }
      case 'anterior': {
        const { played, snapshot } = mediaController.previous();
        return {
          acao: 'anterior',
          estado: snapshot.state,
          faixaAtual: played?.title || null,
          canal: played?.author || null,
        };
      }
      case 'volume': {
        const target = typeof params.valor === 'number' ? params.valor : 75;
        const snap = mediaController.setVolume(target);
        return { acao: 'volume', volume: snap.volume };
      }
      case 'avancar': {
        const secs = typeof params.valor === 'number' ? Math.abs(params.valor) : 15;
        const snap = mediaController.seekRelative(secs);
        return { acao: 'avancar', segundos: secs, faixaAtual: snap.currentTrack?.title || null };
      }
      case 'voltar': {
        const secs = typeof params.valor === 'number' ? Math.abs(params.valor) : 15;
        const snap = mediaController.seekRelative(-secs);
        return { acao: 'voltar', segundos: secs, faixaAtual: snap.currentTrack?.title || null };
      }
      case 'status': {
        const snap = mediaController.getSnapshot();
        return {
          estado: snap.state,
          faixaAtual: snap.currentTrack?.title || null,
          canal: snap.currentTrack?.author || null,
          duracao: snap.currentTrack?.duration || null,
          volume: snap.volume,
          itensNaFila: snap.queue.length,
        };
      }
    }
  },
};
