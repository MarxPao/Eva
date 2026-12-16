import { cleanVoiceResponse } from '../../agent/clean-response';

function isSingular(numStr: string): boolean {
  const clean = numStr.replace(/\./g, '').replace(',', '.');
  return Number(clean) === 1;
}

function formatClockTime(hourRaw: string, minRaw?: string): string {
  const h = parseInt(hourRaw, 10);
  const m = minRaw !== undefined ? parseInt(minRaw, 10) : 0;

  if (h === 0) {
    if (m === 0) return 'meia-noite';
    return `meia-noite e ${m}`;
  }

  const hLabel = h === 1 ? '1 hora' : `${h} horas`;
  if (m === 0) return hLabel;
  return `${hLabel} e ${m}`;
}

function formatCurrency(
  intPart: string,
  centsPart: string | undefined,
  singularUnit: string,
  pluralUnit: string,
  singularCent = 'centavo',
  pluralCent = 'centavos'
): string {
  const intVal = parseInt(intPart.replace(/\./g, ''), 10);
  const centsVal = centsPart !== undefined ? parseInt(centsPart, 10) : 0;

  if (intVal === 0 && centsVal > 0) {
    return `${centsVal} ${centsVal === 1 ? singularCent : pluralCent}`;
  }

  const main = `${intPart} ${intVal === 1 ? singularUnit : pluralUnit}`;
  if (centsVal > 0) {
    return `${main} e ${centsVal} ${centsVal === 1 ? singularCent : pluralCent}`;
  }
  return main;
}

/**
 * Normaliza texto em pt-BR para síntese de voz natural (TTS).
 * Remove markdown/emojis/URLs brutas e expande abreviações, unidades,
 * moedas, horários, intervalos numéricos e decimais no padrão brasileiro.
 */
