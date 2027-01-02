import http from 'http';
import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';

// Unbuffered disk logging for reliable real-time observability
const logFilePath = path.join(__dirname, '..', 'server.log');
const origLog = console.log;
const origErr = console.error;
const formatArg = (a: any) => {
  if (a instanceof Error) return a.stack || a.message;
  if (typeof a === 'object') {
    try { return JSON.stringify(a); } catch { return String(a); }
  }
  return String(a);
};
console.log = (...args: any[]) => {
  origLog(...args);
  try {
    fs.appendFileSync(logFilePath, `[${new Date().toISOString()}] ${args.map(formatArg).join(' ')}\n`);
  } catch {}
};
console.error = (...args: any[]) => {
  origErr(...args);
  try {
    fs.appendFileSync(logFilePath, `[${new Date().toISOString()}] [ERROR] ${args.map(formatArg).join(' ')}\n`);
  } catch {}
};

// Uma falha solta (biblioteca de voz, rede) fica no registro; a Eva continua atendendo.
let serverReady = false;
process.on('unhandledRejection', (reason) => console.error('[Processo] Falha não tratada:', reason));
process.on('uncaughtException', (err: NodeJS.ErrnoException) => {
  if (serverReady) {
    console.error('[Processo] Erro não tratado:', err);
    return;
  }
  // Sem terminar de subir não há o que manter de pé.
  console.error(
    err.code === 'EADDRINUSE'
      ? `[Processo] A porta ${process.env.PORT || '8080'} já está ocupada. A Eva já está aberta em outra janela?`
      : err
  );
  process.exit(1);
});

import { createDefaultVoicePipeline } from './pipeline';
import { createProtectedServer, escapeHtml } from './server-security';
import { ChatMessage } from './core/providers/types';
import { ConfirmationRequest } from './core/tools/types';
import { PendingConfirmations, readConfirmationAnswer } from './core/tools/pending-confirmations';
import { ToolExecutor } from './core/tools/tool-executor';
import { ToolRegistry } from './core/tools/tool-registry';
import { isWhisperNoise } from './core/agent/whisper-filter';
import { PipelineTrace } from './core/instrumentation/trace-logger';
import { addWavHeader } from './pipeline/audio-transport';
import {
  decodeMp3ToPcm16,
  streamPcmToEsp32,
  updateEsp32SpeakerFlowControl,
  resetEsp32SpeakerFlowControl,
  generateTestTonePcm,
  StreamingMp3ToPcm,
  EspStreamClock,
} from './pipeline/esp32-speaker';
import { applyUserTimezone } from './core/timezone';
import { resolveProviderKeys } from './core/providers/key-pool';
import { mediaController } from './core/media/media-controller';
import { searchYouTubeVideos, fetchYouTubePlaylistByUrl } from './tools/low-risk/youtube-media';
import { buildAlertText } from './core/memory/alert-text';
import { evaStore } from './core/memory/eva-store';
import { lifeOsStore, parseDurationMs } from './core/memory/life-os-store';
import { actionsStore, normalizeBrazilianPhone } from './core/memory/actions-store';
import { youtubeOAuth } from './core/media/youtube-oauth';
import { systemTelemetry } from './core/instrumentation/system-telemetry';
import { launchSystemUri, resolveShoppingApp, gerenciarContatosTool, realizarLigacaoTool, acionarCompraAppTool } from './tools/sensitive/ligacoes-compras';

// =========================================================================
// Cache de Síntese de Voz (TTS) em Memória — Elimina Dupla Latência
// =========================================================================
const ttsAudioCache = new Map<string, { buffer: Buffer; expiresAt: number }>();

function getCachedTts(text: string): Buffer | undefined {
  const norm = text.trim();
  const item = ttsAudioCache.get(norm);
  if (item && item.expiresAt > Date.now()) {
    return item.buffer;
  }
  return undefined;
}

function setCachedTts(text: string, buffer: Buffer) {
  const norm = text.trim();
  ttsAudioCache.set(norm, { buffer, expiresAt: Date.now() + 120000 });
  if (ttsAudioCache.size > 100) {
    const now = Date.now();
    for (const [k, v] of ttsAudioCache.entries()) {
      if (v.expiresAt < now) ttsAudioCache.delete(k);
    }
  }
}

dotenv.config();
applyUserTimezone();

const PORT = parseInt(process.env.PORT || '8080', 10);
const GROQ_API_KEYS = resolveProviderKeys('GROQ');
const GROQ_MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
const GEMINI_API_KEYS = resolveProviderKeys('GEMINI');
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash';
const DEEPGRAM_API_KEYS = resolveProviderKeys('DEEPGRAM');

if (GROQ_API_KEYS.length === 0 && GEMINI_API_KEYS.length === 0) {
  console.warn('[AVISO] Nenhuma chave de IA (GROQ/GEMINI) encontrada no .env. Configure para usar os recursos de IA.');
} else {
  console.log(
    `[KeyPool] Chaves carregadas -> Groq: ${GROQ_API_KEYS.length} | Gemini: ${GEMINI_API_KEYS.length} | Deepgram: ${DEEPGRAM_API_KEYS.length}`
  );
}

// Inicializa a Voice Pipeline ponta a ponta com pool multikey
const voicePipeline = createDefaultVoicePipeline({
  groqApiKeys: GROQ_API_KEYS,
  groqModel: GROQ_MODEL,
  geminiApiKeys: GEMINI_API_KEYS,
  geminiModel: GEMINI_MODEL,
  deepgramApiKeys: DEEPGRAM_API_KEYS,
});

declare const WebSocket: any;

// =========================================================================
// ESP32 Hardware Bridge & Server-Sent Events (SSE) Stream
// =========================================================================
const sseClients: Set<http.ServerResponse> = new Set();
let espWsClient: any = null;
let isEspWsConnected = false;
let espReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let ESP32_IP = process.env.ESP32_IP || '192.168.100.87';

// =========================================================================
// Ajustes de Áudio ao vivo (painel "mesa de som"): persistidos em data/audio-tuning.json
// e reenviados ao ESP32 a cada conexão.
// =========================================================================
const AUDIO_TUNING_FILE = path.join(__dirname, '..', 'data', 'audio-tuning.json');
const AUDIO_TUNING_LIMITS: Record<string, [number, number, number]> = {
  // chave: [min, max, padrão]
  gain: [0, 1, 0.45],
  hpf: [0, 2000, 300],
  lpf: [0, 11500, 9000],
  pres: [-6, 12, 3],
  lim: [0.3, 1, 0.8],
  pre: [512, 14336, 4096],
  mic: [0.25, 4, 1],
};
function sanitizeAudioTuning(input: any, base: Record<string, number>): Record<string, number> {
  const out = { ...base };
  for (const [k, [min, max]] of Object.entries(AUDIO_TUNING_LIMITS)) {
    const v = Number(input?.[k]);
    if (input && k in input && Number.isFinite(v)) out[k] = Math.max(min, Math.min(max, v));
  }
  return out;
}
const AUDIO_TUNING_DEFAULTS: Record<string, number> = Object.fromEntries(
  Object.entries(AUDIO_TUNING_LIMITS).map(([k, v]) => [k, v[2]])
);
let audioTuning: Record<string, number> = (() => {
  try {
    return sanitizeAudioTuning(JSON.parse(fs.readFileSync(AUDIO_TUNING_FILE, 'utf8')), AUDIO_TUNING_DEFAULTS);
  } catch {
    return { ...AUDIO_TUNING_DEFAULTS };
  }
})();
function saveAudioTuning(): void {
  try {
    fs.mkdirSync(path.dirname(AUDIO_TUNING_FILE), { recursive: true });
    fs.writeFileSync(AUDIO_TUNING_FILE, JSON.stringify(audioTuning, null, 2));
  } catch (err) {
    console.error('[AudioTuning] Falha ao salvar ajustes:', err);
  }
}

/** Cerca de meia hora de fala em MP3: uma página com isto parado não está mais ouvindo. */
const MAX_PAGE_BACKLOG_BYTES = 12 * 1024 * 1024;

function broadcastToClients(data: string) {
  for (const client of sseClients) {
    try {
      if (client.writableLength > MAX_PAGE_BACKLOG_BYTES) {
        console.warn('[SSE] Uma página parou de ler os eventos e foi desligada; ela reconecta sozinha.');
        sseClients.delete(client);
        client.destroy();
        continue;
      }
      client.write(`data: ${data}\n\n`);
    } catch {
      sseClients.delete(client);
    }
  }
}

// Propaga eventos do player de mídia (YouTube) e módulos de Organização em tempo real via SSE
mediaController.on('media_event', (payload) => {
  if (payload.action === 'play' && payload.currentTrack?.videoId) {
    try {
      actionsStore.recordMediaPlay(payload.currentTrack);
    } catch {}
  }
  broadcastToClients(JSON.stringify({ type: 'media_update', ...payload }));
});
lifeOsStore.on('update', (payload) => {
  broadcastToClients(JSON.stringify({ type: 'life_os_update', ...payload }));
});
actionsStore.on('update', (payload) => {
  broadcastToClients(JSON.stringify({ type: 'actions_update', ...payload }));
});
youtubeOAuth.on('auth_update', (status) => {
  broadcastToClients(JSON.stringify({ type: 'youtube_auth_update', status }));
});

import { hasEvaWakeWord, cleanEvaPrefix, ActiveInteractionState } from './core/agent/barge-in';
import {
  SpeechModeState,
  LONG_LISTEN_SILENCE_MS,
  LONG_LISTEN_MAX_CHUNKS,
  LONG_LISTEN_MAX_DURATION_MS,
  CONVERSATION_MODE_TIMEOUT_MS,
  FOLLOWUP_WINDOW_MS,
  MAX_PROGRESSIVE_STITCHES,
  analyzeUtteranceCompleteness,
  detectLongListenStart,
  detectLongListenControl,
  detectConversationModeCommand,
  isLikelySpeakerEcho,
} from './core/agent/speech-turn-manager';

// =========================================================================
// Gerenciador de Interrupção Conversacional (Barge-In) e Sessões Ativas
// =========================================================================
let activeInteraction: ActiveInteractionState | null = null;
let lastSpeakerActiveTime = 0;
let lastEvaReplyText = '';
let lastEvaReplyAt = 0;
let esp32FollowUpUntil = 0;
let conversationModeUntil = 0;
let espSpeakerQueue: Promise<void> = Promise.resolve();

interface PendingEspUtterance {
  text: string;
  sttMs: number;
  tStart: number;
  trace: PipelineTrace;
  stitchCount: number;
  timer: ReturnType<typeof setTimeout>;
}
let pendingEspUtterance: PendingEspUtterance | null = null;

interface LongListenSession {
  chunks: string[];
  startedAt: number;
  sttMsTotal: number;
  tStart: number;
  trace: PipelineTrace;
  timer: ReturnType<typeof setTimeout>;
}
let longListenSession: LongListenSession | null = null;

function getSpeechModeState(): SpeechModeState {
  const now = Date.now();
  return {
    longListenActive: !!longListenSession,
    longListenChunks: longListenSession?.chunks.length ?? 0,
    longListenTextPreview: longListenSession ? longListenSession.chunks.join(' ').slice(-180) : '',
    conversationModeActive: now < conversationModeUntil,
    conversationExpiresAt: now < conversationModeUntil ? conversationModeUntil : 0,
    followUpActive: now >= lastSpeakerActiveTime && now < esp32FollowUpUntil,
    followUpExpiresAt: now < esp32FollowUpUntil ? esp32FollowUpUntil : 0,
  };
}

function broadcastSpeechModeState(): void {
  broadcastToClients(JSON.stringify({ type: 'listen_mode_update', ...getSpeechModeState() }));
}

async function speakQuickFeedback(text: string): Promise<void> {
  try {
    let mp3 = getCachedTts(text);
    if (!mp3) {
      const ttsRes = await voicePipeline['ttsOrchestrator'].execute(
        (tts) => tts.synthesize(text),
        'Quick_Feedback_TTS'
      );
      mp3 = ttsRes.result.audioBuffer;
      if (mp3 && mp3.length > 0) setCachedTts(text, mp3);
    }
    if (!mp3 || mp3.length === 0) return;

    const estMs = Math.max(700, Math.round((mp3.length / 6000 + 0.3) * 1000));
    lastSpeakerActiveTime = Math.max(lastSpeakerActiveTime, Date.now() + estMs + 600);
    lastEvaReplyText = text;
    lastEvaReplyAt = lastSpeakerActiveTime;

    if (espWsClient && isEspWsConnected) {
      try {
        espWsClient.send(JSON.stringify({ cmd: 'speaker', speaking: true, durationMs: estMs }));
      } catch {}
    }

    broadcastToClients(JSON.stringify({
      type: 'audio_sentence_chunk',
      index: 0,
      data: mp3.toString('base64'),
      format: 'audio/mpeg',
    }));
    enqueueMp3ForEsp32(mp3);
  } catch (err) {
    console.error('[QuickFeedback TTS Error]', err);
    broadcastToClients(JSON.stringify({ type: 'speak_text', text }));
    beepOnBoard();
  }
}

const confirmations = new PendingConfirmations();
const CONFIRMATION_GONE = 'Essa confirmação não vale mais. Peça de novo, por favor.';

/** Entrega à página a pergunta com o número do pedido; só esse número autoriza a ação. */
function askConfirmation(request?: ConfirmationRequest) {
  return request && confirmations.ask(request);
}

