// Carregado com --require no servidor de teste: nenhum provedor real é chamado.
// O modo de falha vem do arquivo em EVA_TEST_MODE_FILE, relido a cada chamada.
const fs = require('fs');
const Module = require('module');
const { PassThrough } = require('stream');

const mode = () => {
  try {
    return JSON.parse(fs.readFileSync(process.env.EVA_TEST_MODE_FILE, 'utf8'));
  } catch {
    return {};
  }
};
const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

globalThis.fetch = async (url) => {
  const isStt = String(url).includes('/audio/transcriptions');
  const isLlm = String(url).includes('/chat/completions');
  const state = isStt ? mode().stt : isLlm ? mode().llm : 'ok';
  if (state === 'limit') return json(429, { error: { message: 'Rate limit, try again in 0.5s' } });
  if (state === 'down') throw new TypeError('fetch failed');
  if (isStt) return json(200, { text: 'Eva, qual a capital da França?', duration: 2 });
  if (isLlm) {
    const line = JSON.stringify({ choices: [{ delta: { content: 'A capital da França é Paris.' } }] });
    return new Response(`data: ${line}\n\ndata: [DONE]\n\n`, { status: 200 });
  }
  return json(200, {});
};

class FakeEdgeTTS {
  async setMetadata() {
    this._ws = { readyState: 1, ping() {} };
  }
  toStream(text) {
    const audioStream = new PassThrough();
    if (mode().tts === 'down') setImmediate(() => audioStream.destroy(new Error('edge fora do ar')));
    else audioStream.end(Buffer.from(`MP3:${text}`));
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
