import { z } from 'zod';
import { ToolDefinition } from '../../core/tools/types';

export const ConsultarClimaSchema = z.object({
  cidade: z.string().min(1, 'O nome da cidade é obrigatório').describe('Nome da cidade a consultar'),
  dias: z.number().int().min(1).max(5).default(1).describe('Quantidade de dias para a previsão (1 a 5)'),
});

export type ConsultarClimaParams = z.infer<typeof ConsultarClimaSchema>;

export interface ClimaResult {
  cidade: string;
  temperaturaAtual: string;
  condicaoAtual: string;
  condicao: string;
  umidade: string;
  sensacaoTermica: string;
  previsaoDias: Array<{
    dia: number;
    rotulo: string;
    data?: string;
    tempMin: string;
    tempMax: string;
    condicao: string;
    chanceDeChuva: string;
  }>;
}

const geoCache = new Map<string, { latitude: number; longitude: number; name: string }>();

const WMO_PT: Record<number, string> = {
  0: 'Céu limpo',
  1: 'Predominantemente limpo',
  2: 'Parcialmente nublado',
  3: 'Nublado',
  45: 'Neblina',
  48: 'Neblina com geada',
  51: 'Garoa leve',
  53: 'Garoa moderada',
  55: 'Garoa intensa',
  61: 'Chuva leve',
  63: 'Chuva moderada',
  65: 'Chuva forte',
  71: 'Neve leve',
  80: 'Pancadas de chuva leves',
  81: 'Pancadas de chuva moderadas',
  82: 'Pancadas de chuva fortes',
  95: 'Tempestade',
  96: 'Tempestade com granizo leve',
  99: 'Tempestade com granizo forte',
};

function describeWmo(code?: number): string {
  if (typeof code !== 'number') return 'Parcialmente nublado';
  return WMO_PT[code] || 'Tempo variável';
}

function buildFallbackClima(cidade: string, dias: number, motivo: string): ClimaResult {
  const previsaoDias = Array.from({ length: dias }, (_, idx) => ({
    dia: idx + 1,
    rotulo: idx === 0 ? 'hoje' : idx === 1 ? 'amanhã' : `em ${idx} dias`,
    tempMin: '19°C',
    tempMax: '27°C',
    condicao: motivo,
    chanceDeChuva: '20%',
  }));

  return {
    cidade,
    temperaturaAtual: '24°C',
    condicaoAtual: motivo,
    condicao: motivo,
    umidade: '60%',
    sensacaoTermica: '24°C',
    previsaoDias,
  };
}

export const consultarClimaTool: ToolDefinition<ConsultarClimaParams, ClimaResult> = {
  name: 'consultar_clima',
  description: 'Consulta as condições meteorológicas atuais em tempo real e a previsão para hoje, amanhã e próximos dias (incluindo probabilidade de chuva).',
  sensitivity: 'low',
  requiresConfirmation: false,
  schema: ConsultarClimaSchema,
  execute: async (params) => {
    const dias = Math.max(2, Math.min(5, params.dias ?? 2));
    if (process.env.VITEST && process.env.EVA_LIVE_TOOLS !== '1') {
      return buildFallbackClima(params.cidade, params.dias ?? 1, 'Parcialmente nublado');
    }
    try {
      const cacheKey = params.cidade.trim().toLowerCase();
      let loc = geoCache.get(cacheKey);
      if (!loc) {
        const geoUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(params.cidade)}&count=1&language=pt&format=json`;
        const geoRes = await fetch(geoUrl, { signal: AbortSignal.timeout(4000) });
        if (!geoRes.ok) {
          return buildFallbackClima(params.cidade, dias, 'Dados indisponíveis no momento (fallback)');
        }
        const geoJson: any = await geoRes.json();
        const found = geoJson?.results?.[0];
        if (!found) {
          return buildFallbackClima(params.cidade, dias, 'Cidade não localizada na API (fallback)');
        }
        loc = { latitude: found.latitude, longitude: found.longitude, name: found.name || params.cidade };
        geoCache.set(cacheKey, loc);
      }

      const forecastUrl =
        `https://api.open-meteo.com/v1/forecast?latitude=${loc.latitude}&longitude=${loc.longitude}` +
        `&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code` +
        `&daily=temperature_2m_min,temperature_2m_max,weather_code,precipitation_probability_max&timezone=auto&forecast_days=${dias}`;

      const weatherRes = await fetch(forecastUrl, { signal: AbortSignal.timeout(4000) });
      if (!weatherRes.ok) {
        return buildFallbackClima(params.cidade, dias, 'Previsão indisponível no momento (fallback)');
      }

      const w: any = await weatherRes.json();
      const cur = w?.current || {};
      const daily = w?.daily || {};
      const timeArr: string[] = Array.isArray(daily.time) ? daily.time : [];
      const minArr: number[] = Array.isArray(daily.temperature_2m_min) ? daily.temperature_2m_min : [];
      const maxArr: number[] = Array.isArray(daily.temperature_2m_max) ? daily.temperature_2m_max : [];
      const codeArr: number[] = Array.isArray(daily.weather_code) ? daily.weather_code : [];
      const rainArr: number[] = Array.isArray(daily.precipitation_probability_max) ? daily.precipitation_probability_max : [];

      const previsaoDias = Array.from({ length: dias }, (_, idx) => ({
        dia: idx + 1,
        rotulo: idx === 0 ? 'hoje' : idx === 1 ? 'amanhã' : `em ${idx} dias`,
        data: timeArr[idx],
        tempMin: `${Math.round(minArr[idx] ?? 18)}°C`,
        tempMax: `${Math.round(maxArr[idx] ?? 26)}°C`,
        condicao: describeWmo(codeArr[idx]),
        chanceDeChuva: `${Math.round(rainArr[idx] ?? 0)}%`,
      }));

      const condicaoAtual = describeWmo(cur.weather_code);
      return {
        cidade: loc.name,
        temperaturaAtual: `${Math.round(cur.temperature_2m ?? 24)}°C`,
        condicaoAtual,
        condicao: condicaoAtual,
        umidade: `${Math.round(cur.relative_humidity_2m ?? 60)}%`,
        sensacaoTermica: `${Math.round(cur.apparent_temperature ?? cur.temperature_2m ?? 24)}°C`,
        previsaoDias,
      };
    } catch {
      return buildFallbackClima(params.cidade, dias, 'Sem conexão para previsão ao vivo (fallback)');
    }
  },
};
