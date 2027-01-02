// Carregado com --require no servidor de teste: nenhum provedor real é chamado.
// O modo de falha vem do arquivo em EVA_TEST_MODE_FILE, relido a cada chamada.
const fs = require('fs');
const Module = require('module');
const { PassThrough } = require('stream');

// Nenhum teste abre programa, discador ou navegador de verdade.
const childProcess = require('child_process');
childProcess.execFile = (...args) => {
  const done = args.at(-1);
  if (typeof done === 'function') setImmediate(() => done(new Error('bloqueado no teste')));
};

const mode = () => {
  try {
    return JSON.parse(fs.readFileSync(process.env.EVA_TEST_MODE_FILE, 'utf8'));
  } catch {
    return {};
  }
};
const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const wait = (ms, signal) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms || 0);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(signal.reason);
    });
  });

globalThis.fetch = async (url, init = {}) => {
  const isStt = String(url).includes('/audio/transcriptions');
  const isLlm = String(url).includes('/chat/completions');
  const m = mode();
  const state = isStt ? m.stt : isLlm ? m.llm : 'ok';
  if (isStt && process.env.EVA_TEST_MODE_FILE) {
    fs.appendFileSync(`${process.env.EVA_TEST_MODE_FILE}.stt`, `${init.body.get('file').size}\n`);
  }
  await wait(isStt ? m.sttDelayMs : isLlm ? m.llmDelayMs : 0, init.signal);
  if (state === 'limit') return json(429, { error: { message: 'Rate limit, try again in 0.5s' } });
  if (state === 'down') throw new TypeError('fetch failed');
  if (isStt) return json(200, { text: m.sttText ?? 'Eva, qual a capital da França?', duration: 2 });
  if (isLlm) {
    const messages = JSON.parse(init.body).messages;
    // A ferramenta é pedida uma vez; com o resultado em mãos, o modelo responde.
    const delta =
      m.llmTool && messages.at(-1).role === 'user'
        ? { tool_calls: [{ index: 0, id: 'c1', function: { name: m.llmTool.name, arguments: JSON.stringify(m.llmTool.args) } }] }
        : { content: m.llmText ?? 'A capital da França é Paris.' };
    return new Response(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`, { status: 200 });
  }
  return json(200, {});
};

class FakeEdgeTTS {
  async setMetadata() {
    this._ws = { readyState: 1, ping() {} };
  }
  toStream(text) {
    const audioStream = new PassThrough();
    const state = mode().tts;
    if (state === 'down') setImmediate(() => audioStream.destroy(new Error('edge fora do ar')));
    else if (state === 'stray') {
      // Biblioteca que falha fora de qualquer promessa observada
      Promise.reject(new Error('falha solta no serviço de voz'));
      audioStream.end(Buffer.from(`MP3:${text}`));
    } else audioStream.end(Buffer.from(`MP3:${text}`));
    return { audioStream };
  }
  close() {}
}
const load = Module._load;
Module._load = function (id, ...rest) {
  return id === 'msedge-tts'
    ? { MsEdgeTTS: FakeEdgeTTS, OUTPUT_FORMAT: { AUDIO_24KHZ_48KBITRATE_MONO_MP3: 'mp3' } }
    : load.call(this, id, ...rest);
};