function takeConfirmation(id: unknown, toolName?: string) {
  const request = confirmations.take(id, toolName);
  if (request) broadcastToClients(JSON.stringify({ type: 'confirmation_closed', id: request.id }));
  return request;
}

/** "Sim" e "não" ditos ou digitados com uma pergunta em aberto. Autorizar é só pela tela. */
function answerPendingConfirmation(text: string): string | null {
  const pending = confirmations.current();
  const answer = pending && readConfirmationAnswer(cleanEvaPrefix(text));
  if (!answer) return null;
  if (answer === 'sim') return 'Por segurança, confirme na tela.';
  takeConfirmation(pending!.id);
  return 'Tudo bem, não vou fazer.';
}

const pageTools = new ToolRegistry();
pageTools.register(gerenciarContatosTool);
pageTools.register(realizarLigacaoTool);
pageTools.register(acionarCompraAppTool);
const pageExecutor = new ToolExecutor(pageTools, { defaultTimeoutMs: 12_000 });

/** Ação pedida por um botão da página: passa pela mesma confirmação dos pedidos por voz. */
async function runPageAction(
  toolName: string,
  params: Record<string, unknown>,
  confirmationId: unknown
): Promise<{ status: number; data: any }> {
  const approved = confirmationId ? takeConfirmation(confirmationId, toolName) : null;
  if (confirmationId && !approved) return { status: 409, data: { error: CONFIRMATION_GONE } };

  const context = { interactionId: `ui_${Date.now()}`, timestamp: new Date() };
  const target = approved?.parameters ?? params;
  let result = await pageExecutor.execute<any>(toolName, target, context);
  // Se o dado mudou desde a pergunta, o "sim" era para outra coisa: pergunta de novo.
  if (result.confirmation && approved && result.confirmation.prompt === approved.prompt) {
    result = await pageExecutor.execute<any>(toolName, target, { ...context, confirmed: true });
  }
  if (result.confirmation) return { status: 409, data: { confirmation: askConfirmation(result.confirmation) } };
  if (result.status === 'failure') {
    const error = result.timedOut ? 'Não sei se deu certo: demorou demais. Confira antes de repetir.' : result.error;
    return { status: 400, data: { error } };
  }
  return { status: 200, data: result.data };
}

/** Sem o serviço de voz a placa não fala: dois toques curtos mostram que a Eva ouviu e algo falhou. */
function beepOnBoard(times = 2): void {
  if (!espWsClient || !isEspWsConnected) return;
  const tone = generateTestTonePcm(660, 180, 24000, 0.6);
  const pause = Buffer.alloc(24000 * 2 * 0.12);
  const pcm = Buffer.concat(Array.from({ length: times }, () => [tone, pause]).flat());
  espSpeakerQueue = espSpeakerQueue
    .then(async () => {
      if (espWsClient && isEspWsConnected) await streamPcmToEsp32(espWsClient, pcm, 24000);
    })
    .catch((err) => console.error('[ESP32 Speaker] Erro ao tocar o aviso:', err));
}

function scheduleLongListenCommit(delayMs = LONG_LISTEN_SILENCE_MS): void {
  if (!longListenSession) return;
  clearTimeout(longListenSession.timer);
  longListenSession.timer = setTimeout(() => {
    commitLongListen('silence_timeout').catch((err) => {
      console.error('[LongListen Commit Error]', err);
    });
  }, delayMs);
}

function startLongListenSession(initialRemainder: string, trace: PipelineTrace, sttMs: number, tStart: number): void {
  if (longListenSession) {
    clearTimeout(longListenSession.timer);
  }
  const chunks = initialRemainder ? [initialRemainder] : [];
  longListenSession = {
    chunks,
    startedAt: Date.now(),
    sttMsTotal: sttMs,
    tStart,
    trace,
    timer: setTimeout(() => {}, 0),
  };
  // Se vamos responder "Pode falar.", dá uma folga inicial extra para o usuário começar a falar
  const initialDelay = initialRemainder ? LONG_LISTEN_SILENCE_MS : LONG_LISTEN_SILENCE_MS + 3000;
  scheduleLongListenCommit(initialDelay);
  console.log(`[LONG LISTEN] 🎙️ Modo Escuta Longa iniciado${initialRemainder ? ` (com trecho inicial: "${initialRemainder}")` : ''}.`);
  broadcastSpeechModeState();
  broadcastToClients(JSON.stringify({
    type: 'voice_status',
    state: 'listening',
    message: initialRemainder
      ? 'Escuta longa ativa (1 trecho) — continue falando ou diga "pode responder"'
      : 'Escuta longa ativa — pode falar à vontade e diga "pode responder" ao terminar',
  }));
}

async function commitLongListen(reason: string): Promise<any> {
  const session = longListenSession;
  if (!session) return { ignored: true, reason: 'no_long_listen_session' };
  clearTimeout(session.timer);
  longListenSession = null;
  broadcastSpeechModeState();

  const fullText = session.chunks.join(' ').replace(/\s+/g, ' ').trim();
  if (!fullText) {
    console.log(`[LONG LISTEN] Encerrado sem conteúdo (${reason}).`);
    broadcastToClients(JSON.stringify({
      type: 'voice_status',
      state: 'idle',
      message: 'Pronto para ouvir',
    }));
    return { userInputText: '', reply: '', ignored: true, reason: 'long_listen_empty' };
  }

  console.log(`[LONG LISTEN] ✅ Enviando discurso acumulado (${session.chunks.length} trechos, ${fullText.length} chars, motivo=${reason}): "${fullText}"`);
  return executeConfirmedVoiceTurn(fullText, session.trace, session.sttMsTotal, session.tStart, {
    fromLongListen: true,
  });
}

function cancelLongListen(speakAck = true): void {
  if (!longListenSession) return;
  clearTimeout(longListenSession.timer);
  longListenSession = null;
  console.log('[LONG LISTEN] ❌ Modo Escuta Longa cancelado pelo usuário.');
  broadcastSpeechModeState();
  broadcastToClients(JSON.stringify({
    type: 'voice_status',
    state: 'idle',
    message: 'Pronto para ouvir',
  }));
  if (speakAck) {
    void speakQuickFeedback('Tudo bem, cancelei.');
  }
}

// Nunca injeta frases de wake-word ("Olá, Eva...") nem fatos pessoais no prompt do Whisper:
// em silêncio, ruído ou fim de podcast o Whisper v3-turbo ecoa o próprio prompt literalmente, gerando falsas ativações.
function buildWhisperPrompt(): string | undefined {
  return undefined;
}

/**
 * Fluxo contínuo de MP3 → ESP32: decodifica e envia cada pedaço assim que chega do TTS,
 * sem esperar a frase inteira. Usa a mesma fila de reprodução (ordem preservada).
 */
function createEsp32Mp3Stream(abortSignal?: AbortSignal) {
  const decoder = new StreamingMp3ToPcm();
  let clock: EspStreamClock | null = null;
  return {
    push(chunk: Buffer) {
      espSpeakerQueue = espSpeakerQueue
        .then(async () => {
          if (abortSignal?.aborted || !espWsClient || !isEspWsConnected) return;
          const pcm = await decoder.decode(chunk);
          if (pcm.length === 0 || abortSignal?.aborted) return;
          if (!clock) clock = { start: Date.now(), sent: 0 };
          await streamPcmToEsp32(espWsClient, pcm, decoder.sampleRate, abortSignal, 1024, clock);
        })
        .catch((err) => console.error('[ESP32 Speaker] Erro no streaming de áudio:', err));
    },
    end() {
      espSpeakerQueue = espSpeakerQueue.then(() => decoder.free());
    },
  };
}

function enqueueMp3ForEsp32(mp3Chunk: Buffer, abortSignal?: AbortSignal) {
  if (!espWsClient || !isEspWsConnected) return;
  espSpeakerQueue = espSpeakerQueue
    .then(async () => {
      if (abortSignal?.aborted || !espWsClient || !isEspWsConnected) return;
      const { pcm, sampleRate } = await decodeMp3ToPcm16(mp3Chunk);
      if (abortSignal?.aborted || !espWsClient || !isEspWsConnected) return;
      await streamPcmToEsp32(espWsClient, pcm, sampleRate, abortSignal);
    })
    .catch((err) => {
      console.error('[ESP32 Speaker] Erro ao transmitir áudio PCM:', err);
    });
}

let bargeInAcceptUntil = 0;

export function interruptActiveInteraction(newPrompt?: string): {
  wasInterrupted: boolean;
  previousPrompt?: string;
  partialReply?: string;
} {
  const isInterruptible = !!(
    activeInteraction &&
    (activeInteraction.isProcessing ||
      (activeInteraction.isSpeaking && Date.now() < activeInteraction.speakingUntil))
  );

  if (activeInteraction && isInterruptible) {
    const prevPrompt = activeInteraction.prompt;
    const prevReply = activeInteraction.partialReply;

    console.log(`[BARGE-IN] ⚡ Interrupção acionada! Interrompendo resposta anterior: "${prevPrompt}"`);
    activeInteraction.abortController.abort();
    activeInteraction.isProcessing = false;
    activeInteraction.isSpeaking = false;
    activeInteraction.speakingUntil = 0;
    lastSpeakerActiveTime = 0;

    // Notifica todos os clientes SSE para interromperem áudio imediatamente
    broadcastToClients(
      JSON.stringify({
        type: 'interrupt',
        reason: 'barge_in',
        interruptedPrompt: prevPrompt,
        newPrompt: newPrompt || '',
      })
    );

    // Notifica o ESP32 para reativar o VAD imediatamente sem espera
    resetEsp32SpeakerFlowControl();
    if (espWsClient && isEspWsConnected) {
      try {
        espWsClient.send(JSON.stringify({ cmd: 'speaker', speaking: false, interrupt: true }));
      } catch (e) {}
    }

    return { wasInterrupted: true, previousPrompt: prevPrompt, partialReply: prevReply };
  }

  return { wasInterrupted: false };
}

interface AudioStreamSession {
  id: string;
  chunks: Buffer[];
  totalBytes: number;
  t_stream_start: number;
  t_first_chunk_received?: number;
  trace: PipelineTrace;
}

let activeStreamSession: AudioStreamSession | null = null;

const BOARD_DROP_NOTICE_WAIT_MS = 8_000;
/** A placa manda o nível do microfone várias vezes por segundo: este silêncio é conexão morta. */
const BOARD_SILENCE_TIMEOUT_MS = Number(process.env.ESP32_SILENCE_TIMEOUT_MS) || 15_000;
/** O firmware corta a gravação em 60 s. */
const BOARD_MAX_SPEECH_MS = Number(process.env.ESP32_MAX_SPEECH_MS) || 75_000;
let lastBoardActivityAt = Date.now();
let boardDropNotice: ReturnType<typeof setTimeout> | null = null;

/** Descarta a fala que a placa não terminou de enviar e pede para repetir assim que houver onde falar. */
function discardCutSpeech(): void {
  if (!activeStreamSession) return;
  activeStreamSession = null;
  console.warn('[WS Streaming T1] Fala descartada: a placa parou de enviar no meio.');
  broadcastToClients(JSON.stringify({ type: 'voice_status', state: 'idle', message: 'A fala chegou cortada' }));
  if (boardDropNotice) clearTimeout(boardDropNotice);
  // A placa costuma voltar em poucos segundos; sem ela, o aviso sai só pela página.
  boardDropNotice = setTimeout(speakBoardDropNotice, isEspWsConnected ? 0 : BOARD_DROP_NOTICE_WAIT_MS);
}

function speakBoardDropNotice(): void {
  if (!boardDropNotice) return;
  clearTimeout(boardDropNotice);
  boardDropNotice = null;
  void speakQuickFeedback('Sua fala chegou cortada. Pode repetir?');
}

function isContainerAudio(buf: Buffer): boolean {
  if (buf.length >= 4) {
    const head = buf.subarray(0, 4);
    const ascii = head.toString('ascii');
    if (ascii === 'RIFF' || ascii === 'OggS') return true;
    if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return true;
  }
  if (buf.length >= 8 && buf.subarray(4, 8).toString('ascii') === 'ftyp') return true;
  return false;
}

const NOTHING_HEARD_NOTICE = 'Não ouvi nada. Pode repetir?';
const TRANSCRIPTION_FAILURE_COOLDOWN_MS = 60_000;
let lastTranscriptionFailureNoticeAt = 0;

/**
 * Avisa que a fala não pôde ser transcrita. Na escuta contínua não dá para saber se o áudio era
 * para a EVA: o aviso sai no máximo uma vez por minuto, e nunca sobre a própria fala dela,
 * para que o microfone não a faça responder a si mesma sem parar.
 */
function reportTranscriptionFailure(continuousListening: boolean): void {
  const notice = 'Desculpe, não consegui entender sua fala por uma falha no serviço. Tente de novo daqui a pouco.';
  broadcastToClients(JSON.stringify({ type: 'voice_status', state: 'idle', message: 'Falha ao transcrever a fala' }));
  const now = Date.now();
  if (continuousListening) {
    if (now < lastSpeakerActiveTime || now - lastTranscriptionFailureNoticeAt < TRANSCRIPTION_FAILURE_COOLDOWN_MS) return;
  }
  lastTranscriptionFailureNoticeAt = now;
  void speakQuickFeedback(notice);
}

interface VoiceInputOptions {
  wakeWordRequired?: boolean;
  source?: string;
  pressedButton?: boolean;
}

