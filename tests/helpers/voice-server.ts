import { ChildProcess, spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import net from 'net';
import os from 'os';
import path from 'path';

const ROOT = path.join(__dirname, '..', '..');
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitFor<T>(probe: () => T | Promise<T>, what: string, ms = 5000): Promise<NonNullable<T>> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value) return value as NonNullable<T>;
    if (Date.now() > deadline) throw new Error(`Não aconteceu a tempo: ${what}`);
    await sleep(20);
  }
}

function frame(opcode: number, data: Buffer): Buffer {
  const head =
    data.length < 126
      ? Buffer.from([0x80 | opcode, data.length])
      : Buffer.from([0x80 | opcode, 126, data.length >> 8, data.length & 0xff]);
  return Buffer.concat([head, data]);
}

/** Placa de mentira: um servidor WebSocket mínimo, no papel do ESP32. */
export class FakeBoard {
  private server = http.createServer();
  private socket: net.Socket | null = null;
  private inbox = Buffer.alloc(0);
  public port = 0;
  public connections = 0;
  /** Bytes de áudio que a EVA mandou tocar na placa. */
  public playedBytes = 0;
  public commands: any[] = [];
  /** Placa travada: a conexão continua aberta, mas nada mais chega dela. */
  public frozen = false;
  private telemetry?: NodeJS.Timeout;

  async start(port = 0): Promise<void> {
    this.server.on('upgrade', (req, socket) => {
      const accept = crypto
        .createHash('sha1')
        .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
      this.socket = socket as net.Socket;
      this.inbox = Buffer.alloc(0);
      this.connections++;
      socket.on('data', (d: Buffer) => this.read(d));
      socket.on('error', () => {});
    });
    await new Promise<void>((r) => this.server.listen(port, '127.0.0.1', r));
    this.port = (this.server.address() as net.AddressInfo).port;
    // O firmware manda o nível do microfone várias vezes por segundo.
    this.telemetry = setInterval(() => this.json({ level: 0, rms: 0 }), 200);
  }

  private read(data: Buffer): void {
    this.inbox = Buffer.concat([this.inbox, data]);
    for (;;) {
      if (this.inbox.length < 6) return;
      const opcode = this.inbox[0] & 0x0f;
      let len = this.inbox[1] & 0x7f;
      let at = 2;
      if (len === 126) {
        len = this.inbox.readUInt16BE(2);
        at = 4;
      }
      if (this.inbox.length < at + 4 + len) return;
      const mask = this.inbox.subarray(at, at + 4);
      const body = Buffer.from(this.inbox.subarray(at + 4, at + 4 + len)).map((b, i) => b ^ mask[i % 4]);
      this.inbox = this.inbox.subarray(at + 4 + len);
      if (opcode === 1) this.commands.push(JSON.parse(Buffer.from(body).toString()));
      else if (opcode === 2) this.playedBytes += len;
    }
  }

  json(message: object): void {
    if (this.frozen) return;
    this.socket?.write(frame(1, Buffer.from(JSON.stringify(message))));
  }

  /** Manda uma fala inteira de uma vez só, como numa rede que acabou de destravar. */
  speak(bytes: number, { end = true } = {}): void {
    const parts = [frame(1, Buffer.from('{"type":"audio_stream_start"}'))];
    for (let left = bytes; left > 0; left -= 4096) parts.push(frame(2, Buffer.alloc(Math.min(4096, left), 9)));
    if (end) parts.push(frame(1, Buffer.from('{"type":"audio_stream_end"}')));
    this.socket?.write(Buffer.concat(parts));
  }

  /** Corta a conexão sem despedida, como numa queda de energia ou de Wi-Fi. */
  drop(): void {
    this.socket?.destroy();
    this.socket = null;
  }

  stop(): void {
    clearInterval(this.telemetry);
    this.drop();
    this.server.close();
  }
}

export interface Mode {
  stt?: string;
  sttText?: string;
  sttDelayMs?: number;
  llm?: string;
  llmText?: string;
  llmDelayMs?: number;
  llmTool?: { name: string; args: Record<string, unknown> };
  tts?: string;
}

