export interface SentenceStreamOptions {
  minSentenceChars?: number;
  onFirstToken?: () => void;
  onSentence: (sentence: string, index: number) => void;
}

const COMMON_ABBREVIATIONS = new Set([
  'sr', 'sra', 'srs', 'sras', 'dr', 'dra', 'drs', 'dras',
  'ex', 'exmo', 'exma', 'prof', 'profa', 'etc', 'vs',
  'av', 'r', 'cia', 'coord', 'dep', 'gov', 'obs',
  'pág', 'pag', 'págs', 'pags', 'sec', 'séc', 'aprox',
  'art', 'cap', 'tel', 'cel', 'min', 'seg', 'est',
  'ltda', 'inc', 'jr', 'st', 'sto', 'sta', 'eng', 'arq',
  'adv', 'gen', 'maj', 'ten', 'sgt', 'pres', 'sen', 'ver',
  'núm', 'num', 'vol', 'ed', 'fig', 'tab', 'p', 'pp',
]);

export class SentenceAccumulator {
  private buffer = '';
  private sentenceIndex = 0;
  private hasSeenFirstToken = false;
  private inThinkBlock = false;
  private thinkPending = '';
  private readonly minChars: number;
  private readonly onSentence: (sentence: string, index: number) => void;
  private readonly onFirstToken?: () => void;

  constructor(options: SentenceStreamOptions) {
    this.minChars = options.minSentenceChars ?? 15;
    this.onSentence = options.onSentence;
    this.onFirstToken = options.onFirstToken;
  }

  public reset(): void {
    this.buffer = '';
    this.sentenceIndex = 0;
    this.hasSeenFirstToken = false;
    this.inThinkBlock = false;
    this.thinkPending = '';
  }

  public push(token: string): void {
    if (!token) return;

    const visible = this.filterThinkTokens(token);
    if (!visible) return;

    if (!this.hasSeenFirstToken) {
      this.hasSeenFirstToken = true;
      if (this.onFirstToken) {
        this.onFirstToken();
      }
    }

    this.buffer += visible;
    this.processBuffer();
  }

  /**
   * Suprime blocos <think>...</think> durante o streaming para que raciocínio interno
   * nunca vaze para o TTS.
   */
  private filterThinkTokens(chunk: string): string {
    let input = this.thinkPending + chunk;
    this.thinkPending = '';
    let out = '';

    while (input.length > 0) {
      if (this.inThinkBlock) {
        const closeIdx = input.search(/<\/think>/i);
        if (closeIdx !== -1) {
          input = input.slice(closeIdx + 8);
          this.inThinkBlock = false;
          continue;
        }
        // Mantém cauda curta caso "</think>" venha dividido entre tokens
        const tailMatch = input.match(/(?:<|<\/|<\/t|<\/th|<\/thi|<\/thin|<\/think)$/i);
        this.thinkPending = tailMatch ? tailMatch[0] : '';
        break;
      } else {
        const openIdx = input.search(/<think>/i);
        if (openIdx !== -1) {
          out += input.slice(0, openIdx);
          input = input.slice(openIdx + 7);
          this.inThinkBlock = true;
          continue;
        }
        // Mantém cauda curta caso "<think>" venha dividido entre tokens
        const partialTag = input.match(/(?:<|<t|<th|<thi|<thin|<think)$/i);
        if (partialTag && partialTag[0].length > 0 && partialTag[0].length < 7) {
          out += input.slice(0, input.length - partialTag[0].length);
          this.thinkPending = partialTag[0];
          break;
        }
        out += input;
        break;
      }
    }

    return out;
  }

