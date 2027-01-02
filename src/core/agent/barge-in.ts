/**
 * Gerenciador de Interrupção Conversacional (Barge-In) e Detecção de Wake-Word 'eva:'
 */

export interface ActiveInteractionState {
  id: string;
  abortController: AbortController;
  prompt: string;
  partialReply: string;
  /** A resposta ainda está sendo preparada, por mais que demore. */
  isProcessing: boolean;
  isSpeaking: boolean;
  speakingUntil: number;
}

/**
 * Verifica se a entrada de texto contém a chamada ou prefixo da assistente ('eva:', 'eva,', 'eva!', 'eva').
 * Utiliza Unicode property escapes para garantir correspondência precisa com acentos ('éva').
 */
export function hasEvaWakeWord(text: string): boolean {
  if (!text || typeof text !== 'string') return false;
  const wakeRegex = /(?:^|[^\p{L}\p{N}])(?:eva|éva|êva|heva|eeva|evah|e\.v\.a\.?)(?:$|[^\p{L}\p{N}])/iu;
  if (!wakeRegex.test(text)) return false;
  // Ignora menções em 3ª pessoa ("A Eva é muito interessante", "da Eva...") quando não há vocativo direto
  const thirdPersonOnly =
    /(?:^|[^\p{L}\p{N}])(?:a|da|na|pela|sobre\s+a|com\s+a)\s+(?:eva|éva|êva)\s+(?:é|era|foi|está|estava|tem|vai|faz|disse|falou|parece|fica|ficou)(?:$|[^\p{L}\p{N}])/iu;
  const directVocative =
    /(?:^|[^\p{L}\p{N}])(?:(?:oi|ol[áa]|ei|fala|al[ôo]|hey|para)\s*[,!]?\s*)?(?:eva|éva|êva|heva|eeva|evah|e\.v\.a\.?)(?:\s*[:,!?]|\s*$)/iu;
  if (thirdPersonOnly.test(text) && !directVocative.test(text)) return false;
  return true;
}

/**
 * Remove o prefixo 'eva:', 'eva,' ou 'eva!' do início do comando do usuário para processamento semântico limpo.
 */
export function cleanEvaPrefix(text: string): string {
  if (!text || typeof text !== 'string') return '';
  return text
    .replace(/^(?:(?:oi|ol[áa]|ei|fala|al[ôo]|hey)\s+)?(?:eva|éva|êva|heva|eeva|evah)\s*[:,\-!.]?\s*/iu, '')
    .trim();
}