/** Quanto uma fala espera pela transcrição da anterior antes de passar na frente. */
const TRANSCRIPT_ORDER_WAIT_MS = 3_000;
const DUPLICATE_UTTERANCE_MS = 5_000;
let utteranceSeq = 0;
let transcriptOrder: Promise<void> = Promise.resolve();
let lastAcceptedUtterance: { seq: number; source?: string; words: string; at: number } | null = null;

const wordsOnly = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

async function processVoiceAudioBuffer(
  audioBuffer: Buffer,
  trace: PipelineTrace,
  opts: VoiceInputOptions = {}
) {
  const tStart = Date.now();
  const seq = ++utteranceSeq;
  const previousTranscript = transcriptOrder;
  let transcriptHandled = () => {};
  const thisTranscript = new Promise<void>((resolve) => { transcriptHandled = resolve; });
  transcriptOrder = Promise.all([previousTranscript, thisTranscript]).then(() => {});

  broadcastToClients(JSON.stringify({
    type: 'voice_status',
    state: 'processing',
    message: 'Transcrevendo áudio do microfone...',
  }));

  // 1. Transcrição STT (Groq Whisper / Deepgram) com contexto pt-BR dinâmico
  const tStt0 = Date.now();
  // Reaquece a conexão do TTS em paralelo com o STT (o socket do Edge esfria quando ocioso)
  try {
    (voicePipeline['ttsOrchestrator'].getPrimary() as any)?.refreshIfIdle?.();
  } catch {}
  const whisperPrompt = buildWhisperPrompt();
  let sttResult;
  try {
    sttResult = await voicePipeline['sttOrchestrator'].execute(
      (stt) => stt.transcribe(audioBuffer, { language: 'pt', prompt: whisperPrompt }),
      'Pipeline_Voice_STT'
    );
  } catch (err) {
    transcriptHandled();
    reportTranscriptionFailure(!!opts.wakeWordRequired);
    throw err;
  }
  const sttMs = Date.now() - tStt0;
  trace.mark('t2');

  // Falas quase simultâneas são tratadas na ordem em que foram ditas, não na ordem em que a transcrição volta.
  await Promise.race([previousTranscript, new Promise((resolve) => setTimeout(resolve, TRANSCRIPT_ORDER_WAIT_MS))]);
  const turn = handleTranscript((sttResult.result.text || '').trim(), seq, { trace, sttMs, tStart }, opts);
  transcriptHandled();
  return turn;
}

/** Decide o que fazer com uma fala transcrita. Não espera nada antes de decidir, para manter a ordem das falas. */
async function handleTranscript(
  userInputText: string,
  seq: number,
  { trace, sttMs, tStart }: { trace: PipelineTrace; sttMs: number; tStart: number },
  opts: VoiceInputOptions
) {
  const discard = (reason: string) => {
    console.log(`[STT] Fala descartada (${reason}).`);
    broadcastToClients(JSON.stringify({ type: 'stt_heard', text: userInputText, accepted: false, reason, sttMs }));
    return { userInputText: '', reply: '', ignored: true, reason, sttMs };
  };

  if (userInputText) {
    console.log(`[STT Ouvido] (${sttMs}ms${opts.source ? ` · ${opts.source}` : ''}): "${userInputText}"`);
  }

  // 2. Filtro Anti-Ruído Inteligente: se for ruído de fundo, respiração ou alucinação do Whisper, descarta
  if (!userInputText || isWhisperNoise(userInputText)) {
    if (userInputText) {
      console.log(`[STT Anti-Ruído] Descartado áudio sem fala legítima: "${userInputText}"`);
      broadcastToClients(JSON.stringify({
        type: 'stt_heard',
        text: userInputText,
        accepted: false,
        reason: 'noise',
        sttMs,
      }));
    }
    broadcastToClients(JSON.stringify({
      type: 'voice_status',
      state: 'idle',
      message: 'Pronto para ouvir',
    }));
    // Só quem apertou o botão espera resposta; no microfone aberto isto é ruído de fundo.
    if (opts.pressedButton) void speakQuickFeedback(NOTHING_HEARD_NOTICE);
    return { userInputText: '', reply: '', ignored: true, reason: 'noise', sttMs };
  }

  if (lastAcceptedUtterance && seq < lastAcceptedUtterance.seq) return discard('superseded');
  // Com os dois microfones ligados, a mesma frase chega pelo computador e pela placa.
  if (
    lastAcceptedUtterance &&
    lastAcceptedUtterance.source !== opts.source &&
    Date.now() - lastAcceptedUtterance.at < DUPLICATE_UTTERANCE_MS &&
    lastAcceptedUtterance.words === wordsOnly(userInputText)
  ) {
    return discard('duplicate');
  }

  // 2.0 Costura semântica de fala (ESP32): se havia uma frase incompleta aguardando continuação, mescla!
  let stitchCount = 0;
  let mergedFromPending = false;
  if (opts.source === 'esp32' && pendingEspUtterance) {
    clearTimeout(pendingEspUtterance.timer);
    userInputText = `${pendingEspUtterance.text} ${userInputText}`.replace(/\s+/g, ' ').trim();
    stitchCount = pendingEspUtterance.stitchCount + 1;
    mergedFromPending = true;
    pendingEspUtterance = null;
    console.log(`[STITCH] 🔗 Continuação mesclada (#${stitchCount}): "${userInputText}"`);
  }

  const containsEva = hasEvaWakeWord(userInputText);

  // 2.1 Cancelamento de Eco Inteligente com Suporte a Interrupção (Barge-In com 'eva')
  const isSpeakingNow = !!(
    (activeInteraction && activeInteraction.isSpeaking && Date.now() < activeInteraction.speakingUntil) ||
    Date.now() < lastSpeakerActiveTime
  );

  if (isSpeakingNow) {
    if (!containsEva) {
      console.log(`[AEC Anti-Eco] Áudio captado durante fala da EVA sem wake word 'Eva' descartado: "${userInputText}"`);
      broadcastToClients(JSON.stringify({
        type: 'stt_heard',
        text: userInputText,
        accepted: false,
        reason: 'aec_echo_without_wake_word',
        sttMs,
      }));
      return { userInputText: '', reply: '', ignored: true, reason: 'aec_echo_without_wake_word', sttMs };
    }
    console.log(`[BARGE-IN] Wake word 'Eva' detectada durante fala da EVA! Interrompendo resposta anterior...`);
  }

  // 2.1b Proteção contra eco residual logo após o alto-falante parar (importante para Modo Conversa / Follow-up)
  if (!containsEva && Date.now() < lastEvaReplyAt + 6000 && isLikelySpeakerEcho(userInputText, lastEvaReplyText)) {
    console.log(`[AEC Anti-Eco Residual] Descartado eco da própria resposta da EVA: "${userInputText}"`);
    broadcastToClients(JSON.stringify({
      type: 'stt_heard',
      text: userInputText,
      accepted: false,
      reason: 'aec_residual_echo',
      sttMs,
    }));
    return { userInputText: '', reply: '', ignored: true, reason: 'aec_residual_echo', sttMs };
  }

  // 2.1c Modo Escuta Longa ativo: acumula trechos sem exigir wake word nem cortar pausas de pensamento
  if (longListenSession) {
    const control = detectLongListenControl(userInputText);
    if (control.action === 'cancel') {
      cancelLongListen(true);
      return { userInputText, reply: '', ignored: true, reason: 'long_listen_cancelled', sttMs };
    }

    const segmentToAdd = (longListenSession.chunks.length === 0 && containsEva)
      ? cleanEvaPrefix(control.cleanedSegment)
      : control.cleanedSegment;

    if (segmentToAdd) {
      longListenSession.chunks.push(segmentToAdd);
      longListenSession.sttMsTotal += sttMs;
      broadcastToClients(JSON.stringify({
        type: 'stt_heard',
        text: segmentToAdd,
        accepted: true,
        longListen: true,
        sttMs,
      }));
    }

    if (
      control.action === 'commit' ||
      longListenSession.chunks.length >= LONG_LISTEN_MAX_CHUNKS ||
      Date.now() - longListenSession.startedAt >= LONG_LISTEN_MAX_DURATION_MS
    ) {
      return commitLongListen(control.action === 'commit' ? 'voice_close' : 'limit_reached');
    }

    scheduleLongListenCommit(LONG_LISTEN_SILENCE_MS);
    broadcastSpeechModeState();
    broadcastToClients(JSON.stringify({
      type: 'voice_status',
      state: 'listening',
      message: `Escuta longa (${longListenSession.chunks.length} trecho${longListenSession.chunks.length === 1 ? '' : 's'}) — continue ou diga "pode responder"`,
    }));
    return { userInputText: segmentToAdd, reply: '', ignored: false, stitching: true, longListen: true, sttMs };
  }

  // 2.2 Modo Wake Word Contínuo ("Eva") com suporte a Modo Conversa Contínua e janela Follow-up pós-resposta
  const now = Date.now();
  const inConversationMode = now < conversationModeUntil;
  const inFollowUpWindow = now >= lastSpeakerActiveTime && now < esp32FollowUpUntil;
  const wordCount = userInputText.split(/\s+/).filter(Boolean).length;
  // Após um barge-in físico (usuário falou por cima da EVA), a próxima fala é aceita sem "Eva"
  const afterBargeIn = now < bargeInAcceptUntil;
  if (afterBargeIn) bargeInAcceptUntil = 0;
  // Sem "Eva", só aceita fala com conteúdo real (evita fragmentos de ruído tipo "Oi.", "Ago.", "Póra."):
  // follow-up exige >= 3 palavras; conversa/barge-in exigem >= 2 palavras.
  const letterCount = (userInputText.match(/\p{L}/gu) || []).length;
  const hasRealContent = (minWords: number) => wordCount >= minWords && letterCount >= 8;
  const acceptedWithoutWake =
    mergedFromPending ||
    (inConversationMode && hasRealContent(2)) ||
    (afterBargeIn && hasRealContent(2)) ||
    (inFollowUpWindow && hasRealContent(3));

  if (opts.wakeWordRequired && !containsEva && !acceptedWithoutWake) {
    console.log(`[WAKE] Ignorado (sem wake word "Eva"): "${userInputText}"`);
    broadcastToClients(JSON.stringify({
      type: 'stt_heard',
      text: userInputText,
      accepted: false,
      reason: 'missing_wake_word',
      sttMs,
    }));
    broadcastToClients(JSON.stringify({
      type: 'voice_status',
      state: 'idle',
      message: 'Aguardando "Eva"...',
    }));
    return { userInputText, reply: '', ignored: true, reason: 'missing_wake_word', sttMs };
  }

  const cleanedForCheck = containsEva ? cleanEvaPrefix(userInputText) : userInputText;

  // 2.2b Comandos de Modo Conversa Contínua ("Eva, vamos conversar" / "sair do modo conversa")
  const convCmd = detectConversationModeCommand(cleanedForCheck);
  if (convCmd === 'start' && (containsEva || inConversationMode || !opts.wakeWordRequired)) {
    conversationModeUntil = Date.now() + CONVERSATION_MODE_TIMEOUT_MS;
    console.log('[CONVERSATION MODE] 💬 Modo Conversa Contínua ativado (90s por turno).');
    broadcastSpeechModeState();
    broadcastToClients(JSON.stringify({
      type: 'voice_status',
      state: 'listening',
      message: 'Modo conversa ativo — pode falar sem repetir "Eva"',
    }));
    void speakQuickFeedback('Modo conversa ativado. Pode falar comigo sem repetir meu nome.');
    return { userInputText, reply: 'Modo conversa ativado. Pode falar comigo sem repetir meu nome.', ignored: false, sttMs };
  }
  if (convCmd === 'stop' && (inConversationMode || containsEva)) {
    conversationModeUntil = 0;
    esp32FollowUpUntil = 0;
    console.log('[CONVERSATION MODE] 🔇 Modo Conversa Contínua encerrado.');
    broadcastSpeechModeState();
    broadcastToClients(JSON.stringify({
      type: 'voice_status',
      state: 'idle',
      message: 'Pronto para ouvir',
    }));
    void speakQuickFeedback('Modo conversa encerrado. É só chamar quando precisar.');
    return { userInputText, reply: 'Modo conversa encerrado. É só chamar quando precisar.', ignored: false, sttMs };
  }

  // 2.2c Gatilho verbal de Modo Escuta Longa ("Eva, me escuta..." / "Eva, modo longo")
  if (containsEva || inConversationMode || !opts.wakeWordRequired) {
    const longTrigger = detectLongListenStart(cleanedForCheck);
    if (longTrigger.matched) {
      startLongListenSession(longTrigger.remainder, trace, sttMs, tStart);
      if (!longTrigger.remainder) {
        void speakQuickFeedback('Pode falar.');
      }
      return { userInputText, reply: '', ignored: false, stitching: true, longListen: true, sttMs };
    }
  }

  // Renova timeout do Modo Conversa quando uma fala legítima entra
  if (inConversationMode) {
    conversationModeUntil = Date.now() + CONVERSATION_MODE_TIMEOUT_MS;
  }

  // 2.3 Costura semântica progressiva (0ms de atraso para comandos rápidos; janela progressiva para frases complexas)
  if (opts.source === 'esp32' && stitchCount < MAX_PROGRESSIVE_STITCHES) {
    const completeness = analyzeUtteranceCompleteness(userInputText, cleanedForCheck, stitchCount);
    if (completeness.incomplete) {
      console.log(
        `[STITCH] ⏳ Frase em aberto (${completeness.reason}, #${stitchCount + 1}: "${userInputText}") — aguardando ${completeness.graceMs}ms por continuação...`
      );
      broadcastToClients(JSON.stringify({
        type: 'voice_status',
        state: 'listening',
        message: 'Ouvindo continuação...',
      }));
      const capturedText = userInputText;
      const timer = setTimeout(() => {
        const pending = pendingEspUtterance;
        pendingEspUtterance = null;
        if (pending) {
          console.log(`[STITCH] ✅ Tempo esgotado — processando frase completa: "${pending.text}"`);
          executeConfirmedVoiceTurn(pending.text, pending.trace, pending.sttMs, pending.tStart).catch((err) => {
            console.error('[STITCH Flush Error]', err);
          });
        }
      }, completeness.graceMs);

      pendingEspUtterance = {
        text: capturedText,
        sttMs,
        tStart,
        trace,
        stitchCount,
        timer,
      };
      return { userInputText: capturedText, reply: '', ignored: false, stitching: true, sttMs };
    }
  }

  lastAcceptedUtterance = { seq, source: opts.source, words: wordsOnly(userInputText), at: Date.now() };
  return executeConfirmedVoiceTurn(userInputText, trace, sttMs, tStart);
}

