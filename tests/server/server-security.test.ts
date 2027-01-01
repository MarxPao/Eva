import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChildProcess, spawn } from 'child_process';
import http from 'http';
import net from 'net';
import path from 'path';

const ROOT = path.join(__dirname, '..', '..');
const LAN_IP = '192.0.2.10'; // faixa reservada para documentação (RFC 5737)

let child: ChildProcess;
let port = 0;

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function send(
  method: string,
  target: string,
  opts: { headers?: http.OutgoingHttpHeaders; body?: string | Buffer; chunked?: boolean } = {}
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    let replied = false;
    const req = http.request(
      { host: '127.0.0.1', port, method, path: target, agent: false, headers: { Host: `localhost:${port}`, ...opts.headers } },
      (res) => {
        replied = true;
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') })
        );
        res.on('error', reject);
      }
    );
    req.on('error', (err) => {
      if (!replied) reject(err);
    });
    if (opts.body && !opts.chunked) req.setHeader('Content-Length', Buffer.byteLength(opts.body));
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

beforeAll(async () => {
  port = await new Promise<number>((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const p = (probe.address() as net.AddressInfo).port;
      probe.close(() => resolve(p));
    });
  });
  child = spawn(process.execPath, ['--require', path.join(ROOT, 'tests/helpers/offline-providers.cjs'), '--import', 'tsx', 'src/server.ts'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), EVA_STORE_PATH: ':memory:', ESP32_IP: '127.0.0.1', GROQ_API_KEYS: 'chave-de-teste', GEMINI_API_KEYS: '', DEEPGRAM_API_KEYS: '' },
    stdio: 'ignore',
  });
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      if ((await send('GET', '/api/status')).status === 200) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('O servidor não subiu para o teste.');
}, 25_000);

afterAll(() => {
  child?.kill();
});

describe('Proteção do servidor HTTP', () => {
  it('entrega a página e a API para a própria Eva, por localhost ou pelo IP do PC', async () => {
    for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`, `${LAN_IP}:${port}`]) {
      expect((await send('GET', '/', { headers: { Host: host } })).status).toBe(200);
      const api = await send('POST', '/api/life/tasks', {
        headers: { Host: host, Origin: `http://${host}`, 'Sec-Fetch-Site': 'same-origin' },
        body: JSON.stringify({ titulo: 'teste' }),
      });
      expect(api.status).toBe(200);
      expect(api.headers['access-control-allow-origin']).toBeUndefined();
    }
  });

  it('recusa leitura e ação pedidas por outro site', async () => {
    for (const origin of ['https://site-malicioso.example', 'null', 'http://localhost:1']) {
      const headers = { Origin: origin };
      expect((await send('GET', '/api/actions', { headers })).status).toBe(403);
      expect((await send('GET', '/api/serial/stream', { headers })).status).toBe(403);
      expect((await send('OPTIONS', '/api/actions/call', { headers })).status).toBe(403);
      expect((await send('POST', '/api/life/tasks', { headers, body: '{"titulo":"invasora"}' })).status).toBe(403);
    }
    expect((await send('GET', '/api/life')).body).not.toContain('invasora');
  });

  it('recusa GET sem Origin que o navegador marca como vindo de outro site', async () => {
    const headers = { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'no-cors' };
    expect((await send('GET', '/api/tts?text=oi', { headers })).status).toBe(403);
  });

  it('aceita a volta do login do Google, que é navegação vinda de outro site', async () => {
    const headers = { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate' };
    const res = await send('GET', '/api/auth/youtube/callback?error=access_denied', { headers });
    expect(res.status).toBe(400);
    expect(res.body).toContain('access_denied');
  });

  it('não devolve HTML injetado na volta do login', async () => {
    const res = await send('GET', `/api/auth/youtube/callback?error=${encodeURIComponent('<script>alert(1)</script>')}`);
    expect(res.body).not.toContain('<script>alert(1)');
  });

  it('recusa Host desconhecido (troca de DNS), mesmo com Origin igual', async () => {
    const host = `rebind.example:${port}`;
    expect((await send('GET', '/api/actions', { headers: { Host: host } })).status).toBe(403);
    expect((await send('GET', '/api/actions', { headers: { Host: host, Origin: `http://${host}` } })).status).toBe(403);
    expect((await send('GET', '/', { headers: { Host: host } })).status).toBe(403);
  });

  it('recusa WebSocket aberto por outro site', async () => {
    const res = await send('GET', '/api/serial/stream', {
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        Origin: 'https://site-malicioso.example',
      },
    });
    expect(res.status).toBe(403);
  });

  it('o ESP32 continua entrando: POST de áudio pelo IP da rede, sem Origin', async () => {
    const res = await send('POST', '/api/pipeline/voice', {
      headers: { Host: `${LAN_IP}:${port}`, 'Content-Type': 'audio/wav' },
      body: Buffer.alloc(50),
    });
    // Chegou à rota de voz: o áudio curto demais é recusado por ela, não pela proteção.
    expect(res.status).toBe(400);
    expect(res.body).toContain('insuficiente');
  });

  it('limita o corpo, com ou sem Content-Length, e continua no ar', async () => {
    const big = Buffer.alloc(1024 * 1024 + 1, 0x20);
    expect((await send('POST', '/api/life/tasks', { body: big })).status).toBe(413);
    expect((await send('POST', '/api/life/tasks', { body: big, chunked: true })).status).toBe(413);
    // Áudio tem um limite maior: 60 s de gravação do ESP32 passam de 1 MB.
    const voice = await send('POST', '/api/pipeline/voice', { headers: { 'Content-Length': 26 * 1024 * 1024 } , body: Buffer.alloc(10), chunked: true });
    expect(voice.status).toBe(413);
    expect((await send('GET', '/api/status')).status).toBe(200);
  });

  it('serve só a página, nunca os outros arquivos do projeto', async () => {
    for (const file of ['/package.json', '/.gitignore', '/.env.example', '/src/server.ts', '/index.html/../package.json']) {
      expect((await send('GET', file)).status).toBe(404);
    }
    expect((await send('GET', '/index.html')).status).toBe(200);
  });

  it('endereço malformado não derruba o servidor', async () => {
    expect((await send('GET', '//')).status).toBe(400);
    expect((await send('GET', '/api/status')).status).toBe(200);
  });
});