  private processBuffer(): void {
    // Procura por pontuações terminais: '.', '?', '!', ':', '\n'
    let searchStart = 0;

    while (searchStart < this.buffer.length) {
      const match = this.buffer.slice(searchStart).match(/[.?!:\n]/);
      if (!match || match.index === undefined) break;

      let delimiterIndex = searchStart + match.index;
      const delimiterChar = this.buffer[delimiterIndex];

      // 0. Para pontuações inline ('.', '?', '!', ':'), SEMPRE aguarda pelo menos 1 caractere
      //    de lookahead antes de decidir cortar — evita quebrar "9." + "500", "14:" + "30",
      //    "..." ou "google." + "com" entre tokens do streaming!
      if (delimiterChar !== '\n') {
        if (delimiterIndex + 1 >= this.buffer.length) {
          break;
        }

        // Agrupa reticências ("...") — nunca corta no meio se a continuação for minúscula
        if (delimiterChar === '.' && this.buffer[delimiterIndex + 1] === '.') {
          let endDots = delimiterIndex + 1;
          while (endDots < this.buffer.length && this.buffer[endDots] === '.') {
            endDots++;
          }
          if (endDots >= this.buffer.length) {
            break; // Reticências ainda podem estar chegando no próximo token
          }
          // Pula espaços após "..." para checar se inicia nova frase (maiúscula) ou pausa no meio (minúscula)
          let probe = endDots;
          while (probe < this.buffer.length && /\s/.test(this.buffer[probe])) {
            probe++;
          }
          if (probe >= this.buffer.length) {
            break; // Aguarda próximo token após "... " para saber se continua a frase
          }
          if (!/[A-ZÁÉÍÓÚÂÊÎÔÛÃÕÇ"“‘(\[]/.test(this.buffer[probe])) {
            searchStart = endDots;
            continue;
          }
          delimiterIndex = endDots - 1;
        }
      }

      const nextChar = delimiterIndex + 1 < this.buffer.length ? this.buffer[delimiterIndex + 1] : '';

      // Inclui aspas/parênteses de fechamento logo após a pontuação (ex: 'ele disse "oi." ')
      let emitEndIndex = delimiterIndex;
      if (delimiterChar !== '\n' && /["'”’\)\]]/.test(nextChar)) {
        if (delimiterIndex + 2 >= this.buffer.length) {
          break; // Aguarda próximo token após o fechamento de aspas/parêntese
        }
        emitEndIndex = delimiterIndex + 1;
      }

      const afterEmitChar = emitEndIndex + 1 < this.buffer.length ? this.buffer[emitEndIndex + 1] : '';

      // 1. Se não for quebra de linha, exige espaço/quebra logo após a pontuação (ou aspas de fechamento)
      //    Isso protege automaticamente "9.500", "2.5%", "14:30", "https://...", "a.C.", "E.U.A.", "google.com".
      if (delimiterChar !== '\n' && !/\s/.test(afterEmitChar)) {
        searchStart = emitEndIndex + 1;
        continue;
      }

      const candidate = this.buffer.slice(0, emitEndIndex + 1);

      // 2. Verifica tamanho mínimo (dois-pontos exige cláusula maior para não picotar prosódia)
      const effectiveMinChars = delimiterChar === ':' ? Math.max(this.minChars, 30) : this.minChars;
      if (candidate.trim().length < effectiveMinChars) {
        searchStart = emitEndIndex + 1;
        continue;
      }

      // 3. Regras específicas para ponto final ('.')
      if (delimiterChar === '.') {
        const trimmedCandidate = candidate.trim();

        // Evita quebrar em marcadores de lista numerada (ex: "1. ", "2. ")
        if (/(?:^|\s)\d{1,2}\.$/.test(trimmedCandidate)) {
          searchStart = emitEndIndex + 1;
          continue;
        }

        // Evita quebrar em iniciais ou siglas pontuadas (ex: "J. K.", "a.C.", "d.C.", "p.ex.")
        if (/(?:^|\s)(?:[A-Za-zÀ-ÿ]\.){1,}$/.test(trimmedCandidate)) {
          searchStart = emitEndIndex + 1;
          continue;
        }

        // Verifica abreviação comum (ex: "Dr. Silva", "séc. XIX", "aprox. 10")
        const words = trimmedCandidate.split(/\s+/);
        const lastWord = (words[words.length - 1] || '').replace(/[^\wáéíóúãõâêîôûç]/gi, '').toLowerCase();
        if (COMMON_ABBREVIATIONS.has(lastWord)) {
          searchStart = emitEndIndex + 1;
          continue;
        }
      }

      // Sentença válida delimitada!
      const sentenceToEmit = candidate.trim();
      this.buffer = this.buffer.slice(emitEndIndex + 1);
      searchStart = 0;

      if (sentenceToEmit.length > 0) {
        this.onSentence(sentenceToEmit, this.sentenceIndex++);
      }
    }

    // Baixa latência: a PRIMEIRA fala sai já na primeira vírgula/ponto-e-vírgula (após ~25 chars),
    // sem esperar o fim da frase. A síntese de voz começa mais cedo e o usuário ouve a EVA antes.
    if (this.sentenceIndex === 0) {
      const early = this.buffer.match(/^([\s\S]{25,}?[,;—])\s/);
      if (early) {
        const chunk = early[1];
        const openParens = (chunk.match(/\(/g) || []).length;
        const closeParens = (chunk.match(/\)/g) || []).length;
        if (openParens <= closeParens) {
          this.buffer = this.buffer.slice(early[0].length);
          this.onSentence(chunk.trim(), this.sentenceIndex++);
        }
      }
    }
  }

  public end(): void {
    if (!this.inThinkBlock && this.thinkPending) {
      this.buffer += this.thinkPending;
    }
    this.thinkPending = '';
    const remaining = this.buffer.trim();
    if (remaining.length > 0) {
      this.buffer = '';
      this.onSentence(remaining, this.sentenceIndex++);
    }
  }

  public get emittedCount(): number {
    return this.sentenceIndex;
  }
}