export function normalizeForSpeech(raw: string): string {
  if (!raw) return '';

  let text = cleanVoiceResponse(raw);
  if (!text) return '';

  // Remove marcações residuais de markdown e listas
  text = text.replace(/^\s*[-•*]\s+/gm, '');
  text = text.replace(/__([^_]+)__/g, '$1');
  text = text.replace(/(^|\s)_([^_\n]+)_(\s|$|[.,!?;:])/g, '$1$2$3');
  text = text.replace(/~~([^~]+)~~/g, '$1');

  // Remove emojis e seletores de variação que atrapalham a cadência do TTS
  text = text.replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, '');

  // Simplifica URLs brutas para apenas o domínio (nunca lê "https dois pontos barra barra...")
  text = text.replace(/https?:\/\/(?:www\.)?([^\/\s]+)(?:\/\S*)?/gi, '$1');
  text = text.replace(/\bwww\.([^\/\s]+)(?:\/\S*)?/gi, '$1');

  // Espaço inseparável / fino usado como separador de milhar (ex: "9\u00A0500" -> "9.500")
  text = text.replace(/(\d)[\u00A0\u202F](\d{3})(?!\d)/g, '$1.$2');

  // Moedas (R$, US$, €)
  text = text.replace(
    /R\$\s*(\d{1,3}(?:\.\d{3})*|\d+)(?:,(\d{2}))?(?!\d)/g,
    (_, intPart: string, cents?: string) => formatCurrency(intPart, cents, 'real', 'reais')
  );
  text = text.replace(
    /US\$\s*(\d{1,3}(?:\.\d{3})*|\d+)(?:[.,](\d{2}))?(?!\d)/g,
    (_, intPart: string, cents?: string) => formatCurrency(intPart, cents, 'dólar', 'dólares', 'centavo', 'centavos')
  );
  text = text.replace(
    /€\s*(\d{1,3}(?:\.\d{3})*|\d+)(?:[.,](\d{2}))?(?!\d)/g,
    (_, intPart: string, cents?: string) => formatCurrency(intPart, cents, 'euro', 'euros', 'centavo', 'centavos')
  );

  // Horários: 15h30, 15h, 14:30 (evita ler "14 dois pontos 30")
  text = text.replace(
    /(?<!\d)([01]?\d|2[0-3])h([0-5]\d)\b/gi,
    (_, h: string, m: string) => formatClockTime(h, m)
  );
  text = text.replace(
    /(?<!\d)([01]?\d|2[0-3])h\b/gi,
    (_, h: string) => formatClockTime(h)
  );
  text = text.replace(
    /(?<![\d:])([01]?\d|2[0-3]):([0-5]\d)(?![\d:])/g,
    (_, h: string, m: string) => formatClockTime(h, m)
  );

  // Intervalos numéricos com hífen ou travessão: 1934-1935 -> 1934 a 1935 (sem afetar datas ISO 2026-12-08)
  text = text.replace(
    /(?<![\d-])(\d+(?:[.,]\d+)*)\s*[-–—]\s*(\d+(?:[.,]\d+)*)(?![\d-])/g,
    '$1 a $2'
  );

  // Decimal no estilo inglês (ex: 2.5, 3.14) -> vírgula brasileira (preserva milhar 9.500, versões v2.5 e IPs)
  text = text.replace(
    /(?<![\d.vV])(\d+)\.(\d{1,2})(?!\d|\.\d)/g,
    '$1,$2'
  );

  // Temperaturas e graus
  text = text.replace(
    /(?<![\d\p{L}])-(\d+(?:,\d+)?)\s*[°º]\s*C\b/gu,
    'menos $1 graus Celsius'
  );
  text = text.replace(
    /(\d+(?:,\d+)?)\s*[°º]\s*C\b/g,
    '$1 graus Celsius'
  );
  text = text.replace(
    /(?<![\d\p{L}])-(\d+(?:,\d+)?)\s*[°º]\s*F\b/gu,
    'menos $1 graus Fahrenheit'
  );
  text = text.replace(
    /(\d+(?:,\d+)?)\s*[°º]\s*F\b/g,
    '$1 graus Fahrenheit'
  );
  text = text.replace(
    /(\d+(?:,\d+)?)\s*°(?!\p{L})/gu,
    (_, n: string) => `${n} ${isSingular(n) ? 'grau' : 'graus'}`
  );

  // Unidades compostas e simples após números
  const unitRules: Array<[RegExp, string, string]> = [
    [/(\d+(?:[.,]\d+)*)\s*km\/h\b/gi, 'quilômetro por hora', 'quilômetros por hora'],
    [/(\d+(?:[.,]\d+)*)\s*m\/s\b/gi, 'metro por segundo', 'metros por segundo'],
    [/(\d+(?:[.,]\d+)*)\s*km(?:²|2)\b/gi, 'quilômetro quadrado', 'quilômetros quadrados'],
    [/(\d+(?:[.,]\d+)*)\s*m(?:²|2)\b/gi, 'metro quadrado', 'metros quadrados'],
    [/(\d+(?:[.,]\d+)*)\s*m(?:³|3)\b/gi, 'metro cúbico', 'metros cúbicos'],
    [/(\d+(?:[.,]\d+)*)\s*km\b/gi, 'quilômetro', 'quilômetros'],
    [/(\d+(?:[.,]\d+)*)\s*cm\b/gi, 'centímetro', 'centímetros'],
    [/(\d+(?:[.,]\d+)*)\s*mm\b/gi, 'milímetro', 'milímetros'],
    [/(\d+(?:[.,]\d+)*)\s*kg\b/gi, 'quilo', 'quilos'],
    [/(\d+(?:[.,]\d+)*)\s*mg\b/gi, 'miligrama', 'miligramas'],
    [/(\d+(?:[.,]\d+)*)\s*ml\b/gi, 'mililitro', 'mililitros'],
    [/(\d+(?:[.,]\d+)*)\s*ms\b/g, 'milissegundo', 'milissegundos'],
    [/(\d+(?:[.,]\d+)*)\s*kHz\b/g, 'quilohertz', 'quilohertz'],
    [/(\d+(?:[.,]\d+)*)\s*MHz\b/g, 'megahertz', 'megahertz'],
    [/(\d+(?:[.,]\d+)*)\s*GHz\b/g, 'gigahertz', 'gigahertz'],
    [/(\d+(?:[.,]\d+)*)\s*Hz\b/g, 'hertz', 'hertz'],
    [/(\d+(?:[.,]\d+)*)\s*TB\b/g, 'terabyte', 'terabytes'],
    [/(\d+(?:[.,]\d+)*)\s*GB\b/g, 'gigabyte', 'gigabytes'],
    [/(\d+(?:[.,]\d+)*)\s*MB\b/g, 'megabyte', 'megabytes'],
    [/(\d+(?:[.,]\d+)*)\s*KB\b/g, 'quilobyte', 'quilobytes'],
    [/(\d+(?:[.,]\d+)*)\s*min\b/gi, 'minuto', 'minutos'],
    [/(\d+(?:[.,]\d+)*)\s*seg\b/gi, 'segundo', 'segundos'],
    [/(\d+(?:[.,]\d+)*)\s*m\b/g, 'metro', 'metros'],
    [/(\d+(?:[.,]\d+)*)\s*g\b/g, 'grama', 'gramas'],
    [/(\d+(?:[.,]\d+)*)\s*L\b/g, 'litro', 'litros'],
  ];

  for (const [pattern, singular, plural] of unitRules) {
    text = text.replace(pattern, (_, n: string) => `${n} ${isSingular(n) ? singular : plural}`);
  }

  // Porcentagem
  text = text.replace(/(\d+(?:[.,]\d+)*)\s*%/g, '$1 por cento');

  // Abreviações frequentes em português
  text = text.replace(/\ba\.C\./g, 'antes de Cristo');
  text = text.replace(/\bd\.C\./g, 'depois de Cristo');
  text = text.replace(/\bséc\.\s*/gi, 'século ');
  text = text.replace(/\baprox\.\s*/gi, 'aproximadamente ');
  text = text.replace(/\bp\.\s*ex\./gi, 'por exemplo');
  text = text.replace(/\betc\./gi, 'etcétera');
  text = text.replace(/\bvs\.?(?=\s)/gi, 'versus');
  text = text.replace(/\bn[º°]\s*(?=\d)/gi, 'número ');
  text = text.replace(/\bAv\.\s+/g, 'Avenida ');
  text = text.replace(/\bDr\.\s+/g, 'Doutor ');
  text = text.replace(/\bDra\.\s+/g, 'Doutora ');
  text = text.replace(/\bSr\.\s+/g, 'Senhor ');
  text = text.replace(/\bSra\.\s+/g, 'Senhora ');
  text = text.replace(/\bProf\.\s+/g, 'Professor ');
  text = text.replace(/\bProfa\.\s+/g, 'Professora ');

  // Barras e símbolos em prosa
  text = text.replace(/\be\/ou\b/gi, 'e ou');
  text = text.replace(/(?<![:\/\p{L}])(\p{L}{2,})\/(\p{L}{2,})(?![\/\p{L}])/gu, '$1 ou $2');
  text = text.replace(/(\p{L}|\d)\s*&\s*(\p{L}|\d)/gu, '$1 e $2');
  text = text.replace(/\s+[—–]\s+/g, ', ');

  // Normaliza pontuação e espaços
  text = text.replace(/\s+([.,!?;:])/g, '$1');
  text = text.replace(/\s+/g, ' ').trim();

  // Se sobrou apenas pontuação/símbolos sem conteúdo falável, retorna vazio
  if (!/[\p{L}\d]/u.test(text)) return '';

  return text;
}

/**
 * Escapa caracteres XML reservados para envio seguro dentro do template SSML do Edge-TTS.
 */
export function escapeSsml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}