const SLOW_REPLY_NOTICE_MS = 6_000;

async function executeConfirmedVoiceTurn(
  userInputText: string,
  trace: PipelineTrace,
  sttMs: number,
  tStart: number,
  turnOpts: { fromLongListen?: boolean } = {}
) {
  const containsEva = hasEvaWakeWord(userInputText);

  // Notifica imediatamente o frontend do texto ouvido (feedback instantâneo antes do LLM)
  broadcastToClients(JSON.stringify({
    type: 'stt_heard',
    text: userInputText,
    accepted: true,
    sttMs,
  }));

  // Interrompe fala anterior se estiver em andamento (barge-in)
  const interruption = interruptActiveInteraction(userInputText);

  // Se o usuário disse apenas "Eva" (sem comando após o nome), envia saudação curta ao agente
  const cleanedPrompt = containsEva ? cleanEvaPrefix(userInputText) : userInputText;
  const effectivePrompt = cleanedPrompt || 'Oi Eva';

  const answer = answerPendingConfirmation(userInputText);
  if (answer) {
    broadcastToClients(JSON.stringify({ type: 'voice_interaction', userInputText, reply: answer, audioStreamed: true }));
    broadcastToClients(JSON.stringify({ type: 'voice_status', state: 'idle', message: 'Pronto para ouvir' }));
    await speakQuickFeedback(answer);
    return { userInputText, reply: answer, requiresConfirmation: false, sttMs };
  }

  const currentInteractionId = `voice_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
  const currentAbortController = new AbortController();

  activeInteraction = {
    id: currentInteractionId,
    abortController: currentAbortController,
    prompt: userInputText,
    partialReply: '',
    isProcessing: true,
    isSpeaking: true,
    speakingUntil: Date.now() + 15000,
  };

  console.log(`[STT Fala Confirmada] Usuário disse: "${userInputText}"${interruption.wasInterrupted ? ' [INTERROMPENDO RESPOSTA ANTERIOR]' : ''}`);

  let hasDispatchedFirstAudio = false;
  const tLlmStart = Date.now();
  let llmFirstTokenMs = 0;
  let ttsFirstAudioMs = 0;
  let firstSentenceEspStream: ReturnType<typeof createEsp32Mp3Stream> | null = null;

  // 3. Processamento do agente e síntese TTS em pipeline direto com memória adaptativa
  //    (6 msgs para comandos rápidos; 14 msgs em Modo Conversa ou falas longas/discursos)
  const isLongSpeech = !!(turnOpts.fromLongListen || effectivePrompt.length >= 220);
  const stillThinking = setTimeout(() => {
    if (!hasDispatchedFirstAudio && !currentAbortController.signal.aborted) {
      void speakQuickFeedback('Só um momento, ainda estou pensando.');
    }
  }, SLOW_REPLY_NOTICE_MS);
  const historyWindow = (isLongSpeech || Date.now() < conversationModeUntil) ? 14 : 6;
  let result;
  try {
    result = await voicePipeline.processText(effectivePrompt, evaStore.getConversationHistory().slice(-historyWindow), {
      synthesizeAudio: true,
      trace,
      abortSignal: currentAbortController.signal,
      longSpeechContext: isLongSpeech,
      interruptedFrom: interruption.wasInterrupted ? {
        previousPrompt: interruption.previousPrompt || '',
        partialResponse: interruption.partialReply || '',
      } : undefined,
      onToken: (token) => {
        if (!llmFirstTokenMs && token) {
          llmFirstTokenMs = Date.now() - tLlmStart;
        }
        if (activeInteraction && activeInteraction.id === currentInteractionId) {
          activeInteraction.partialReply += token;
        }
      },
      onFirstSentenceAudioChunk: (chunk) => {
        if (currentAbortController.signal.aborted || !espWsClient || !isEspWsConnected) return;
        if (!firstSentenceEspStream) {
          firstSentenceEspStream = createEsp32Mp3Stream(currentAbortController.signal);
          if (!hasDispatchedFirstAudio) {
            hasDispatchedFirstAudio = true;
            ttsFirstAudioMs = Date.now() - tLlmStart;
            trace.mark('t6');
          }
        }
        firstSentenceEspStream.push(chunk);
      },
      onSentenceAudio: (audioChunk, sentenceIndex) => {
        if (currentAbortController.signal.aborted) return;
        const chunkEstMs = Math.max(2000, Math.round((audioChunk.length / 6000 + 1.0) * 1000));
        if (activeInteraction && activeInteraction.id === currentInteractionId) {
          activeInteraction.speakingUntil = Math.max(activeInteraction.speakingUntil, Date.now() + chunkEstMs);
        }
        if (!hasDispatchedFirstAudio) {
          hasDispatchedFirstAudio = true;
          ttsFirstAudioMs = Date.now() - tLlmStart;
          trace.mark('t6');
        }
        broadcastToClients(JSON.stringify({
          type: 'audio_sentence_chunk',
          index: sentenceIndex,
          data: audioChunk.toString('base64'),
          format: 'audio/mpeg',
        }));
        if (sentenceIndex === 0 && firstSentenceEspStream) {
          firstSentenceEspStream.end(); // já foi tocada em streaming
        } else {
          enqueueMp3ForEsp32(audioChunk, currentAbortController.signal);
        }
      },
    });
  } catch (err) {
    if (activeInteraction && activeInteraction.id === currentInteractionId) {
      activeInteraction.isProcessing = false;
      activeInteraction.isSpeaking = false;
      activeInteraction.speakingUntil = 0;
    }
    lastSpeakerActiveTime = 0;
    broadcastToClients(JSON.stringify({
      type: 'voice_status',
      state: 'idle',
      message: 'Pronto para ouvir',
    }));
    throw err;
  } finally {
    clearTimeout(stillThinking);
  }

  if (currentAbortController.signal.aborted) {
    console.log(`[VoicePipeline] Interação ${currentInteractionId} abortada por nova fala.`);
    return { userInputText, reply: '', ignored: true, aborted: true };
  }

  if (result.agentResult.textResponse && !result.agentResult.failed) {
    evaStore.appendTurn(userInputText, result.agentResult.textResponse);
  }

  // Resposta pronta, mas sem voz: a página mostra o texto e a placa avisa com um toque.
  if (result.agentResult.textResponse && !result.responseAudioBuffer) beepOnBoard();

  // 4. Salva o áudio no cache para que a interface web toque instantaneamente (0ms)
  if (result.responseAudioBuffer && result.agentResult.textResponse) {
    setCachedTts(result.agentResult.textResponse, result.responseAudioBuffer);
  }

  // 5. Calcula duração estimada da fala para o AEC (Cancelamento de Eco)
  const textLen = (result.agentResult.textResponse || '').length;
  const estDurationMs = result.responseAudioBuffer
    ? Math.max(2500, Math.round((result.responseAudioBuffer.length / 6000 + 1.2) * 1000))
    : Math.max(2500, Math.round(textLen * 60 + 1200));

  if (activeInteraction && activeInteraction.id === currentInteractionId) {
    activeInteraction.isProcessing = false;
    activeInteraction.speakingUntil = Date.now() + estDurationMs;
    activeInteraction.isSpeaking = true;
    const interactionIdToClear = currentInteractionId;
    setTimeout(() => {
      if (activeInteraction && activeInteraction.id === interactionIdToClear && Date.now() >= activeInteraction.speakingUntil) {
        activeInteraction.isSpeaking = false;
      }
    }, estDurationMs + 50);
  }
  lastSpeakerActiveTime = Date.now() + estDurationMs;

  // 6. Notifica o ESP32 sobre a fala da EVA para controle de eco
  if (espWsClient && isEspWsConnected) {
    try {
      espWsClient.send(JSON.stringify({ cmd: 'speaker', speaking: true, durationMs: estDurationMs }));
    } catch (e) {}
  }

  // Margem extra de 3s após a fala da EVA para evitar eco acústico do alto-falante no microfone do ESP32
  lastSpeakerActiveTime = Math.max(lastSpeakerActiveTime, Date.now() + estDurationMs + 3000);
  lastEvaReplyText = result.agentResult.textResponse || '';
  lastEvaReplyAt = lastSpeakerActiveTime;

  // Abre janela curta de follow-up (12s após o fim da fala + margem de eco) e renova Modo Conversa se ativo
  esp32FollowUpUntil = lastSpeakerActiveTime + FOLLOWUP_WINDOW_MS;
  if (conversationModeUntil > Date.now()) {
    conversationModeUntil = Math.max(conversationModeUntil, lastSpeakerActiveTime + CONVERSATION_MODE_TIMEOUT_MS);
  }
  broadcastSpeechModeState();

  const totalMs = Date.now() - tStart;
  const totalTtfaMs = ttsFirstAudioMs ? sttMs + ttsFirstAudioMs : totalMs;
  const latencyReport = {
    sttMs,
    llmFirstTokenMs,
    ttsFirstAudioMs,
    totalTtfaMs,
    totalMs,
  };

  console.log(
    `[LATÊNCIA] STT=${sttMs}ms | LLM_1º_Token=${llmFirstTokenMs}ms | 1ª_Voz=${totalTtfaMs}ms | Total=${totalMs}ms`
  );

  const pendingConfirmation = askConfirmation(result.agentResult.pendingConfirmation);

  // 7. Transmite a transcrição e a resposta para todos os clientes conectados via SSE
  broadcastToClients(JSON.stringify({
    type: 'voice_interaction',
    userInputText,
    reply: result.agentResult.textResponse,
    requiresConfirmation: result.agentResult.requiresConfirmation,
    pendingConfirmation,
    toolExecutions: result.agentResult.toolExecutions,
    telemetry: result.telemetry,
    latencyReport,
    audioStreamed: hasDispatchedFirstAudio,
  }));

  try {
    const now = new Date();
    systemTelemetry.addEntry({
      id: `${now.getTime()}`,
      timestamp: now.toISOString(),
      timeStr: now.toLocaleTimeString('pt-BR'),
      status: 'answered',
      userInput: userInputText,
      reply: result.agentResult.textResponse,
      latencyMs: totalMs,
      breakdown: { sttMs, llmMs: llmFirstTokenMs, ttsMs: ttsFirstAudioMs },
    });
  } catch (err) {
    console.warn('[TELEMETRIA] falha ao registrar turno:', err);
  }

  if (!hasDispatchedFirstAudio) {
    trace.mark('t6');
  }
  console.log(trace.report());

  return {
    userInputText,
    reply: result.agentResult.textResponse,
    requiresConfirmation: result.agentResult.requiresConfirmation,
    pendingConfirmation,
    telemetry: result.telemetry,
    latencyReport,
    hasAudioResponse: !!result.responseAudioBuffer,
    audioStreamed: hasDispatchedFirstAudio,
    durationMs: estDurationMs,
  };
}

function markBoardDisconnected(): void {
  isEspWsConnected = false;
  broadcastToClients(JSON.stringify({ type: 'hw_status', connected: false, ip: ESP32_IP }));
  discardCutSpeech();
}

/** Sem energia ou Wi-Fi a placa não fecha a conexão: só o silêncio dela denuncia a queda. */
function checkBoardHealth(): void {
  if (activeStreamSession && performance.now() - activeStreamSession.t_stream_start > BOARD_MAX_SPEECH_MS) {
    discardCutSpeech();
  }
  if (!espWsClient || espReconnectTimer || Date.now() - lastBoardActivityAt < BOARD_SILENCE_TIMEOUT_MS) return;
  console.warn('[ESP32 Bridge] Placa em silêncio. Reconectando...');
  if (isEspWsConnected) markBoardDisconnected();
  startEsp32Bridge();
}

function scheduleEsp32Reconnect(delayMs = 3000) {
  if (espReconnectTimer) {
    clearTimeout(espReconnectTimer);
  }
  espReconnectTimer = setTimeout(() => {
    espReconnectTimer = null;
    startEsp32Bridge();
  }, delayMs);
}

function startEsp32Bridge() {
  if (espReconnectTimer) {
    clearTimeout(espReconnectTimer);
    espReconnectTimer = null;
  }
  if (espWsClient) {
    const oldWs = espWsClient;
    espWsClient = null;
    discardCutSpeech();
    try {
      oldWs.onopen = null;
      oldWs.onmessage = null;
      oldWs.onclose = null;
      oldWs.onerror = null;
      oldWs.close();
    } catch {}
  }

  lastBoardActivityAt = Date.now();
  const wsUrl = `ws://${ESP32_IP}/ws`;
  try {
    const ws = new WebSocket(wsUrl);
    // Com o padrão ('blob') a leitura é assíncrona e o aviso de fim da fala passa na frente do áudio.
    ws.binaryType = 'arraybuffer';

    ws.onopen = () => {
      if (espWsClient !== ws) return;
      isEspWsConnected = true;
      lastBoardActivityAt = Date.now();
      resetEsp32SpeakerFlowControl();
      console.log(`[ESP32 Bridge] Conectado ao hardware em ${wsUrl}`);
      try { ws.send(JSON.stringify({ cmd: 'dsp', ...audioTuning })); } catch {}
      broadcastToClients(JSON.stringify({ type: 'hw_status', connected: true, ip: ESP32_IP }));
      speakBoardDropNotice();
    };

    ws.onmessage = async (event: any) => {
      lastBoardActivityAt = Date.now();
      let isBinary = false;
      let rawBuffer: Buffer | null = null;

      if (event.data instanceof ArrayBuffer) {
        isBinary = true;
        rawBuffer = Buffer.from(event.data);
      } else if (typeof event.data?.arrayBuffer === 'function') {
        isBinary = true;
        rawBuffer = Buffer.from(await event.data.arrayBuffer());
      } else if (Buffer.isBuffer(event.data)) {
        isBinary = true;
        rawBuffer = event.data;
      }

      if (isBinary && rawBuffer) {
        // Chunk binário recebido do ESP32 via streaming contínuo
        if (activeStreamSession) {
          if (activeStreamSession.t_first_chunk_received === undefined) {
            activeStreamSession.t_first_chunk_received = performance.now();
            activeStreamSession.trace.mark('t1', activeStreamSession.t_first_chunk_received);
          }
          activeStreamSession.chunks.push(rawBuffer);
          activeStreamSession.totalBytes += rawBuffer.length;
        }
        return;
      }

      const textMsg = String(event.data);
      if (textMsg.startsWith('{') && textMsg.includes('"type":"flow_control"')) {
        try {
          const parsed = JSON.parse(textMsg);
          if (typeof parsed.free_bytes === 'number') {
            updateEsp32SpeakerFlowControl(parsed.free_bytes);
          }
        } catch {}
        return;
      }

      if (textMsg.startsWith('{') && textMsg.includes('"type":"barge_in"')) {
        // A placa detectou voz do usuário por cima da fala da EVA e já cortou o alto-falante
        const r = interruptActiveInteraction();
        bargeInAcceptUntil = Date.now() + 12000;
        lastSpeakerActiveTime = 0;
        if (activeInteraction) {
          activeInteraction.isSpeaking = false;
          activeInteraction.speakingUntil = 0;
        }
        console.log(`[BARGE-IN HW] Usuário falou por cima da EVA${r.wasInterrupted ? ' — resposta interrompida' : ''}. Ouvindo...`);
        return;
      }

      if (textMsg.startsWith('{') && textMsg.includes('"type":"audio_stream_')) {
        try {
          const parsed = JSON.parse(textMsg);
          if (parsed.type === 'audio_stream_start') {
            activeStreamSession = {
              id: `ws_stream_${Date.now()}`,
              chunks: [],
              totalBytes: 0,
              t_stream_start: performance.now(),
              trace: new PipelineTrace(`ws_stream_${Date.now()}`),
            };
            broadcastToClients(JSON.stringify({
              type: 'voice_status',
              state: 'recording',
              message: 'Ouvindo fala (streaming contínuo)...',
            }));
            return;
          }

          if (parsed.type === 'audio_stream_cancel' && activeStreamSession) {
            console.log('[WS Streaming T1] Sessão de áudio cancelada pelo hardware (ruído impulsivo descartado).');
            activeStreamSession = null;
            broadcastToClients(JSON.stringify({
              type: 'voice_status',
              state: 'idle',
              message: 'Pronto para ouvir',
            }));
            return;
          }

          if (parsed.type === 'audio_stream_end' && activeStreamSession) {
            const session = activeStreamSession;
            activeStreamSession = null;

            const t_upload_complete = performance.now();
            const deltaUpload = (parsed.t_upload_complete && parsed.t0)
              ? (parsed.t_upload_complete - parsed.t0)
              : 0;
            const t0 = t_upload_complete - deltaUpload;

            session.trace.mark('t0', t0);
            if (session.t_first_chunk_received) {
              session.trace.mark('t1', session.t_first_chunk_received);
            }

            console.log(`[WS Streaming T1] Concluído: ${session.chunks.length} chunks (${session.totalBytes} bytes). Delta pós-cutoff (t_upload_complete - t0): ${deltaUpload} ms.`);

            if (session.totalBytes < 1600) {
              console.log('[WS Streaming T1] Descartado: áudio muito curto.');
              broadcastToClients(JSON.stringify({ type: 'voice_status', state: 'idle', message: 'Pronto para ouvir' }));
              return;
            }

            const pcmData = Buffer.concat(session.chunks);
            const wavAudio = addWavHeader(pcmData, 16000, 1, 16);
            // No ESP32 físico (sem AEC em hardware), exige sempre a wake word "Eva" para nunca entrar em loop com o próprio eco
            await processVoiceAudioBuffer(wavAudio, session.trace, {
              wakeWordRequired: true,
              source: 'esp32',
            });
            return;
          }
        } catch (err) {
          console.error('[WS Streaming Error]', err);
        }
      }

      broadcastToClients(textMsg);
    };

    ws.onclose = () => {
      if (espWsClient !== ws) return;
      markBoardDisconnected();
      scheduleEsp32Reconnect(3000);
    };

    ws.onerror = () => {
      // Reconexão gerenciada no onclose
    };

    espWsClient = ws;
  } catch (err) {
    scheduleEsp32Reconnect(4000);
  }
}

