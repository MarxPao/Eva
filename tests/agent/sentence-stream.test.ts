import { describe, it, expect, vi } from 'vitest';
import { SentenceAccumulator } from '../../src/core/agent/sentence-stream';

describe('SentenceAccumulator (Task 3 LLM Sentence Boundary Dispatch)', () => {
  it('deve disparar onFirstToken no primeiro token recebido', () => {
    const onFirstToken = vi.fn();
    const onSentence = vi.fn();
    const acc = new SentenceAccumulator({ onFirstToken, onSentence });

    acc.push('Olá');
    expect(onFirstToken).toHaveBeenCalledTimes(1);

    acc.push(', tudo bem?');
    expect(onFirstToken).toHaveBeenCalledTimes(1); // Não dispara novamente
  });

  it('deve delimitar sentenças em pontos terminais respeitando minChars', () => {
    const emitted: string[] = [];
    const acc = new SentenceAccumulator({
      minSentenceChars: 15,
      onSentence: (s) => emitted.push(s),
    });

    // Simula streaming token por token
    const tokens = ['Claro', ', ', 'eu ', 'posso ', 'ajudar ', 'você', '. ', 'Qual ', 'é ', 'a ', 'sua ', 'dúvida', '?'];
    for (const token of tokens) {
      acc.push(token);
    }
    acc.end();

    expect(emitted).toEqual([
      'Claro, eu posso ajudar você.',
      'Qual é a sua dúvida?',
    ]);
  });

  it('não deve quebrar em números decimais ou monetários', () => {
    const emitted: string[] = [];
    const acc = new SentenceAccumulator({
      minSentenceChars: 10,
      onSentence: (s) => emitted.push(s),
    });

    acc.push('O valor estimado é de R$ 1.500 reais com taxa de 2.5% ao ano.');
    acc.end();

    expect(emitted).toEqual([
      'O valor estimado é de R$ 1.500 reais com taxa de 2.5% ao ano.',
    ]);
  });

  it('não deve quebrar em abreviações comuns (ex: Dr., Sr.)', () => {
    const emitted: string[] = [];
    const acc = new SentenceAccumulator({
      minSentenceChars: 10,
      onSentence: (s) => emitted.push(s),
    });

    acc.push('Consultei o Dr. Silva e ele confirmou o diagnóstico hoje.');
    acc.end();

    expect(emitted).toEqual([
      'Consultei o Dr. Silva e ele confirmou o diagnóstico hoje.',
    ]);
  });

  it('deve emitir o buffer restante no encerramento (end)', () => {
    const emitted: string[] = [];
    const acc = new SentenceAccumulator({
      onSentence: (s) => emitted.push(s),
    });

    acc.push('Esta frase não tem ponto final');
    acc.end();

    expect(emitted).toEqual([
      'Esta frase não tem ponto final',
    ]);
  });

  it('NÃO deve quebrar números com ponto de milhar (ex: 9.500) divididos entre tokens do streaming', () => {
    const emitted: string[] = [];
    const acc = new SentenceAccumulator({
      minSentenceChars: 12,
      onSentence: (s) => emitted.push(s),
    });

    // Reprodução exata do bug "9." + "500 quilômetros" quando o LLM envia "9", ".", "500" separados
    const tokens = [
      'A Longa Marcha durou de 1934 a 1935, ',
      'quando o Exército Vermelho chinês percorreu cerca de ',
      '9',
      '.',
      '500',
      ' quilômetros para escapar do cerco nacionalista, ',
      'consolidando o poder de Mao Tsé-Tung.',
    ];
    for (const token of tokens) {
      acc.push(token);
    }
    acc.end();

    expect(emitted).toEqual([
      'A Longa Marcha durou de 1934 a 1935,',
      'quando o Exército Vermelho chinês percorreu cerca de 9.500 quilômetros para escapar do cerco nacionalista, consolidando o poder de Mao Tsé-Tung.',
    ]);
  });

  it('NÃO deve quebrar horários (14:30), decimais (3.14), reticências (...) ou siglas (a.C., E.U.A.) entre tokens', () => {
    const emitted: string[] = [];
    const acc = new SentenceAccumulator({
      minSentenceChars: 12,
      onSentence: (s) => emitted.push(s),
    });

    const tokens = [
      'A reunião marcada para ', '14', ':', '30', ' terá taxa de ', '3', '.', '14', '% ',
      'nos E', '.', 'U', '.', 'A', '.', ' desde 500 a', '.', 'C', '.', ' e segue', '.', '.', '.', ' firme.',
    ];
    for (const token of tokens) {
      acc.push(token);
    }
    acc.end();

    expect(emitted).toEqual([
      'A reunião marcada para 14:30 terá taxa de 3.14% nos E.U.A. desde 500 a.C. e segue... firme.',
    ]);
  });

  it('deve suprimir blocos <think>...</think> mesmo fragmentados entre tokens', () => {
    const emitted: string[] = [];
    const acc = new SentenceAccumulator({
      minSentenceChars: 10,
      onSentence: (s) => emitted.push(s),
    });

    const tokens = [
      '<thi', 'nk>Vou pensar antes. ', 'Passo 1. Passo 2.</th', 'ink>',
      'A resposta final está pronta.',
    ];
    for (const token of tokens) {
      acc.push(token);
    }
    acc.end();

    expect(emitted).toEqual(['A resposta final está pronta.']);
  });
});
