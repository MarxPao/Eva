import { describe, it, expect } from 'vitest';
import {
  isFastClosedCommand,
  analyzeUtteranceCompleteness,
  detectLongListenStart,
  detectLongListenControl,
  detectConversationModeCommand,
  isLikelySpeakerEcho,
} from '../../src/core/agent/speech-turn-manager';

describe('SpeechTurnManager (Escuta Longa, Costura Progressiva e Modo Conversa)', () => {
  it('classifica comandos rápidos fechados com 0 ms de atraso extra', () => {
    expect(isFastClosedCommand('que horas são?')).toBe(true);
    expect(isFastClosedCommand('toca Queen no YouTube')).toBe(true);
    expect(isFastClosedCommand('liga a luz da sala')).toBe(true);
    expect(isFastClosedCommand('pausa a música')).toBe(true);

    expect(analyzeUtteranceCompleteness('Eva, que horas são?', 'que horas são?')).toEqual({
      incomplete: false,
      graceMs: 0,
    });
  });

  it('detecta frases semanticamente incompletas (ex: pausa antes de dizer o assunto) e aumenta janela progressivamente', () => {
    const r1 = analyzeUtteranceCompleteness(
      'Eva, eu quero que você explique pra mim em 15 segundos',
      'eu quero que você explique pra mim em 15 segundos',
      0
    );
    expect(r1.incomplete).toBe(true);
    expect(r1.graceMs).toBeGreaterThanOrEqual(2400);

    const r2 = analyzeUtteranceCompleteness('e depois eu quero saber sobre', 'e depois eu quero saber sobre', 1);
    expect(r2.incomplete).toBe(true);
    expect(r2.graceMs).toBeGreaterThanOrEqual(2200);

    const r3 = analyzeUtteranceCompleteness('porque', 'porque', 2);
    expect(r3.incomplete).toBe(true);
    expect(r3.graceMs).toBeGreaterThanOrEqual(3000);
  });

  it('detecta gatilhos de início de Modo Escuta Longa (com ou sem conteúdo imediato)', () => {
    expect(detectLongListenStart('me escuta')).toEqual({ matched: true, remainder: '' });
    expect(detectLongListenStart('modo longo')).toEqual({ matched: true, remainder: '' });
    expect(detectLongListenStart('vou te explicar uma coisa')).toEqual({ matched: true, remainder: '' });

    const withContent = detectLongListenStart('me escuta, estou planejando viajar para o Japão no próximo ano');
    expect(withContent.matched).toBe(true);
    expect(withContent.remainder).toBe('estou planejando viajar para o Japão no próximo ano');
  });

  it('detecta encerramento (commit) e cancelamento (cancel) no Modo Escuta Longa', () => {
    expect(detectLongListenControl('pode responder')).toEqual({ action: 'commit', cleanedSegment: '' });
    expect(detectLongListenControl('e por isso prefiro adiar, pronto pode responder')).toEqual({
      action: 'commit',
      cleanedSegment: 'e por isso prefiro adiar',
    });
    expect(detectLongListenControl('então o que você acha?')).toEqual({
      action: 'commit',
      cleanedSegment: 'então o que você acha?',
    });
    expect(detectLongListenControl('cancela')).toEqual({ action: 'cancel', cleanedSegment: '' });
    expect(detectLongListenControl('aí eu fui até o mercado comprar café')).toEqual({
      action: 'none',
      cleanedSegment: 'aí eu fui até o mercado comprar café',
    });
  });

  it('detecta ativação e encerramento do Modo Conversa Contínua', () => {
    expect(detectConversationModeCommand('vamos conversar')).toBe('start');
    expect(detectConversationModeCommand('modo conversa')).toBe('start');
    expect(detectConversationModeCommand('sair do modo conversa')).toBe('stop');
    expect(detectConversationModeCommand('encerrar conversa')).toBe('stop');
    expect(detectConversationModeCommand('me explica a Longa Marcha')).toBeNull();
  });

  it('filtra eco residual da própria fala da EVA no modo conversa/follow-up', () => {
    const lastReply = 'A Longa Marcha durou de 1934 a 1935, quando o Exército Vermelho chinês percorreu cerca de 9.500 quilômetros.';
    expect(isLikelySpeakerEcho('Quando o exército vermelho chinês percorreu cerca de nove.', lastReply)).toBe(true);
    expect(isLikelySpeakerEcho('E quem liderou essa marcha?', lastReply)).toBe(false);
  });
});
