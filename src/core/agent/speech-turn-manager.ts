/**
 * Gerenciador de Turnos de Fala, Escuta Longa (Discurso), Costura Semântica Progressiva
 * e Modo Conversa Contínua da EVA.
 *
 * Projetado para dar latência ZERO extra em comandos rápidos e fluidez natural
 * em pensamentos complexos, discursos e conversas de múltiplos turnos.
 */

export interface SpeechModeState {
  longListenActive: boolean;
  longListenChunks: number;
  longListenTextPreview: string;
  conversationModeActive: boolean;
  conversationExpiresAt: number;
  followUpActive: boolean;
  followUpExpiresAt: number;
}

export interface LongListenTriggerResult {
  matched: boolean;
  remainder: string;
}

export interface LongListenCloseResult {
  action: 'none' | 'commit' | 'cancel';
  cleanedSegment: string;
}

export interface UtteranceCompletenessResult {
  incomplete: boolean;
  graceMs: number;
  reason?: string;
}

export const LONG_LISTEN_SILENCE_MS = 9000;
export const LONG_LISTEN_MAX_CHUNKS = 40;
export const LONG_LISTEN_MAX_DURATION_MS = 5 * 60 * 1000;
export const CONVERSATION_MODE_TIMEOUT_MS = 90 * 1000;
export const FOLLOWUP_WINDOW_MS = 12 * 1000;
export const MAX_PROGRESSIVE_STITCHES = 15;

