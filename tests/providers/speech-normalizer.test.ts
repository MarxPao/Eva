import { describe, it, expect } from 'vitest';
import { normalizeForSpeech, escapeSsml } from '../../src/core/providers/tts/speech-normalizer';

describe('normalizeForSpeech & escapeSsml (Qualidade de Fala TTS pt-BR)', () => {
  it('preserva separador de milhar brasileiro e expande unidades de distância/velocidade', () => {
    expect(normalizeForSpeech('Percorreu cerca de 9.500 km a 80 km/h.')).toBe(
      'Percorreu cerca de 9.500 quilômetros a 80 quilômetros por hora.'
    );
    expect(normalizeForSpeech('Faltam 1 km e 500 m.')).toBe(
      'Faltam 1 quilômetro e 500 metros.'
    );
    expect(normalizeForSpeech('Foram 9\u00A0500 km no total.')).toBe(
      'Foram 9.500 quilômetros no total.'
    );
  });

  it('converte decimais ingleses para vírgula sem quebrar milhares ou versões', () => {
    expect(normalizeForSpeech('A taxa subiu 2.5% e pi vale 3.14.')).toBe(
      'A taxa subiu 2,5 por cento e pi vale 3,14.'
    );
    expect(normalizeForSpeech('Valor de R$ 1.500,50 na versão v2.5.')).toBe(
      'Valor de 1.500 reais e 50 centavos na versão v2.5.'
    );
  });

  it('expande moedas, horários, temperaturas e intervalos numéricos', () => {
    expect(normalizeForSpeech('Custou R$ 1.200,00 ou US$ 250.')).toBe(
      'Custou 1.200 reais ou 250 dólares.'
    );
    expect(normalizeForSpeech('A consulta é às 14:30 e o voo às 8h05.')).toBe(
      'A consulta é às 14 horas e 30 e o voo às 8 horas e 5.'
    );
    expect(normalizeForSpeech('A Longa Marcha ocorreu em 1934–1935 com -5°C e 22°C.')).toBe(
      'A Longa Marcha ocorreu em 1934 a 1935 com menos 5 graus Celsius e 22 graus Celsius.'
    );
  });

  it('remove markdown, emojis, URLs brutas e expande abreviações e símbolos', () => {
    expect(normalizeForSpeech('**Atenção** 🚀: veja https://exemplo.com/a/b?x=1 com Dr. Silva (a.C.) e P&D.')).toBe(
      'Atenção: veja exemplo.com com Doutor Silva (antes de Cristo) e P e D.'
    );
    expect(normalizeForSpeech('Responda sim/não, aprox. 10 min, séc. XX, etc.')).toBe(
      'Responda sim ou não, aproximadamente 10 minutos, século XX, etcétera'
    );
  });

  it('retorna vazio quando sobra apenas emoji ou pontuação', () => {
    expect(normalizeForSpeech('🚀✨ ...')).toBe('');
  });

  it('escapa caracteres reservados XML para SSML com segurança', () => {
    expect(escapeSsml('2 < 5 & 5 > 3')).toBe('2 &lt; 5 &amp; 5 &gt; 3');
  });
});