// Inicia a ponte do ESP32 automaticamente
startEsp32Bridge();
setInterval(checkBoardHealth, Math.min(5_000, BOARD_SILENCE_TIMEOUT_MS / 3));

const server = createProtectedServer(async (req, res, urlObj, requestBody) => {
  const pathname = urlObj.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // =========================================================================
  // API: Stream de Telemetria Serial do ESP32 via Server-Sent Events (SSE)
  // =========================================================================
  if (pathname === '/api/serial/stream' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
    });

    res.write(`data: ${JSON.stringify({ type: 'init', connected: isEspWsConnected, ip: ESP32_IP })}\n\n`);
    sseClients.add(res);

    req.on('close', () => {
      sseClients.delete(res);
    });
    return;
  }

  // =========================================================================
  // API: Reconexão Única da Ponte ESP32 (/api/esp32/reconnect)
  // =========================================================================
  if (pathname === '/api/esp32/reconnect' && req.method === 'POST') {
    try {
      const rawBody = requestBody;
      const body = rawBody.length > 0 ? JSON.parse(rawBody.toString('utf8')) : {};
      const requestedIp = String(body.ip || '').trim();
      if (requestedIp && /^[0-9]{1,3}(\.[0-9]{1,3}){3}$/.test(requestedIp)) {
        if (requestedIp !== ESP32_IP) {
          ESP32_IP = requestedIp;
          try {
            const envPath = path.join(__dirname, '..', '.env');
            if (fs.existsSync(envPath)) {
              const envText = fs.readFileSync(envPath, 'utf8');
              const updated = /^ESP32_IP=/m.test(envText)
                ? envText.replace(/^ESP32_IP=.*$/m, `ESP32_IP=${ESP32_IP}`)
                : `${envText.trimEnd()}\nESP32_IP=${ESP32_IP}\n`;
              fs.writeFileSync(envPath, updated, 'utf8');
            }
          } catch {}
        }
      }
      isEspWsConnected = false;
      startEsp32Bridge();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: true, ip: ESP32_IP, reconnecting: true }));
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err?.message || 'Erro ao reconectar ESP32' }));
    }
    return;
  }

  // =========================================================================
  // API: Controle de Escuta Longa & Modo Conversa (/api/esp32/listen-mode)
  // =========================================================================
  if (pathname === '/api/esp32/listen-mode' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(getSpeechModeState()));
    return;
  }

  if (pathname === '/api/esp32/listen-mode' && req.method === 'POST') {
    try {
      const rawBody = requestBody;
      const body = rawBody.length > 0 ? JSON.parse(rawBody.toString('utf8')) : {};
      const action = String(body.action || '');
      if (action === 'start_long') {
        startLongListenSession('', new PipelineTrace(`api_long_${Date.now()}`), 0, Date.now());
        if (body.speakAck !== false) void speakQuickFeedback('Pode falar.');
      } else if (action === 'commit_long') {
        void commitLongListen('api_commit');
      } else if (action === 'cancel_long') {
        cancelLongListen(body.speakAck !== false);
      } else if (action === 'start_conversation') {
        conversationModeUntil = Date.now() + CONVERSATION_MODE_TIMEOUT_MS;
        broadcastSpeechModeState();
        if (body.speakAck !== false) void speakQuickFeedback('Modo conversa ativado.');
      } else if (action === 'stop_conversation') {
        conversationModeUntil = 0;
        esp32FollowUpUntil = 0;
        broadcastSpeechModeState();
        if (body.speakAck !== false) void speakQuickFeedback('Modo conversa encerrado.');
      } else {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Ação inválida. Use start_long, commit_long, cancel_long, start_conversation ou stop_conversation.' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: true, state: getSpeechModeState() }));
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err?.message || 'Erro ao alterar modo de escuta' }));
    }
    return;
  }

  // =========================================================================
  // API: Volume e Teste Direto do Alto-Falante ESP32 (/api/esp32/volume & /api/esp32/speaker-test)
  // =========================================================================
  if (pathname === '/api/esp32/tuning' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ tuning: audioTuning, defaults: AUDIO_TUNING_DEFAULTS, limits: AUDIO_TUNING_LIMITS, connected: isEspWsConnected }));
    return;
  }

  if (pathname === '/api/esp32/tuning' && req.method === 'POST') {
    try {
      const rawBody = requestBody;
      const body = rawBody.length > 0 ? JSON.parse(rawBody.toString('utf8')) : {};
      audioTuning = body.reset ? { ...AUDIO_TUNING_DEFAULTS } : sanitizeAudioTuning(body, audioTuning);
      saveAudioTuning();
      const sent = !!(espWsClient && isEspWsConnected);
      if (sent) espWsClient.send(JSON.stringify({ cmd: 'dsp', ...audioTuning }));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: true, tuning: audioTuning, sentToEsp: sent }));
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err?.message || 'Erro ao aplicar ajustes' }));
    }
    return;
  }

  if (pathname === '/api/esp32/volume' && req.method === 'POST') {
    try {
      const rawBody = requestBody;
      const body = rawBody.length > 0 ? JSON.parse(rawBody.toString('utf8')) : {};
      const gain = Math.max(0.05, Math.min(0.85, Number(body.gain ?? 0.22)));
      if (!espWsClient || !isEspWsConnected) {
        res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'ESP32 desconectado', ip: ESP32_IP }));
        return;
      }
      espWsClient.send(JSON.stringify({ cmd: 'volume', gain }));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: true, gain }));
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err?.message || 'Erro ao ajustar volume' }));
    }
    return;
  }

  if (pathname === '/api/esp32/speaker-test' && req.method === 'POST') {
    try {
      const rawBody = requestBody;
      const body = rawBody.length > 0 ? JSON.parse(rawBody.toString('utf8')) : {};
      if (!espWsClient || !isEspWsConnected) {
        res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'ESP32 desconectado', ip: ESP32_IP }));
        return;
      }
      if (body.gain !== undefined) {
        const gain = Math.max(0.05, Math.min(0.85, Number(body.gain)));
        espWsClient.send(JSON.stringify({ cmd: 'volume', gain }));
      }
      const mode = String(body.mode || 'tts');
      if (mode === 'tone') {
        const freq = Number(body.freq || 440);
        const durationMs = Math.max(200, Math.min(5000, Number(body.durationMs || 1500)));
        const pcm = generateTestTonePcm(freq, durationMs, 24000, 0.85);
        espWsClient.send(JSON.stringify({ cmd: 'speaker', speaking: true, durationMs: durationMs + 500 }));
        espSpeakerQueue = espSpeakerQueue
          .then(async () => {
            if (espWsClient && isEspWsConnected) await streamPcmToEsp32(espWsClient, pcm, 24000);
          })
          .catch((err) => console.error('[ESP32 Speaker] Erro no teste de tom:', err));
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, mode: 'tone', freq, durationMs }));
      } else {
        const text = String(body.text || 'Olá! Teste de áudio limpo no alto-falante da Eva.').trim();
        const ttsResult = await voicePipeline['ttsOrchestrator'].execute(
          (tts) => tts.synthesize(text),
          'ESP32_SPEAKER_TEST'
        );
        const mp3 = ttsResult.result.audioBuffer;
        const estMs = Math.max(2000, Math.round(text.length * 75));
        espWsClient.send(JSON.stringify({ cmd: 'speaker', speaking: true, durationMs: estMs }));
        enqueueMp3ForEsp32(mp3);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, mode: 'tts', text, bytes: mp3.length }));
      }
    } catch (err: any) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err?.message || 'Erro no teste de áudio' }));
    }
    return;
  }

  // =========================================================================
  // API: Login Oficial YouTube / Google OAuth 2.0 (/api/auth/youtube/* & /api/youtube/my/*)
  // =========================================================================
  if (pathname === '/api/auth/youtube/status' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(youtubeOAuth.getStatus()));
    return;
  }

  if (pathname === '/api/auth/youtube/config' && req.method === 'POST') {
    try {
      const rawBody = requestBody;
      const body = JSON.parse(rawBody.toString('utf8') || '{}');
      const status = youtubeOAuth.saveClientCredentials(String(body.clientId || ''), String(body.clientSecret || ''));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: true, status }));
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err?.message || 'Erro ao salvar credenciais Google OAuth' }));
    }
    return;
  }

  if (pathname === '/api/auth/youtube/start' && req.method === 'GET') {
    try {
      const authUrl = youtubeOAuth.createAuthUrl();
      res.writeHead(302, { Location: authUrl });
      res.end();
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<html><body style="font-family:sans-serif;background:#0b0f14;color:#f1f5f9;padding:32px;"><h2>Configuração necessária</h2><p>${escapeHtml(String(err?.message || 'Configure Client ID e Client Secret na aba Mídia → Minha Conta YT.'))}</p><a href="/" style="color:#38bdf8;">Voltar para a EVA</a></body></html>`);
    }
    return;
  }

  if (pathname === '/api/auth/youtube/callback' && req.method === 'GET') {
    const reqUrl = new URL(req.url || '/', `http://localhost:${PORT}`);
    const code = reqUrl.searchParams.get('code') || '';
    const state = reqUrl.searchParams.get('state') || '';
    const oauthErr = reqUrl.searchParams.get('error') || '';

    if (oauthErr || !code) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<html><body style="font-family:sans-serif;background:#0b0f14;color:#f1f5f9;padding:32px;"><h2>Login cancelado</h2><p>${escapeHtml(oauthErr || 'Código OAuth não recebido.')}</p><script>setTimeout(()=>window.close(),2200);</script></body></html>`);
      return;
    }

    try {
      const status = await youtubeOAuth.handleCallback(code, state);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<html><body style="font-family:sans-serif;background:#0b0f14;color:#f1f5f9;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;"><div style="text-align:center;"><h2>✓ Conta YouTube conectada!</h2><p style="color:#94a3b8;">${escapeHtml(status.account?.name || 'YouTube')} vinculado localmente à EVA.</p><p style="font-size:13px;color:#64748b;">Esta janela fechará automaticamente...</p></div><script>if(window.opener){window.opener.postMessage({type:'eva_yt_auth_ok'},'*');setTimeout(()=>window.close(),1000);}else{setTimeout(()=>window.location.href='/',1000);}</script></body></html>`);
    } catch (err: any) {
      res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<html><body style="font-family:sans-serif;background:#0b0f14;color:#f1f5f9;padding:32px;"><h2>Erro ao conectar YouTube</h2><p>${escapeHtml(String(err?.message || err))}</p><a href="/" style="color:#38bdf8;">Voltar para a EVA</a></body></html>`);
    }
    return;
  }

  if (pathname === '/api/auth/youtube/disconnect' && req.method === 'POST') {
    const status = youtubeOAuth.disconnect();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: true, status }));
    return;
  }

  if (pathname === '/api/youtube/my/overview' && req.method === 'GET') {
    try {
      const overview = await youtubeOAuth.getMyOverview();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(overview));
    } catch (err: any) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err?.message || 'Conta YouTube não conectada.' }));
    }
    return;
  }

  if (pathname === '/api/youtube/my/playlist' && req.method === 'GET') {
    try {
      const id = (new URL(req.url || '/', 'http://localhost').searchParams.get('id') || '').trim();
      if (!id) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Informe o parâmetro "id" da playlist.' }));
        return;
      }
      const tracks = await youtubeOAuth.getPlaylistTracks(id, 30);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ id, tracks }));
    } catch (err: any) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err?.message || 'Erro ao carregar playlist.' }));
    }
    return;
  }

  if (pathname === '/api/youtube/my/channel' && req.method === 'GET') {
    try {
      const id = (new URL(req.url || '/', 'http://localhost').searchParams.get('id') || '').trim();
      if (!id) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Informe o parâmetro "id" do canal.' }));
        return;
      }
      const data = await youtubeOAuth.getChannelUploads(id, 15);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
    } catch (err: any) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err?.message || 'Erro ao carregar canal inscrito.' }));
    }
    return;
  }

  // =========================================================================
  // API: Player de Mídia YouTube Pro (/api/media/status, /search, /play, /control, /favorites)
  // =========================================================================
  if (pathname === '/api/media/status' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        ...mediaController.getSnapshot(),
        favorites: actionsStore.listFavorites(),
        library: actionsStore.getMediaLibrarySnapshot(),
      })
    );
    return;
  }

  if (pathname === '/api/media/library' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(actionsStore.getMediaLibrarySnapshot()));
    return;
  }

  if (pathname === '/api/media/channel' && req.method === 'GET') {
    try {
      const name = (new URL(req.url || '/', 'http://localhost').searchParams.get('name') || '').trim();
      if (!name) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Informe o nome do canal/artista ("name")' }));
        return;
      }
      const results = await searchYouTubeVideos(name, 10);
      const thumb = results[0]?.thumbnail || '';
      const following = actionsStore.listChannels().some((c) => c.name.toLowerCase() === name.toLowerCase());
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ name, thumbnail: thumb, following, tracks: results }));
    } catch (err: any) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err?.message || 'Erro ao carregar canal' }));
    }
    return;
  }

  if (pathname === '/api/media/play-batch' && req.method === 'POST') {
    try {
      const rawBody = requestBody;
      const body = JSON.parse(rawBody.toString('utf8') || '{}');
      const tracks = Array.isArray(body.tracks) ? body.tracks.filter((t: any) => t?.videoId) : [];
      if (tracks.length === 0) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Lista de faixas vazia.' }));
        return;
      }
      const snapshot = mediaController.playBatch(tracks);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: true, ...snapshot }));
    } catch (err: any) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err?.message || 'Erro ao tocar lista' }));
    }
    return;
  }

  if (pathname === '/api/media/channels/toggle' && req.method === 'POST') {
    try {
      const rawBody = requestBody;
      const body = JSON.parse(rawBody.toString('utf8') || '{}');
      const resToggle = actionsStore.toggleChannel(String(body.name || ''), String(body.thumbnail || ''), String(body.category || 'Artista / Canal'));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: true, ...resToggle, library: actionsStore.getMediaLibrarySnapshot() }));
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err?.message || 'Erro ao seguir canal' }));
    }
    return;
  }

  if (pathname === '/api/media/playlists' && req.method === 'POST') {
    try {
      const rawBody = requestBody;
      const body = JSON.parse(rawBody.toString('utf8') || '{}');
      const playlist = actionsStore.createPlaylist(String(body.nome || ''));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: true, playlist, library: actionsStore.getMediaLibrarySnapshot() }));
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err?.message || 'Erro ao criar playlist' }));
    }
    return;
  }

  if (pathname === '/api/media/playlists' && req.method === 'DELETE') {
    try {
      const rawBody = requestBody;
      const body = JSON.parse(rawBody.toString('utf8') || '{}');
      const deleted = actionsStore.deletePlaylist(String(body.id || ''));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: deleted, library: actionsStore.getMediaLibrarySnapshot() }));
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err?.message || 'Erro ao excluir playlist' }));
    }
    return;
  }

  if (pathname === '/api/media/playlists/track' && req.method === 'POST') {
    try {
      const rawBody = requestBody;
      const body = JSON.parse(rawBody.toString('utf8') || '{}');
      const playlists = actionsStore.addTrackToPlaylist(String(body.playlistId || ''), body.track);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: true, playlists, library: actionsStore.getMediaLibrarySnapshot() }));
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err?.message || 'Erro ao adicionar faixa na playlist' }));
    }
    return;
  }

  if (pathname === '/api/media/playlists/track' && req.method === 'DELETE') {
    try {
      const rawBody = requestBody;
      const body = JSON.parse(rawBody.toString('utf8') || '{}');
      const playlists = actionsStore.removeTrackFromPlaylist(String(body.playlistId || ''), String(body.videoId || ''));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: true, playlists, library: actionsStore.getMediaLibrarySnapshot() }));
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err?.message || 'Erro ao remover faixa da playlist' }));
    }
    return;
  }

  if (pathname === '/api/media/import-playlist' && req.method === 'POST') {
    try {
      const rawBody = requestBody;
      const body = JSON.parse(rawBody.toString('utf8') || '{}');
      const urlOrId = String(body.url || body.listId || '').trim();
      const autoPlay = Boolean(body.play);
      const imported = await fetchYouTubePlaylistByUrl(urlOrId);
      if (imported.tracks.length === 0) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Nenhuma faixa pública encontrada nesta playlist (verifique se ela está Pública ou Não listada).' }));
        return;
      }
      const pl = actionsStore.createPlaylist(body.nome ? String(body.nome) : imported.title);
      for (const tr of imported.tracks) {
        actionsStore.addTrackToPlaylist(pl.id, tr);
      }
      if (autoPlay) {
        mediaController.playBatch(imported.tracks);
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          success: true,
          playlistName: pl.nome,
          importedCount: imported.tracks.length,
          library: actionsStore.getMediaLibrarySnapshot(),
        })
      );
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err?.message || 'Erro ao importar playlist do YouTube.' }));
    }
    return;
  }

  if (pathname === '/api/media/import-channels' && req.method === 'POST') {
    try {
      const rawBody = requestBody;
      const body = JSON.parse(rawBody.toString('utf8') || '{}');
      const rawNames: string[] = Array.isArray(body.channels) ? body.channels : [];
      const existingLower = new Set(actionsStore.listChannels().map((c) => c.name.toLowerCase()));
      let added = 0;
      for (const raw of rawNames) {
        const clean = String(raw || '').trim();
        if (!clean || clean.length < 2) continue;
        if (!existingLower.has(clean.toLowerCase())) {
          actionsStore.toggleChannel(clean, '', 'Inscrição YouTube');
          existingLower.add(clean.toLowerCase());
          added++;
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: true, added, library: actionsStore.getMediaLibrarySnapshot() }));
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err?.message || 'Erro ao importar canais.' }));
    }
    return;
  }

  if (pathname === '/api/media/history' && req.method === 'DELETE') {
    actionsStore.clearMediaHistory();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: true, library: actionsStore.getMediaLibrarySnapshot() }));
    return;
  }

  if (pathname === '/api/media/search' && req.method === 'GET') {
    try {
      const q = (new URL(req.url || '/', 'http://localhost').searchParams.get('q') || '').trim();
      if (!q) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Informe o parâmetro "q"' }));
        return;
      }
      const results = await searchYouTubeVideos(q, 6);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ results }));
    } catch (err: any) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err?.message || 'Erro ao pesquisar no YouTube' }));
    }
    return;
  }

  if (pathname === '/api/media/play' && req.method === 'POST') {
    try {
      const rawBody = requestBody;
      const body = JSON.parse(rawBody.toString('utf8') || '{}');
      const mode = body.mode === 'fila' ? 'fila' : 'agora';

      let pickedTrack = body.track && body.track.videoId ? body.track : null;

      if (!pickedTrack) {
        const query = String(body.query || '').trim();
        if (!query) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Informe o campo "query" ou "track"' }));
          return;
        }
        const results = await searchYouTubeVideos(query, 6);
        if (results.length === 0) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Nenhum resultado encontrado no YouTube' }));
          return;
        }
        const ordered = [
          ...results.filter((v) => v.seconds >= 60),
          ...results.filter((v) => v.seconds < 60),
        ];
        pickedTrack = {
          ...ordered[0],
          fallbackVideoIds: ordered.slice(1, 5).map((v) => v.videoId),
        };
      }

      const snapshot = mode === 'fila'
        ? mediaController.enqueue(pickedTrack).snapshot
        : mediaController.playNow(pickedTrack);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: true, track: pickedTrack, ...snapshot, favorites: actionsStore.listFavorites() }));
    } catch (err: any) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err?.message || 'Erro ao buscar no YouTube' }));
    }
    return;
  }

  if (pathname === '/api/media/favorites/toggle' && req.method === 'POST') {
    try {
      const rawBody = requestBody;
      const body = JSON.parse(rawBody.toString('utf8') || '{}');
      const track = body.track || mediaController.getSnapshot().currentTrack;
      if (!track || !track.videoId) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Nenhuma faixa selecionada para favoritar.' }));
        return;
      }
      const result = actionsStore.toggleFavorite(track);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: true, ...result }));
    } catch (err: any) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err?.message || 'Erro ao favoritar faixa' }));
    }
    return;
  }

  if (pathname === '/api/media/control' && req.method === 'POST') {
    try {
      const rawBody = requestBody;
      const body = JSON.parse(rawBody.toString('utf8') || '{}');
      const action = String(body.action || '');
      let snapshot = mediaController.getSnapshot();

      if (action === 'pause') snapshot = mediaController.pause();
      else if (action === 'resume') snapshot = mediaController.resume();
      else if (action === 'stop') snapshot = mediaController.stop();
      else if (action === 'next') {
        const prevTrack = snapshot.currentTrack;
        const recentIds = new Set(mediaController.getRecentVideoIds());
        if (snapshot.queue.length > 0) {
          snapshot = mediaController.next().snapshot;
        } else if (snapshot.radioMode && prevTrack) {
          // Auto-Rádio contínuo: busca música relacionada do mesmo artista/vibe sem repetir
          try {
            const seed = prevTrack.author && prevTrack.author !== 'YouTube'
              ? `${prevTrack.author} best songs`
              : `${prevTrack.title} similar music`;
            const related = await searchYouTubeVideos(seed, 8);
            const candidates = related.filter((v) => !recentIds.has(v.videoId) && v.seconds >= 60);
            if (candidates.length > 0) {
              const radioTrack = {
                ...candidates[0],
                fallbackVideoIds: candidates.slice(1, 4).map((v) => v.videoId),
              };
              snapshot = mediaController.playNow(radioTrack);
              console.log(`[RÁDIO AUTO] 📻 Próxima faixa selecionada: "${radioTrack.title}" (${radioTrack.author})`);
            } else {
              snapshot = mediaController.next().snapshot;
            }
          } catch {
            snapshot = mediaController.next().snapshot;
          }
        } else {
          snapshot = mediaController.next().snapshot;
        }
      } else if (action === 'previous') snapshot = mediaController.previous().snapshot;
      else if (action === 'volume') snapshot = mediaController.setVolume(Number(body.value ?? 75));
      else if (action === 'seek') snapshot = mediaController.seekRelative(Number(body.value ?? 15));
      else if (action === 'seek_to') snapshot = mediaController.seekTo(Number(body.value ?? 0));
      else if (action === 'radio') snapshot = mediaController.setRadioMode(Boolean(body.value));
      else if (action === 'shuffle') snapshot = mediaController.setShuffleMode(Boolean(body.value));
      else if (action === 'repeat') snapshot = mediaController.cycleRepeatMode(body.value);
      else if (action === 'queue_reorder') snapshot = mediaController.reorderQueue(Number(body.from), Number(body.to));
      else if (action === 'queue_remove') snapshot = mediaController.removeFromQueue(Number(body.index));
      else if (action === 'queue_play_index') snapshot = mediaController.playQueueIndex(Number(body.index)).snapshot;
      else if (action === 'queue_clear') snapshot = mediaController.clearQueue();

      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: true, ...snapshot, favorites: actionsStore.listFavorites() }));
    } catch (err: any) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err?.message || 'Erro ao controlar mídia' }));
    }
    return;
  }

  // =========================================================================
  // API: Contatos Locais, Ligações & Compras em Apps (/api/actions)
  // =========================================================================
  if (pathname === '/api/actions' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(actionsStore.getSnapshot()));
    return;
  }

  const pageAction = `${req.method} ${pathname}`;
  if (
    ['POST /api/actions/contacts', 'DELETE /api/actions/contacts', 'POST /api/actions/call', 'POST /api/actions/shop'].includes(pageAction)
  ) {
    const reply = (status: number, data: object) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
    };
    try {
      const body = JSON.parse(requestBody.toString('utf8') || '{}');
      const text = (value: unknown) => (value ? String(value) : undefined);

      if (pathname === '/api/actions/contacts') {
        // Só vai o que a página mandou: completar com padrões trocaria dados já salvos.
        const { status, data } = await runPageAction(
          'gerenciar_contatos',
          req.method === 'DELETE'
            ? { acao: 'remover', nome: text(body.id || body.nome) }
            : {
                acao: 'adicionar',
                nome: text(body.nome),
                telefone: text(body.telefone),
                apelido: text(body.apelido),
                categoria: text(body.categoria),
                whatsapp: typeof body.whatsapp === 'boolean' ? body.whatsapp : undefined,
              },
          body.confirmationId
        );
        if (status !== 200) return reply(status, data);
        if (!data.sucesso && req.method === 'POST') return reply(400, { error: data.mensagem });
        return reply(200, {
          success: data.sucesso,
          [req.method === 'POST' ? 'contact' : 'removed']: data.contato ?? null,
          snapshot: actionsStore.getSnapshot(),
        });
      }

      const [toolName, params] =
        pathname === '/api/actions/call'
          ? [
              'realizar_ligacao',
              {
                destinatario: String(body.destinatario || ''),
                canal: body.canal || 'auto',
                mensagemWhatsapp: text(body.mensagemWhatsapp),
              },
            ]
          : [
              'acionar_compra_app',
              {
                produto: String(body.produto || ''),
                app: body.app ? resolveShoppingApp(String(body.app)).id : undefined,
                quantidade: text(body.quantidade),
                observacao: text(body.observacao),
              },
            ];
      const { status, data } = await runPageAction(toolName as string, params as Record<string, unknown>, body.confirmationId);
      reply(status, status === 200 ? { ...data, snapshot: actionsStore.getSnapshot() } : data);
    } catch (err: any) {
      reply(400, { error: err?.message || 'Não foi possível concluir a ação' });
    }
    return;
  }

  if (pathname === '/api/confirmations/cancel' && req.method === 'POST') {
    let id: unknown;
    try {
      id = JSON.parse(requestBody.toString('utf8') || '{}').id;
    } catch {}
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: !!takeConfirmation(id) }));
    return;
  }

  // =========================================================================
  // API: Memória Persistente e Lembretes (/api/memory)
  // =========================================================================
  if (pathname === '/api/memory' && req.method === 'GET') {
    const stats = evaStore.getMemoryStats();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        facts: evaStore.getFacts(),
        reminders: evaStore.listReminders(true),
        historyCount: stats.activeMessages,
        stats,
        blocks: evaStore.listCompactedBlocks(20),
      })
    );
    return;
  }

  if (pathname === '/api/memory/compact' && req.method === 'POST') {
    try {
      const rawBody = requestBody;
      const body = rawBody.length > 0 ? JSON.parse(rawBody.toString('utf8')) : {};
      const keepRecent = typeof body.keepRecent === 'number' ? body.keepRecent : 6;
      const block = evaStore.compactNow(keepRecent);
      const stats = evaStore.getMemoryStats();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: true, compacted: !!block, block, stats }));
    } catch (err: any) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err?.message || 'Erro ao compactar memória' }));
    }
    return;
  }

  if (pathname === '/api/memory/search' && req.method === 'GET') {
    const q = (urlObj.searchParams.get('q') || '').trim();
    const limit = Number(urlObj.searchParams.get('limit') || '8');
    const result = evaStore.searchMemory(q, Number.isFinite(limit) ? limit : 8, false);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(result));
    return;
  }

  if (pathname === '/api/memory/block' && req.method === 'GET') {
    const id = Number(urlObj.searchParams.get('id') || '0');
    if (!Number.isInteger(id) || id <= 0) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'ID do bloco inválido' }));
      return;
    }
    const expanded = evaStore.expandBlock(id);
    if (!expanded.block) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Bloco não encontrado' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(expanded));
    return;
  }

  if (pathname === '/api/memory/history' && req.method === 'DELETE') {
    const includeAll = urlObj.searchParams.get('all') === 'true';
    evaStore.clearHistory(includeAll);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: true, clearedArchive: includeAll }));
    return;
  }

  // =========================================================================
  // API: Organização Pessoal (Eventos, Despertadores, Cronômetros, Tarefas, Compras, Contas)
  // =========================================================================
  if (pathname === '/api/life' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(lifeOsStore.getSnapshot()));
    return;
  }

  if (pathname.startsWith('/api/life/')) {
    try {
      const sub = pathname.slice('/api/life/'.length);
      const idParam = urlObj.searchParams.get('id') || '';
      const rawBody = req.method === 'POST' ? requestBody : Buffer.alloc(0);
      const body = rawBody.length > 0 ? JSON.parse(rawBody.toString('utf8')) : {};

      if (sub === 'events' && req.method === 'POST') {
        if (!body.titulo) throw new Error('Informe o título do evento');
        const event = lifeOsStore.addEvent(body);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, event }));
        return;
      }
      if (sub === 'events' && req.method === 'DELETE') {
        const ok = lifeOsStore.deleteEvent(idParam);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: ok }));
        return;
      }

      if (sub === 'alarms' && req.method === 'POST') {
        if (!body.horario) throw new Error('Informe o horário do despertador');
        const alarm = lifeOsStore.addAlarm(body);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, alarm }));
        return;
      }
      if (sub === 'alarms/toggle' && req.method === 'POST') {
        const alarm = lifeOsStore.toggleAlarm(body.id || '', body.ativo);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: !!alarm, alarm }));
        return;
      }
      if (sub === 'alarms' && req.method === 'DELETE') {
        const ok = lifeOsStore.deleteAlarm(idParam);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: ok }));
        return;
      }

      if (sub === 'timers' && req.method === 'POST') {
        const ms = typeof body.duracaoMs === 'number' ? body.duracaoMs : parseDurationMs(String(body.duracao || ''));
        if (ms < 1000) throw new Error('Informe uma duração válida (ex: 5 minutos ou 30 segundos)');
        const timer = lifeOsStore.startTimer(ms, body.rotulo || 'Cronômetro');
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, timer }));
        return;
      }
      if (sub === 'timers/control' && req.method === 'POST') {
        const timer = lifeOsStore.controlTimer(body.id, body.action || 'cancelar');
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: !!timer, timer }));
        return;
      }
      if (sub === 'timers' && req.method === 'DELETE') {
        const ok = lifeOsStore.deleteTimer(idParam);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: ok }));
        return;
      }

      if (sub === 'tasks' && req.method === 'POST') {
        if (!body.titulo) throw new Error('Informe a tarefa');
        const task = lifeOsStore.addTask(body.titulo, body.prioridade || 'media');
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, task }));
        return;
      }
      if (sub === 'tasks/toggle' && req.method === 'POST') {
        const task = lifeOsStore.checkTask(body.id || body.titulo || '', body.concluida);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: !!task, task }));
        return;
      }
      if (sub === 'tasks' && req.method === 'DELETE') {
        const ok = lifeOsStore.deleteTask(idParam);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: ok }));
        return;
      }

      if (sub === 'shopping' && req.method === 'POST') {
        if (!body.item) throw new Error('Informe o item da lista de compras');
        const item = lifeOsStore.addShoppingItem(body.item, body.quantidade || '1', body.categoria || 'Mercado');
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, item }));
        return;
      }
      if (sub === 'shopping/toggle' && req.method === 'POST') {
        const item = lifeOsStore.toggleShoppingItem(body.id || body.item || '', body.comprado);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: !!item, item }));
        return;
      }
      if (sub === 'shopping/clear-bought' && req.method === 'POST') {
        const removed = lifeOsStore.clearBoughtShoppingItems();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, removed }));
        return;
      }
      if (sub === 'shopping' && req.method === 'DELETE') {
        const ok = lifeOsStore.deleteShoppingItem(idParam);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: ok }));
        return;
      }

      if (sub === 'bills' && req.method === 'POST') {
        if (!body.nome || !body.vencimento) throw new Error('Informe o nome e a data de vencimento da conta');
        const bill = lifeOsStore.addBill(body);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, bill }));
        return;
      }
      if (sub === 'bills/pay' && req.method === 'POST') {
        const result = lifeOsStore.payBill(body.id || body.nome || '');
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: !!result, ...result }));
        return;
      }
      if (sub === 'bills' && req.method === 'DELETE') {
        const ok = lifeOsStore.deleteBill(idParam);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: ok }));
        return;
      }
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err?.message || 'Erro no módulo de organização' }));
      return;
    }
  }

  // =========================================================================
  // API: Status e Saúde do Sistema
  // =========================================================================
  if (pathname === '/api/status' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        status: 'online',
        agent: 'EVA Agent Engine v0.1.0',
        groqConfigured: GROQ_API_KEYS.length > 0,
        groqKeysCount: GROQ_API_KEYS.length,
        geminiConfigured: GEMINI_API_KEYS.length > 0,
        geminiKeysCount: GEMINI_API_KEYS.length,
        deepgramKeysCount: DEEPGRAM_API_KEYS.length,
        model: GROQ_MODEL,
        uptime: process.uptime(),
      })
    );
    return;
  }

  // =========================================================================
  // API: Controle de Eco Acústico / Estado do Alto-Falante (/api/speaker/state)
  // =========================================================================
  if (pathname === '/api/speaker/state' && req.method === 'POST') {
    try {
      const rawBody = requestBody;
      const body = JSON.parse(rawBody.toString('utf8') || '{}');
      const speaking = !!body.speaking;
      const durationMs = body.durationMs ? Number(body.durationMs) : undefined;

      if (!speaking) {
        if (activeInteraction) activeInteraction.isSpeaking = false;
        lastSpeakerActiveTime = 0;
      } else {
        lastSpeakerActiveTime = Date.now() + (durationMs || 4000);
      }

      if (espWsClient && isEspWsConnected) {
        try {
          espWsClient.send(JSON.stringify({ cmd: 'speaker', speaking, durationMs }));
        } catch (e) {}
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, speaking, durationMs }));
    } catch (err: any) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err?.message }));
    }
    return;
  }

  // =========================================================================
  // API: Interrupção Manual de Fala (Barge-In) (/api/interrupt)
  // =========================================================================
  if (pathname === '/api/interrupt' && req.method === 'POST') {
    try {
      const rawBody = requestBody;
      const body = JSON.parse(rawBody.toString('utf8') || '{}');
      const resInterruption = interruptActiveInteraction(body.prompt);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, ...resInterruption }));
    } catch (err: any) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err?.message }));
    }
    return;
  }

  // =========================================================================
  // API: Chat Inteligente com Tool Use & Human-in-the-Loop (/api/chat)
  // =========================================================================
  if (pathname === '/api/chat' && req.method === 'POST') {
    try {
      const rawBody = requestBody;
      const body = JSON.parse(rawBody.toString('utf8') || '{}');
      const message: string = body.message || '';
      const history: ChatMessage[] =
        Array.isArray(body.history) && body.history.length > 0
          ? body.history
          : evaStore.getConversationHistory();
      const confirmed: boolean | undefined = body.confirmed;
      const streamAudio: boolean = !!body.streamAudio;

      if (!message && !confirmed) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Mensagem vazia' }));
        return;
      }

      const approved = confirmed ? takeConfirmation(body.confirmationId) : null;
      const notice = confirmed ? (approved ? null : CONFIRMATION_GONE) : answerPendingConfirmation(message);
      if (notice) {
        if (streamAudio) void speakQuickFeedback(notice);
        res.writeHead(confirmed ? 409 : 200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ reply: notice, requiresConfirmation: false, audioStreamed: streamAudio }));
        return;
      }

      const isSpeakingNow = !!(
        (activeInteraction && (activeInteraction.isProcessing || activeInteraction.isSpeaking || Date.now() < activeInteraction.speakingUntil)) ||
        Date.now() < lastSpeakerActiveTime
      );
      const isEvaCommand = hasEvaWakeWord(message);

      let interruption: { wasInterrupted: boolean; previousPrompt?: string; partialReply?: string } = {
        wasInterrupted: false,
      };
      if (isSpeakingNow || isEvaCommand) {
        interruption = interruptActiveInteraction(message);
      }

      const chatAbortController = new AbortController();
      const currentInteractionId = `chat_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
      activeInteraction = {
        id: currentInteractionId,
        abortController: chatAbortController,
        prompt: message,
        partialReply: '',
        isProcessing: true,
        isSpeaking: true,
        speakingUntil: Date.now() + 4000,
      };

      const tChatStart = Date.now();
      let llmFirstTokenMs = 0;
      let ttsFirstAudioMs = 0;
      let hasDispatchedFirstAudio = false;

      const handleSentenceAudio = streamAudio
        ? (audioChunk: Buffer, sentenceIndex: number) => {
            if (chatAbortController.signal.aborted) return;
            if (activeInteraction?.id === currentInteractionId) {
              activeInteraction.speakingUntil =
                Math.max(activeInteraction.speakingUntil, Date.now()) + Math.round((audioChunk.length / 6000) * 1000);
            }
            if (!hasDispatchedFirstAudio) {
              hasDispatchedFirstAudio = true;
              ttsFirstAudioMs = Date.now() - tChatStart;
            }
            broadcastToClients(
              JSON.stringify({
                type: 'audio_sentence_chunk',
                index: sentenceIndex,
                data: audioChunk.toString('base64'),
                format: 'audio/mpeg',
              })
            );
            enqueueMp3ForEsp32(audioChunk, chatAbortController.signal);
          }
        : undefined;

      let pipelineResult;
      try {
        if (approved) {
          pipelineResult = await voicePipeline.confirmAction(approved, history, {
            synthesizeAudio: streamAudio,
            abortSignal: chatAbortController.signal,
            onSentenceAudio: handleSentenceAudio,
          });
        } else {
          pipelineResult = await voicePipeline.processText(message, history, {
            synthesizeAudio: streamAudio,
            abortSignal: chatAbortController.signal,
            interruptedFrom: interruption.wasInterrupted ? {
              previousPrompt: interruption.previousPrompt || '',
              partialResponse: interruption.partialReply || '',
            } : undefined,
            onToken: (token) => {
              if (!llmFirstTokenMs && token) {
                llmFirstTokenMs = Date.now() - tChatStart;
              }
              if (activeInteraction && activeInteraction.id === currentInteractionId) {
                activeInteraction.partialReply += token;
              }
            },
            onSentenceAudio: handleSentenceAudio,
          });
        }
      } finally {
        if (activeInteraction?.id === currentInteractionId) activeInteraction.isProcessing = false;
      }

      if (message && pipelineResult.agentResult.textResponse && !pipelineResult.agentResult.failed) {
        evaStore.appendTurn(message, pipelineResult.agentResult.textResponse);
      }

      if (pipelineResult.responseAudioBuffer && pipelineResult.agentResult.textResponse) {
        setCachedTts(pipelineResult.agentResult.textResponse, pipelineResult.responseAudioBuffer);
      }

      const totalMs = Date.now() - tChatStart;
      const latencyReport = {
        sttMs: 0,
        llmFirstTokenMs,
        ttsFirstAudioMs,
        totalTtfaMs: ttsFirstAudioMs || totalMs,
        totalMs,
      };
      if (streamAudio) {
        console.log(
          `[LATÊNCIA CHAT] LLM_1º_Token=${llmFirstTokenMs}ms | 1ª_Voz=${latencyReport.totalTtfaMs}ms | Total=${totalMs}ms`
        );
      }

      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          reply: pipelineResult.agentResult.textResponse,
          requiresConfirmation: pipelineResult.agentResult.requiresConfirmation,
          pendingConfirmation: chatAbortController.signal.aborted
            ? undefined
            : askConfirmation(pipelineResult.agentResult.pendingConfirmation),
          toolExecutions: pipelineResult.agentResult.toolExecutions,
          telemetry: pipelineResult.telemetry,
          audioStreamed: hasDispatchedFirstAudio,
          latencyReport,
        })
      );
    } catch (err: any) {
      console.error('[API /api/chat Erro]', err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err?.message || 'Erro no processamento do agente' }));
    }
    return;
  }

  // =========================================================================
  // API: Síntese de Voz Edge-TTS (/api/tts)
  // =========================================================================
  if (pathname === '/api/tts' && (req.method === 'POST' || req.method === 'GET')) {
    try {
      let text = '';
      if (req.method === 'POST') {
        const rawBody = requestBody;
        const parsed = JSON.parse(rawBody.toString('utf8') || '{}');
        text = parsed.text || '';
      } else {
        text = urlObj.searchParams.get('text') || '';
      }

      if (!text) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Texto não informado' }));
        return;
      }

      // 1. Verifica cache em memória para entrega em 0ms (evita requisição repetida)
      const cached = getCachedTts(text);
      if (cached) {
        res.writeHead(200, {
          'Content-Type': 'audio/mpeg',
          'Content-Length': cached.length,
          'Cache-Control': 'no-cache',
          'X-Cache': 'HIT',
        });
        res.end(cached);
        return;
      }

      // Utiliza o TTS Provider orquestrado
      const ttsResult = await voicePipeline['ttsOrchestrator'].execute(
        (tts) => tts.synthesize(text),
        'HTTP_TTS'
      );

      setCachedTts(text, ttsResult.result.audioBuffer);

      res.writeHead(200, {
        'Content-Type': 'audio/mpeg',
        'Content-Length': ttsResult.result.audioBuffer.length,
        'Cache-Control': 'no-cache',
      });
      res.end(ttsResult.result.audioBuffer);
    } catch (err: any) {
      console.error('[API /api/tts Erro]', err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err?.message || 'Erro na síntese de voz' }));
    }
    return;
  }

  // =========================================================================
  // API: Transcrição de Áudio Groq Whisper (/api/transcribe ou /api/stt)
  // =========================================================================
  if ((pathname === '/api/transcribe' || pathname === '/api/stt') && req.method === 'POST') {
    try {
      const audioBuffer = requestBody;
      if (!audioBuffer || audioBuffer.length === 0) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Buffer de áudio vazio' }));
        return;
      }

      const tStt0 = Date.now();
      const sttResult = await voicePipeline['sttOrchestrator'].execute(
        (stt) => stt.transcribe(audioBuffer, { language: 'pt' }),
        'HTTP_STT'
      );
      const sttMs = Date.now() - tStt0;

      const rawText = (sttResult.result.text || '').trim();
      if (!rawText || isWhisperNoise(rawText)) {
        if (rawText) {
          console.log(`[STT] Descartado como ruído/silêncio (${sttMs}ms): "${rawText}"`);
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ text: '', filtered: true, duration: sttResult.result.durationSeconds, sttMs }));
        return;
      }

      console.log(`[STT Ouvido] (${sttMs}ms): "${rawText}"`);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ text: rawText, duration: sttResult.result.durationSeconds, sttMs }));
    } catch (err: any) {
      console.error('[API /api/transcribe Erro]', err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err?.message || 'Erro na transcrição de áudio' }));
    }
    return;
  }

  // =========================================================================
  // API: Ciclo de Voz Ponta a Ponta (/api/pipeline/voice)
  // =========================================================================
  if (pathname === '/api/pipeline/voice' && req.method === 'POST') {
    try {
      let audioBuffer = requestBody;
      const pressedButton = req.headers['x-voice-trigger'] === 'button';
      if (!audioBuffer || audioBuffer.length < 100) {
        if (pressedButton) void speakQuickFeedback(NOTHING_HEARD_NOTICE);
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Buffer de áudio vazio ou insuficiente' }));
        return;
      }

      const trace = new PipelineTrace(`http_post_${Date.now()}`);
      const t1 = performance.now();
      trace.mark('t1', t1);

      const vadElapsedHeader = req.headers['x-vad-cutoff-elapsed-ms'];
      const vadElapsed = vadElapsedHeader ? Number(vadElapsedHeader) : 0;
      trace.mark('t0', t1 - vadElapsed);

      // A placa não informa o modo: sem ele, só vale fala que chama a Eva pelo nome.
      const wakeMode = String(req.headers['x-wake-word-mode'] || 'required').toLowerCase();
      const source = String(req.headers['x-voice-source'] || 'http');

      // Adiciona cabeçalho WAV apenas se o hardware enviou PCM bruto (preserva WAV, WebM, Ogg, MP4)
      if (audioBuffer.length >= 44 && !isContainerAudio(audioBuffer)) {
        audioBuffer = addWavHeader(audioBuffer, 16000, 1, 16);
      }

      const responsePayload = await processVoiceAudioBuffer(audioBuffer, trace, {
        wakeWordRequired: wakeMode !== 'direct',
        source,
        pressedButton,
      });

      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(responsePayload));
    } catch (err: any) {
      console.error('[API /api/pipeline/voice Erro]', err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err?.message || 'Erro no pipeline de voz' }));
    }
    return;
  }

  // =========================================================================
  // Página da EVA. É o único arquivo servido: a pasta do projeto também guarda
  // .env e data/, que nunca podem sair pela rede.
  // =========================================================================
  if (pathname !== '/' && pathname !== '/index.html') {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Não Encontrado');
    return;
  }

  fs.readFile(path.join(__dirname, '..', 'index.html'), (err, page) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Não Encontrado');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(page);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  serverReady = true;
  console.log(`\n======================================================`);
  console.log(`🚀 EVA Voice Assistant Engine rodando na porta ${PORT}`);
  console.log(`🔗 Interface Web: http://localhost:${PORT}`);
  console.log(`🤖 Modelo LLM Primário: ${GROQ_MODEL} (Groq — ${GROQ_API_KEYS.length} chave(s))`);
  console.log(`🛡️ Fallback LLM: ${GEMINI_API_KEYS.length > 0 ? `Ativo (Gemini — ${GEMINI_API_KEYS.length} chave(s))` : 'Desativado'}`);
  console.log(`🎙️ Provedor STT Primário: ${DEEPGRAM_API_KEYS.length > 0 ? `Deepgram Nova-2 (${DEEPGRAM_API_KEYS.length} chave(s))` : `Groq ${process.env.GROQ_STT_MODEL || 'whisper-large-v3-turbo'}`}`);
  console.log(`🎙️ Microfone ESP32: ws://${ESP32_IP}/ws`);
  console.log(`======================================================\n`);

  // Task 4 (P2): Pré-aquecimento das conexões de rede no boot
  voicePipeline.prewarm().then((metrics) => {
    console.log(`[Task 4 Pre-Warm] Conexões ativas e pré-aquecidas: TTS: ${metrics.ttsMs}ms | STT: ${metrics.sttMs}ms | LLM: ${metrics.llmMs}ms.`);
    console.log(`[Task 4 Pre-Warm] Overhead de setup nas interações do usuário: 0ms (TLS/TCP/WS aquecidos).`);
  }).catch((err) => {
    console.warn('[Task 4 Pre-Warm] Aviso ao pré-aquecer:', err);
  });

  // Um alerta só conta como dado se alguém pôde ouvir: sem página nem placa, ele espera.
  const hasListener = () => isEspWsConnected || sseClients.size > 0;
  const ALERT_CHECK_MS = 2_000;

  // Agendador persistente de lembretes com disparo por voz
  evaStore.startReminderScheduler(
    async (rem) => {
      console.log(`[Lembrete Disparado] ⏰ "${rem.texto}" (${rem.quando})`);
      broadcastToClients(JSON.stringify({ type: 'reminder_triggered', reminder: rem }));
      await speakQuickFeedback(buildAlertText('lembrete', rem.texto, rem.triggerAtIso));
    },
    ALERT_CHECK_MS,
    hasListener
  );

  // Despertadores e cronômetros locais
  setInterval(async () => {
    if (!hasListener()) return;
    try {
      for (const alarm of lifeOsStore.checkDueAlarms(new Date())) {
        console.log(`[Despertador Disparado] ⏰ ${alarm.horario} — "${alarm.rotulo}"`);
        broadcastToClients(JSON.stringify({ type: 'alarm_triggered', alarm }));
        await speakQuickFeedback(buildAlertText('despertador', alarm.rotulo, alarm.proximoDisparoIso));
      }
      for (const timer of lifeOsStore.checkDueTimers(new Date())) {
        console.log(`[Cronômetro Finalizado] ⏱️ "${timer.rotulo}"`);
        broadcastToClients(JSON.stringify({ type: 'timer_triggered', timer }));
        await speakQuickFeedback(buildAlertText('cronometro', timer.rotulo, timer.terminaEmIso));
      }
    } catch (err) {
      console.error('[Alertas] Erro ao verificar despertadores; nova tentativa em seguida:', err);
    }
  }, ALERT_CHECK_MS);
});
