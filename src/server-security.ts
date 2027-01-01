import http from 'http';
import net from 'net';
import os from 'os';

export const MAX_BODY_BYTES = 1024 * 1024;
/** Mesmo teto que a transcrição aceita; 60 s do ESP32 (16 kHz, 16 bits) dão cerca de 2 MB. */
export const MAX_AUDIO_BODY_BYTES = 25 * 1024 * 1024;

const AUDIO_ROUTES = new Set(['/api/pipeline/voice', '/api/transcribe', '/api/stt']);
/** O Google devolve o usuário para cá: é a única rota da API aberta a partir de outro site. */
const OAUTH_CALLBACK_ROUTE = '/api/auth/youtube/callback';

function parseHost(host: string | undefined): URL | null {
  if (!host || /[/\\@?#\s]/.test(host)) return null;
  try {
    return new URL(`http://${host}`);
  } catch {
    return null;
  }
}

/**
 * A troca de DNS (DNS rebinding) depende de um domínio do atacante apontar para este PC.
 * Por isso só valem localhost, endereços IP e o nome desta máquina.
 */
function isAllowedHostname(hostname: string): boolean {
  const name = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (name === 'localhost' || net.isIP(name) !== 0) return true;

  const machine = os.hostname().toLowerCase();
  if (machine && (name === machine || name === `${machine}.local`)) return true;

  const redirect = process.env.GOOGLE_REDIRECT_URI;
  if (!redirect) return false;
  try {
    return new URL(redirect).hostname.toLowerCase() === name;
  } catch {
    return false;
  }
}

function isSameOrigin(origin: string, host: URL): boolean {
  try {
    const parsed = new URL(origin);
    return /^https?:$/.test(parsed.protocol) && parsed.host === host.host;
  } catch {
    return false;
  }
}

/**
 * Diz por que o pedido deve ser recusado, ou null se pode seguir.
 * Clientes que não são navegador (o ESP32) não enviam Origin nem Sec-Fetch-Site e seguem aceitos.
 */
export function getRejectionReason(req: http.IncomingMessage, pathname: string): string | null {
  const host = parseHost(req.headers.host);
  if (!host || !isAllowedHostname(host.hostname)) return 'Endereço do servidor não reconhecido';

  const origin = req.headers.origin;
  if (origin !== undefined && !isSameOrigin(origin, host)) return 'Origem não permitida';

  // Pedidos como <img src> não levam Origin, mas o navegador informa de onde vieram.
  const site = req.headers['sec-fetch-site'];
  if (pathname.startsWith('/api/') && (site === 'cross-site' || site === 'same-site')) {
    const isOAuthReturn = pathname === OAUTH_CALLBACK_ROUTE && req.headers['sec-fetch-mode'] === 'navigate';
    if (!isOAuthReturn) return 'Origem não permitida';
  }
  return null;
}

/** Lê o corpo inteiro, ou devolve null assim que ele passa do limite. */
function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer | null> {
  if (Number(req.headers['content-length'] || 0) > limit) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > limit) {
        chunks.length = 0;
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendError(res: http.ServerResponse, status: number, message: string): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  // Fecha a conexão: o corpo recusado pode nem ter sido lido.
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', Connection: 'close' });
  res.end(JSON.stringify({ error: message }));
}

export type ProtectedHandler = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  body: Buffer
) => void | Promise<void>;

/** Servidor HTTP que só entrega ao handler pedidos já validados, com o corpo dentro do limite. */
export function createProtectedServer(handler: ProtectedHandler): http.Server {
  return http.createServer(async (req, res) => {
    try {
      let url: URL;
      try {
        url = new URL(req.url || '/', 'http://localhost');
      } catch {
        sendError(res, 400, 'Endereço inválido');
        return;
      }

      const rejection = getRejectionReason(req, url.pathname);
      if (rejection) {
        sendError(res, 403, rejection);
        return;
      }

      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-Frame-Options', 'SAMEORIGIN');
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');

      let body: Buffer | null = Buffer.alloc(0);
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        body = await readBody(req, AUDIO_ROUTES.has(url.pathname) ? MAX_AUDIO_BODY_BYTES : MAX_BODY_BYTES);
      }
      if (!body) {
        sendError(res, 413, 'Conteúdo maior que o permitido');
        return;
      }

      await handler(req, res, url, body);
    } catch (err) {
      console.error('[HTTP] Erro não tratado na rota:', err);
      sendError(res, 500, 'Erro interno');
    }
  });
}

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
