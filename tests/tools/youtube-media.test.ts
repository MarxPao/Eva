import { describe, it, expect, beforeEach } from 'vitest';
import { mediaController, MediaTrack } from '../../src/core/media/media-controller';
import { controlarMidiaTool } from '../../src/tools/low-risk/youtube-media';

const trackA: MediaTrack = {
  videoId: 'vidA',
  title: 'Lo-Fi Study Beats',
  author: 'Lofi Girl',
  duration: '1:00:00',
  seconds: 3600,
  thumbnail: 'https://img.youtube.com/vi/vidA/hqdefault.jpg',
  url: 'https://youtube.com/watch?v=vidA',
  source: 'youtube',
};

const trackB: MediaTrack = {
  videoId: 'vidB',
  title: 'Podcast IA no Brasil',
  author: 'TechCast',
  duration: '45:00',
  seconds: 2700,
  thumbnail: 'https://img.youtube.com/vi/vidB/hqdefault.jpg',
  url: 'https://youtube.com/watch?v=vidB',
  source: 'youtube',
};

const ctx = { interactionId: 'test-media', timestamp: new Date() };

describe('MediaController & controlarMidiaTool', () => {
  beforeEach(() => {
    mediaController.reset();
  });

  it('reproduz faixa, enfileira próxima, avança e volta no histórico', async () => {
    mediaController.playNow(trackA);
    const q = mediaController.enqueue(trackB);
    expect(q.startedImmediately).toBe(false);
    expect(q.snapshot.queue).toHaveLength(1);

    const status = await controlarMidiaTool.execute({ acao: 'status' }, ctx);
    expect(status.estado).toBe('playing');
    expect(status.faixaAtual).toBe('Lo-Fi Study Beats');
    expect(status.itensNaFila).toBe(1);

    const nextRes = await controlarMidiaTool.execute({ acao: 'proxima' }, ctx);
    expect(nextRes.faixaAtual).toBe('Podcast IA no Brasil');

    const prevRes = await controlarMidiaTool.execute({ acao: 'anterior' }, ctx);
    expect(prevRes.faixaAtual).toBe('Lo-Fi Study Beats');
  });

  it('pausa, retoma, ajusta volume e para', async () => {
    mediaController.playNow(trackA);
    expect((await controlarMidiaTool.execute({ acao: 'pausar' }, ctx)).estado).toBe('paused');
    expect((await controlarMidiaTool.execute({ acao: 'retomar' }, ctx)).estado).toBe('playing');
    expect((await controlarMidiaTool.execute({ acao: 'volume', valor: 120 }, ctx)).volume).toBe(100);
    expect((await controlarMidiaTool.execute({ acao: 'parar' }, ctx)).estado).toBe('idle');
  });
});