/** O servidor de verdade, com provedores simulados e banco descartável. */
export class VoiceServer {
  public readonly dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eva-voz-'));
  private readonly modeFile = path.join(this.dir, 'mode.json');
  private child?: ChildProcess;
  private sse = new AbortController();
  public base = '';
  public output = '';
  public events: any[] = [];

  setMode(mode: Mode): void {
    // Troca atômica: o servidor pode estar lendo o arquivo agora.
    fs.writeFileSync(`${this.modeFile}.tmp`, JSON.stringify(mode));
    fs.renameSync(`${this.modeFile}.tmp`, this.modeFile);
  }

  /** Bytes de cada áudio que chegou ao serviço de transcrição. */
  sttSizes(): number[] {
    try {
      return fs.readFileSync(`${this.modeFile}.stt`, 'utf8').trim().split('\n').map(Number);
    } catch {
      return [];
    }
  }

  async start(env: Record<string, string> = {}): Promise<void> {
    if (!fs.existsSync(this.modeFile)) this.setMode({});
    const port = await new Promise<number>((resolve) => {
      const probe = net.createServer().listen(0, '127.0.0.1', () => {
        const p = (probe.address() as net.AddressInfo).port;
        probe.close(() => resolve(p));
      });
    });
    this.base = `http://127.0.0.1:${port}`;
    this.output = '';
    const child = (this.child = spawn(
      process.execPath,
      ['--require', path.join(ROOT, 'tests/helpers/offline-providers.cjs'), '--import', 'tsx', 'src/server.ts'],
      {
        cwd: ROOT,
        env: {
          ...process.env, PORT: String(port), EVA_STORE_PATH: ':memory:', ESP32_IP: '127.0.0.1:9',
          EVA_TEST_MODE_FILE: this.modeFile, GROQ_API_KEYS: 'chave-de-teste', GEMINI_API_KEYS: '', DEEPGRAM_API_KEYS: '',
          ...env,
        },
      }
    ));
    child.stdout!.on('data', (d) => (this.output += d));
    child.stderr!.on('data', (d) => (this.output += d));
    await waitFor(
      () => {
        if (child.exitCode !== null) throw new Error('encerrou');
        return fetch(`${this.base}/api/status`).then((r) => r.ok, () => false);
      },
      'o servidor subir',
      20_000
    ).catch(() => {
      throw new Error(`O servidor não subiu:\n${this.output}`);
    });
  }

  /** Abre a página (só o canal de eventos). */
  async openPage(): Promise<void> {
    this.sse = new AbortController();
    const stream = await fetch(`${this.base}/api/serial/stream`, { signal: this.sse.signal });
    void (async () => {
      let buf = '';
      for await (const chunk of stream.body as any) {
        buf += Buffer.from(chunk).toString();
        const parts = buf.split('\n\n');
        buf = parts.pop()!;
        for (const p of parts) this.events.push(JSON.parse(p.slice(6)));
      }
    })().catch(() => {});
  }

  spoken(): string[] {
    return this.events
      .filter((e) => e.type === 'audio_sentence_chunk')
      .map((e) => Buffer.from(e.data, 'base64').toString());
  }

  status(): string | undefined {
    return this.events.filter((e) => e.type === 'voice_status').at(-1)?.state;
  }

  async post(route: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
    const raw = body instanceof Uint8Array;
    const res = await fetch(`${this.base}${route}`, {
      method: 'POST',
      headers,
      body: raw ? (body as any) : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  }

  /** Uma fala captada pelo microfone do computador. */
  voice(headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
    return this.post('/api/pipeline/voice', new Uint8Array(4000).fill(9), {
      'X-Wake-Word-Mode': 'direct', 'X-Voice-Source': 'pc', ...headers,
    });
  }

  async get(route: string): Promise<any> {
    return (await fetch(`${this.base}${route}`)).json();
  }

  /** Encerra a proteção de eco do turno anterior, como a página faz ao parar de tocar. */
  async reset(mode: Mode = {}): Promise<void> {
    this.setMode(mode);
    await this.post('/api/speaker/state', { speaking: false });
    await sleep(50);
    this.events.length = 0;
  }

  async kill(): Promise<void> {
    this.sse.abort();
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode) return;
    const gone = new Promise((r) => child.once('exit', r));
    child.kill('SIGKILL');
    await gone;
  }

  async dispose(): Promise<void> {
    await this.kill();
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}
