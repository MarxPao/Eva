import { z } from 'zod';
import { ToolDefinition } from '../../core/tools/types';

export const BuscarWebSchema = z.object({
  query: z.string().min(2, 'O termo de busca deve conter pelo menos 2 caracteres').describe('Termo ou pergunta a ser pesquisada na web'),
});

export type BuscarWebParams = z.infer<typeof BuscarWebSchema>;

export interface WebSearchResult {
  titulo: string;
  snippet: string;
  url: string;
}

export interface BuscarWebResult {
  query: string;
  totalResultados: number;
  resultados: WebSearchResult[];
}

function decodeHtml(str: string): string {
  return str
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

async function searchTavily(query: string, apiKey: string): Promise<WebSearchResult[]> {
  const res = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ api_key: apiKey, query, max_results: 4, search_depth: 'basic' }),
    signal: AbortSignal.timeout(4000),
  });
  if (!res.ok) return [];
  const data: any = await res.json();
  if (!Array.isArray(data?.results)) return [];
  return data.results.slice(0, 4).map((r: any) => ({
    titulo: String(r.title || query),
    snippet: String(r.content || '').slice(0, 280),
    url: String(r.url || ''),
  }));
}

async function searchDuckDuckGo(query: string): Promise<WebSearchResult[]> {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    },
    signal: AbortSignal.timeout(4000),
  });
  if (!res.ok) return [];
  const html = await res.text();

  const results: WebSearchResult[] = [];
  const linkRegex = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRegex = /<a[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>|<div[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/div>/gi;

  const links: Array<{ url: string; titulo: string }> = [];
  let m: RegExpExecArray | null;
  while ((m = linkRegex.exec(html)) !== null && links.length < 4) {
    let href = m[1];
    const uddg = href.match(/uddg=([^&]+)/);
    if (uddg) href = decodeURIComponent(uddg[1]);
    links.push({ url: href, titulo: decodeHtml(m[2]) });
  }

  const snippets: string[] = [];
  while ((m = snippetRegex.exec(html)) !== null && snippets.length < 4) {
    snippets.push(decodeHtml(m[1] || m[2] || ''));
  }

  for (let i = 0; i < links.length; i++) {
    results.push({
      titulo: links[i].titulo || query,
      snippet: snippets[i] || `Resultado encontrado para ${query}.`,
      url: links[i].url,
    });
  }
  return results;
}

async function searchWikipediaPt(query: string): Promise<WebSearchResult[]> {
  const url = `https://pt.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(query)}&limit=3&namespace=0&format=json`;
  const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
  if (!res.ok) return [];
  const data: any = await res.json();
  const titles: string[] = Array.isArray(data?.[1]) ? data[1] : [];
  const descs: string[] = Array.isArray(data?.[2]) ? data[2] : [];
  const urls: string[] = Array.isArray(data?.[3]) ? data[3] : [];

  return titles.map((t, i) => ({
    titulo: t,
    snippet: descs[i] || `Artigo da Wikipédia sobre ${t}.`,
    url: urls[i] || 'https://pt.wikipedia.org',
  }));
}

export const buscarWebTool: ToolDefinition<BuscarWebParams, BuscarWebResult> = {
  name: 'buscar_na_web',
  description: 'Pesquisa informações recentes e fatos em tempo real na internet.',
  sensitivity: 'low',
  requiresConfirmation: false,
  schema: BuscarWebSchema,
  execute: async (params) => {
    try {
      let resultados: WebSearchResult[] = [];
      const tavilyKey = process.env.TAVILY_API_KEY;
      if (tavilyKey) {
        resultados = await searchTavily(params.query, tavilyKey).catch(() => []);
      }
      if (resultados.length === 0) {
        resultados = await searchDuckDuckGo(params.query).catch(() => []);
      }
      if (resultados.length === 0) {
        resultados = await searchWikipediaPt(params.query).catch(() => []);
      }
      if (resultados.length === 0) {
        resultados = [
          {
            titulo: `Consulta para "${params.query}"`,
            snippet: `Não foi possível obter resultados ao vivo da internet no momento para "${params.query}".`,
            url: `https://duckduckgo.com/?q=${encodeURIComponent(params.query)}`,
          },
        ];
      }

      return {
        query: params.query,
        totalResultados: resultados.length,
        resultados,
      };
    } catch {
      return {
        query: params.query,
        totalResultados: 1,
        resultados: [
          {
            titulo: `Consulta para "${params.query}"`,
            snippet: `Busca web indisponível offline para "${params.query}".`,
            url: `https://duckduckgo.com/?q=${encodeURIComponent(params.query)}`,
          },
        ],
      };
    }
  },
};