export function normalizePt(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Detecta comandos rápidos e fechados que devem disparar com 0 ms de espera extra.
 */
export function isFastClosedCommand(cleanedText: string): boolean {
  const trimmed = cleanedText.trim();
  if (!trimmed) return false;

  const norm = normalizePt(trimmed);
  const words = norm.split(/\s+/).filter(Boolean);
  if (words.length < 2) return false;

  // Nunca classifica como rápido se termina em reticências ou preposição/conjunção solta
  if (/(\.\.\.|…)\s*$/.test(trimmed)) return false;
  if (endsWithDanglingWord(norm)) return false;

  // Pergunta fechada explícita (com interrogação)
  if (/\?\s*$/.test(trimmed) && words.length >= 2) return true;

  // Comandos diretos e objetivos de ação/consulta curta
  const fastPatterns = [
    /^(?:que horas|qual (?:e )?a hora|me diz as horas|que dia e hoje|qual (?:e )?a data)\b/,
    /^(?:toca|toque|coloca|coloque|bota|poe|ponha)\s+\S+/,
    /^(?:pausa|pausar|para|parar|retoma|retomar|continua|continuar|pula|pular|proxima|anterior)\b/,
    /^(?:aumenta|abaixa|diminui|sobe|desce|muta|desmuta)\s+(?:o\s+)?volume\b/,
    /^(?:liga|ligue|desliga|desligue|acende|acenda|apaga|apague|abre|abra|fecha|feche|tranca|destranca)\s+\S+/,
    /^(?:como esta o tempo|qual a previsao|vai chover|esta chovendo|qual a temperatura)\b/,
    /^(?:bom dia|boa tarde|boa noite|oi|ola|tudo bem|obrigado|obrigada|valeu)\b/,
  ];

  return fastPatterns.some((p) => p.test(norm));
}

function endsWithDanglingWord(norm: string): boolean {
  return /\b(e|mas|ou|que|de|do|da|dos|das|em|no|na|nos|nas|para|pra|pro|com|por|porque|se|entao|tipo|sobre|entre|qual|como|onde|quando|quem|enquanto|embora|apesar|antes|depois|durante|ate|sem|contra|conforme|segundo|tipo assim|ou seja|por exemplo|inclusive|alem disso|na verdade)\s*[,;:.…]*$/i.test(
    norm
  );
}

/**
 * Analisa se uma fala parece incompleta (pausa para respirar/pensar no meio da frase)
 * e calcula o tempo progressivo de espera antes de despachar para o LLM.
 */
export function analyzeUtteranceCompleteness(
  rawText: string,
  cleanedText: string,
  stitchCount = 0
): UtteranceCompletenessResult {
  const t = rawText.trim();
  const clean = cleanedText.trim();

  // Usuário disse apenas "Eva" e pausou antes do pedido
  if (!clean) {
    return { incomplete: true, graceMs: 1800, reason: 'wake_only' };
  }

  // Comandos rápidos e fechados disparam sem nenhum atraso
  if (stitchCount === 0 && isFastClosedCommand(clean)) {
    return { incomplete: false, graceMs: 0 };
  }

  const progressiveGrace = (base: number) => {
    if (stitchCount <= 0) return base;
    if (stitchCount === 1) return Math.max(base, 2200);
    return Math.max(base, 3000);
  };

  if (/(\.\.\.|…)\s*$/.test(t)) {
    return { incomplete: true, graceMs: progressiveGrace(1800), reason: 'ellipsis' };
  }

  const norm = normalizePt(clean);

  // Terminou em preposição, conjunção ou conector inacabado
  if (endsWithDanglingWord(norm)) {
    return { incomplete: true, graceMs: progressiveGrace(1600), reason: 'dangling_connector' };
  }

  // Frases que anunciam explicação/assunto sem ainda nomear o objeto
  // Ex.: "eu quero que você explique pra mim em 15 segundos" (falta o tema!)
  const semanticSetupPatterns = [
    /(?:eu\s+)?(?:quero|queria|preciso|gostaria)\s+que\s+voce\s+(?:me\s+)?(?:explique|fale|conte|diga|resuma|ajude|faca|ensine)(?:\s+(?:pra|para)\s+mim)?(?:\s+(?:rapido|rapidinho|devagar|com calma|em\s+\d+\s+\w+))?\s*[.,]*$/i,
    /(?:deixa eu te|vou te|quero te)\s+(?:contar|explicar|falar|perguntar|mostrar|pedir)(?:\s+uma\s+coisa|\s+algo)?\s*[.,]*$/i,
    /(?:pensa no seguinte|imagina o seguinte|olha so|escuta so|em primeiro lugar|antes de tudo|por um lado)\s*[.,]*$/i,
    /\b(?:explica|explique|fala|fale|conta|conte|pesquisa|pesquise|busca|busque|procura|procure|toca|toque|coloca|coloque|manda|mande|abre|abra|cria|crie|salva|salve|lembra|lembre)\s*(?:pra mim|para mim)?\s*[.,]*$/i,
  ];

  if (semanticSetupPatterns.some((p) => p.test(norm))) {
    return { incomplete: true, graceMs: progressiveGrace(2500), reason: 'semantic_setup' };
  }

  return { incomplete: false, graceMs: 0 };
}

/**
 * Detecta gatilho verbal para entrar em Modo Escuta Longa (discurso / pensamento complexo).
 */
export function detectLongListenStart(cleanedText: string): LongListenTriggerResult {
  const norm = normalizePt(cleanedText);
  if (!norm) return { matched: false, remainder: '' };

  const patterns = [
    /^(?:me\s+escuta|escuta\s+(?:aqui|so|bem)?|modo\s+longo|modo\s+discurso|modo\s+ditado|ativa(?:r)?\s+(?:o\s+)?modo\s+(?:longo|discurso)|quero\s+fazer\s+um\s+discurso|vou\s+falar\s+(?:bastante|um\s+pouco\s+mais|uma\s+coisa\s+longa)|vou\s+te\s+explicar\s+uma\s+coisa|deixa\s+eu\s+te\s+explicar\s+uma\s+coisa|presta\s+atencao(?:\s+no\s+que\s+eu\s+vou\s+falar)?)(?:[,:.\s]+(.*))?$/i,
  ];

  for (const p of patterns) {
    const m = norm.match(p);
    if (m) {
      // Extrai o restante preservando acentuação/capitalização original aproximada
      const restNorm = (m[1] || '').trim();
      if (!restNorm) {
        return { matched: true, remainder: '' };
      }
      // Pega os últimos N tokens do texto original correspondentes ao restante
      const restWordsCount = restNorm.split(/\s+/).length;
      const origWords = cleanedText.trim().split(/\s+/);
      const remainder = origWords.slice(Math.max(0, origWords.length - restWordsCount)).join(' ').trim();
      return { matched: true, remainder };
    }
  }

  return { matched: false, remainder: '' };
}

/**
 * Detecta comandos de encerramento ou cancelamento durante o Modo Escuta Longa.
 */
export function detectLongListenControl(segment: string): LongListenCloseResult {
  const trimmed = segment.trim();
  const norm = normalizePt(trimmed);
  if (!norm) return { action: 'none', cleanedSegment: '' };

  // Cancelamento explícito (frase curta de cancelamento)
  if (
    /^(?:eva[,\s]+)?(?:cancela|cancelar|pode cancelar|esquece|deixa pra la|aborta|abortar)\s*[.!?]*$/i.test(norm)
  ) {
    return { action: 'cancel', cleanedSegment: '' };
  }

  // Fechamentos puramente de controle (removidos do texto final)
  const metaClosePatterns = [
    /(?:^|[,\s]+)(?:pronto[,\s]+)?(?:pode responder|pode falar agora|pode falar|terminei|acabou|fim do discurso|encerrar discurso|e isso|era isso|so isso)\s*[.!?]*$/i,
    /^(?:pronto)\s*[.!?]*$/i,
  ];

  for (const p of metaClosePatterns) {
    if (p.test(norm)) {
      const strippedNorm = norm.replace(p, '').trim();
      if (!strippedNorm) {
        return { action: 'commit', cleanedSegment: '' };
      }
      // Preserva a parte inicial original antes da frase de fechamento
      const keepWords = strippedNorm.split(/\s+/).length;
      const origWords = trimmed.split(/\s+/);
      return {
        action: 'commit',
        cleanedSegment: origWords.slice(0, keepWords).join(' ').replace(/[,;\s]+$/, '').trim(),
      };
    }
  }

  // Fechamentos que fazem parte da pergunta (mantém no texto e dispara imediatamente)
  if (/(?:o que voce acha|o que acha disso|o que voce pensa|qual a sua opiniao|me diz o que acha)\s*[?!.]*$/i.test(norm)) {
    return { action: 'commit', cleanedSegment: trimmed };
  }

  return { action: 'none', cleanedSegment: trimmed };
}

/**
 * Detecta ativação/desativação do Modo Conversa Contínua (sem repetir "Eva").
 */
export function detectConversationModeCommand(cleanedText: string): 'start' | 'stop' | null {
  const norm = normalizePt(cleanedText);
  if (!norm) return null;

  if (
    /^(?:vamos conversar|modo conversa|ativa(?:r)?\s+(?:o\s+)?modo\s+conversa|entra(?:r)?\s+no\s+modo\s+conversa|conversa continua|bate papo|vamos bater um papo)\s*[.!?]*$/i.test(
      norm
    )
  ) {
    return 'start';
  }

  if (
    /^(?:sair do modo conversa|desativa(?:r)?\s+(?:o\s+)?modo\s+conversa|encerrar conversa|encerra(?:r)?\s+a\s+conversa|fim da conversa|pode parar a conversa|obrigado tchau|obrigada tchau|ate logo eva|tchau eva|tchau)\s*[.!?]*$/i.test(
      norm
    )
  ) {
    return 'stop';
  }

  return null;
}

/**
 * Proteção anti-eco semântica para Modo Conversa / Follow-up:
 * impede que eco residual do alto-falante da EVA seja tratado como fala do usuário.
 */
export function isLikelySpeakerEcho(heardText: string, lastEvaReply: string): boolean {
  const hNorm = normalizePt(heardText).replace(/[^a-z0-9\s]/g, '').trim();
  const rNorm = normalizePt(lastEvaReply).replace(/[^a-z0-9\s]/g, '').trim();
  if (!hNorm || !rNorm) return false;

  // Substring direta com tamanho mínimo relevante
  if (hNorm.length >= 10 && rNorm.includes(hNorm)) return true;

  const hWords = hNorm.split(/\s+/).filter((w) => w.length >= 3);
  if (hWords.length === 0) return false;

  const rSet = new Set(rNorm.split(/\s+/).filter((w) => w.length >= 3));
  if (rSet.size === 0) return false;

  let overlap = 0;
  for (const w of hWords) {
    if (rSet.has(w)) overlap++;
  }

  const ratio = overlap / hWords.length;
  return hWords.length >= 2 && ratio >= 0.7;
}
