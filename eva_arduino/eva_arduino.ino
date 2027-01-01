/*
 * ============================================================================
 * EVA — Firmware ESP32 (Streaming de Áudio, VAD, Whisper & MAX98357A)
 * ============================================================================
 * Pinos do Microfone I2S (RX - I2S_NUM_0):
 *   - SD  (Serial Data):  GPIO 32
 *   - WS  (Word Select):  GPIO 25
 *   - SCK (Serial Clock): GPIO 14
 *   - L/R:                GND (Canal Esquerdo / Left)
 *   - VDD:                3.3V
 *   - GND:                GND
 *
 * Pinos do Amplificador MAX98357A (TX - I2S_NUM_1):
 *   - DIN  (Data In):     GPIO 33
 *   - BCLK (Bit Clock):   GPIO 26
 *   - LRC  (LR Clock):    GPIO 27
 *   - VIN:                5V (ou 3.3V)
 *   - GND:                GND
 * ============================================================================
 */

#include <WiFi.h>
#include <HTTPClient.h>
#include <WebSocketsServer.h>
#include <ESP_I2S.h>
#include "driver/i2s_std.h"
#include <math.h>

// Configurações de Rede
// Credenciais de Wi-Fi: ficam em secrets.h, que o git ignora.
#if __has_include("secrets.h")
#include "secrets.h"
#else
#error "Falta o arquivo secrets.h: copie secrets.example.h para secrets.h na pasta deste sketch e preencha WIFI_SSID e WIFI_PASS."
#endif
// IP do PC descoberto automaticamente: quando o app conecta no WebSocket da placa,
// a placa passa a enviar a voz para o IP de quem conectou (sem IP fixo no código).
String SERVER_VOICE_URL = "http://192.168.2.102:8080/api/pipeline/voice";

#if CONFIG_IDF_TARGET_ESP32S3
  // Pinos Microfone INMP441 (I2S RX - ESP32-S3 N16R8)
  #define I2S_SCK_PIN       4
  #define I2S_WS_PIN        5
  #define I2S_SD_PIN        6

  // Pinos Amplificador MAX98357A (I2S TX - ESP32-S3 N16R8)
  #define I2S_SPK_BCLK_PIN  15
  #define I2S_SPK_LRC_PIN   16
  #define I2S_SPK_DIN_PIN   17

  #define LED_PIN           48
#else
  // Pinos Microfone INMP441 (I2S RX - ESP32 Clássico)
  #define I2S_SD_PIN        32
  #define I2S_WS_PIN        25
  #define I2S_SCK_PIN       14

  // Pinos Amplificador MAX98357A (I2S TX - ESP32 Clássico)
  #define I2S_SPK_DIN_PIN   33
  #define I2S_SPK_BCLK_PIN  26
  #define I2S_SPK_LRC_PIN   27

  #define LED_PIN           2
#endif

#define I2S_SAMPLE_RATE     16000
#define I2S_SPK_SAMPLE_RATE 24000 // Taxa nativa do Edge-TTS (sem resampling)
#define SPK_DEFAULT_GAIN    0.45f // Limpo e nítido na faixa segura (~50% sem ceifar em 3.3V, ajustável via WS)
#define SPK_RING_BYTES      16384 // ~341ms @ 24kHz mono 16-bit
#define SPK_PREBUFFER_BYTES 4096  // ~85ms jitter buffer antes de ligar o amplificador
#define SPK_FRAME_SAMPLES   256   // 256 samples = 10.6ms por escrita DMA
#define SPK_DRAIN_IDLE_MS   80    // Drena resto da frase se parar de chegar pacote
#define SPK_IDLE_OFF_MS     350   // Desliga clock I2S após 350ms ocioso (MAX98357A em mudo real)
#define BUFFER_PAIRS        256   // 256 pares (512 samples) = 16ms por leitura

// Gravação de voz:
// - Via WebSocket (streaming em tempo real): até 60 segundos contínuos (ZERO RAM extra no ESP32!)
// - Via HTTP fallback (offline de WS): 5.0s no S3 (PSRAM), 2.0s no ESP32 clássico
#if CONFIG_IDF_TARGET_ESP32S3
  #define MAX_RECORD_SECONDS  5.0f
#else
  #define MAX_RECORD_SECONDS  2.0f
#endif
#define MAX_STREAM_SECONDS  60.0f
#define MAX_RECORD_SAMPLES  (int)(16000 * MAX_RECORD_SECONDS)
#define MAX_STREAM_SAMPLES  (uint32_t)(16000 * MAX_STREAM_SECONDS)
#define WAV_HEADER_SIZE     44
#define MAX_RECORD_BYTES    (WAV_HEADER_SIZE + MAX_RECORD_SAMPLES * 2)

WebSocketsServer webSocket = WebSocketsServer(80);
I2SClass i2sMic(I2S_NUM_0);
static i2s_chan_handle_t spkTxChan = NULL;
static uint8_t spkRing[SPK_RING_BYTES];
static volatile uint32_t spkHead = 0;
static volatile uint32_t spkTail = 0;
static volatile bool spkFlushRequest = false;
static volatile unsigned long spkLastPushMs = 0;
static volatile uint32_t spkOverflowBytes = 0;
static volatile uint32_t spkUnderruns = 0;
static volatile bool spkClkOn = false;
static volatile float spkGain = SPK_DEFAULT_GAIN;
static bool spkReady = false;
int32_t audioBuffer[BUFFER_PAIRS * 2]; // Captura Stereo (Left mic)
uint8_t* wavBuffer = nullptr;
uint32_t recordedSamples = 0;

enum MicState {
  STATE_IDLE,
  STATE_RECORDING,
  STATE_SENDING
};
MicState micState = STATE_IDLE;
int voiceDetectFrames = 0;
int silenceFrames = 0;
unsigned long lastPostTime = 0;

// VAD Orgânico com Piso de Ruído Adaptativo & Endpointing Relativo ao Pico (1 palavra até discurso de 60s)
float ambientRms = 260.0f;                  // Rastreado continuamente via EMA no estado IDLE
float peakSpeechRms = 0.0f;                 // Pico da fala atual (impede travamento em 60s quando o ruído sobe)
#define AMBIENT_RMS_MIN           90.0f
#define AMBIENT_RMS_MAX           1100.0f
#define VAD_TRIGGER_FRAMES        4         // 4 frames (~64ms) — capta palavras únicas com rapidez
#define VAD_SILENCE_SHORT_FRAMES  30        // ~480ms para frases curtas / 1 palavra (< 1.5s)
#define VAD_SILENCE_MED_FRAMES    44        // ~700ms para frases médias (1.5s - 5.0s)
#define VAD_SILENCE_LONG_FRAMES   60        // ~960ms para discursos longos (> 5.0s, permite respirar sem travar)
#define MIN_SPEECH_FRAMES         5         // ~80ms de voz real (aceita "Sim", "Não", "Eva", "Para")
#define MIN_RECORDED_SAMPLES      4800      // 300ms mínimos gravados (incluindo pré-roll)

// Pré-roll circular de 320ms (20 blocos de 256 amostras) — nunca corta a 1ª sílaba
#define PREROLL_FRAMES            20
#define PREROLL_SAMPLES           (PREROLL_FRAMES * BUFFER_PAIRS)
int16_t prerollBuffer[PREROLL_SAMPLES];
int prerollHead = 0;
int speechFramesCount = 0;

// Filtro DC-Blocker (High-Pass ~13Hz) em tempo real: elimina o offset DC nativo do INMP441
static float dcPrevX = 0.0f;
static float dcPrevY = 0.0f;
static volatile float micGain = 1.0f;  // ajustável ao vivo pelo painel (cmd "dsp", chave "mic")
inline int16_t processInmp441Sample(int32_t raw32) {
  float x = (float)(raw32 >> 13) * micGain; // 24-bit MSB -> escala ideal para 16-bit PCM
  float y = x - dcPrevX + 0.995f * dcPrevY;
  dcPrevX = x;
  dcPrevY = y;
  if (y > 32767.0f) y = 32767.0f;
  if (y < -32768.0f) y = -32768.0f;
  return (int16_t)y;
}

// Streaming de Áudio em Chunks (T1 - P0 Latency Optimization)
#define CHUNK_SAMPLES             2048  // 128ms a 16kHz
#define CHUNK_BYTES               (CHUNK_SAMPLES * sizeof(int16_t)) // 4096 bytes
int16_t streamChunkBuffer[CHUNK_SAMPLES];
size_t streamChunkIndex = 0;
uint32_t streamDroppedChunks = 0;
static int16_t linPreroll[PREROLL_SAMPLES];

unsigned long speakerMuteUntil = 0;

#if CONFIG_IDF_TARGET_ESP32S3
  #define LOG_PRINTLN(x) do { Serial.println(x); Serial0.println(x); } while(0)
  #define LOG_PRINTF(...) do { Serial.printf(__VA_ARGS__); Serial0.printf(__VA_ARGS__); } while(0)
#else
  #define LOG_PRINTLN(x) Serial.println(x)
  #define LOG_PRINTF(...) Serial.printf(__VA_ARGS__)
#endif

void fillWavHeader(uint8_t* header, uint32_t pcmDataBytes) {
  uint32_t totalDataLen = pcmDataBytes;
  uint32_t totalFileLen = totalDataLen + 36;
  uint32_t sampleRate = 16000;
  uint16_t channels = 1;
  uint16_t bitsPerSample = 16;
  uint32_t byteRate = sampleRate * channels * (bitsPerSample / 8);
  uint16_t blockAlign = channels * (bitsPerSample / 8);

  header[0] = 'R'; header[1] = 'I'; header[2] = 'F'; header[3] = 'F';
  header[4] = (uint8_t)(totalFileLen & 0xff);
  header[5] = (uint8_t)((totalFileLen >> 8) & 0xff);
  header[6] = (uint8_t)((totalFileLen >> 16) & 0xff);
  header[7] = (uint8_t)((totalFileLen >> 24) & 0xff);
  header[8] = 'W'; header[9] = 'A'; header[10] = 'V'; header[11] = 'E';
  header[12] = 'f'; header[13] = 'm'; header[14] = 't'; header[15] = ' ';
  header[16] = 16; header[17] = 0; header[18] = 0; header[19] = 0;
  header[20] = 1; header[21] = 0; // PCM
  header[22] = (uint8_t)channels; header[23] = 0;
  header[24] = (uint8_t)(sampleRate & 0xff);
  header[25] = (uint8_t)((sampleRate >> 8) & 0xff);
  header[26] = (uint8_t)((sampleRate >> 16) & 0xff);
  header[27] = (uint8_t)((sampleRate >> 24) & 0xff);
  header[28] = (uint8_t)(byteRate & 0xff);
  header[29] = (uint8_t)((byteRate >> 8) & 0xff);
  header[30] = (uint8_t)((byteRate >> 16) & 0xff);
  header[31] = (uint8_t)((byteRate >> 24) & 0xff);
  header[32] = (uint8_t)blockAlign; header[33] = 0;
  header[34] = (uint8_t)bitsPerSample; header[35] = 0;
  header[36] = 'd'; header[37] = 'a'; header[38] = 't'; header[39] = 'a';
  header[40] = (uint8_t)(totalDataLen & 0xff);
  header[41] = (uint8_t)((totalDataLen >> 8) & 0xff);
  header[42] = (uint8_t)((totalDataLen >> 16) & 0xff);
  header[43] = (uint8_t)((totalDataLen >> 24) & 0xff);
}

void sendVoiceToBackend(unsigned long t0_cutoff = 0) {
  if (WiFi.status() != WL_CONNECTED) {
    LOG_PRINTLN("[EVA] Wi-Fi desconectado. Cancelando envio de áudio.");
    return;
  }
  if (recordedSamples < MIN_RECORDED_SAMPLES) { // menos de 0.5s de gravação
    LOG_PRINTF("[EVA] Áudio muito curto (%u amostras). Descartado.\n", recordedSamples);
    return;
  }

  uint32_t pcmBytes = recordedSamples * 2;
  fillWavHeader(wavBuffer, pcmBytes);
  uint32_t totalWavBytes = WAV_HEADER_SIZE + pcmBytes;

  LOG_PRINTF("[EVA] 🚀 Enviando %u bytes (%.2fs de áudio WAV) para EVA via HTTP POST...\n", 
             totalWavBytes, (float)recordedSamples / 16000.0f);

  HTTPClient http;
  http.begin(SERVER_VOICE_URL);
  http.addHeader("Content-Type", "audio/wav");
  if (t0_cutoff > 0) {
    http.addHeader("X-VAD-Cutoff-Elapsed-Ms", String(millis() - t0_cutoff));
  }
  http.setTimeout(15000); // 15s para dar tempo ao Whisper STT + LLM + TTS

  int httpCode = http.POST(wavBuffer, totalWavBytes);
  if (httpCode == HTTP_CODE_OK || httpCode == 200) {
    String response = http.getString();
    LOG_PRINTF("[EVA] 🤖 Resposta recebida da EVA (HTTP %d):\n%s\n", httpCode, response.c_str());
    int durIdx = response.indexOf("\"durationMs\":");
    if (durIdx >= 0) {
      unsigned long dur = response.substring(durIdx + 13).toInt();
      if (dur >= 2000 && dur <= 60000) {
        speakerMuteUntil = millis() + dur;
        LOG_PRINTF("[AEC] 🔇 Mudo ativado pela resposta da EVA: %lu ms.\n", dur);
      }
    }
  } else {
    LOG_PRINTF("[EVA] ⚠️ Erro HTTP ao enviar voz: %d (%s)\n", httpCode, http.errorToString(httpCode).c_str());
  }
  http.end();
}

static inline uint32_t spkUsed() { return (spkHead - spkTail + SPK_RING_BYTES) % SPK_RING_BYTES; }
static inline uint32_t spkFree() { return SPK_RING_BYTES - 1 - spkUsed(); }

void spkPush(const uint8_t* data, size_t len) {
  len &= ~((size_t)1); // Alinha em samples de 16-bit
  size_t freeB = spkFree() & ~((uint32_t)1);
  if (len > freeB) {
    spkOverflowBytes += (len - freeB);
    len = freeB;
  }
  spkLastPushMs = millis();
  uint32_t h = spkHead;
  for (size_t i = 0; i < len; i++) {
    spkRing[h] = data[i];
    h = (h + 1) % SPK_RING_BYTES;
  }
  spkHead = h;
}

// ---- Barge-in local (estilo Alexa): voz do usuário por cima da fala da EVA ----
static volatile float spkOutEnv = 0.0f;           // envelope do áudio enviado ao alto-falante
static volatile unsigned long spkOutLastMs = 0;   // última vez que houve áudio real tocando
static float echoCoupling = 0.0f;                 // quanto do alto-falante "vaza" no microfone (aprendido)
static bool echoLearned = false;
static uint8_t bargeFrames = 0;
static unsigned long spkRejectUntil = 0;          // ignora áudio em trânsito logo após o corte
static bool bargeForceTrigger = false;
#define BARGE_FRAMES        14     // ~225ms de voz acima do eco esperado
#define BARGE_ECHO_FACTOR   4.5f   // margem sobre o eco estimado (maior = menos sensível)
#define BARGE_GRACE_MS      900    // ignora barge-in logo que a EVA começa a falar (eco ainda não estabilizou)
#define BARGE_MIN_ABS_RMS   1400.0f // piso absoluto: só voz bem mais forte que o eco interrompe
static unsigned long spkSessionStartMs = 0;      // início da fala atual da EVA
static float echoPeakEnv = 0.0f;                  // envelope com retenção de pico (compensa atraso do eco)

void clearSpeakerBuffer() {
  spkFlushRequest = true;
}

void spkPlayToneSync(float freqHz, int durationMs, float gain) {
  if (!spkTxChan) return;
  static int16_t toneBuf[SPK_FRAME_SAMPLES * 2];
  int totalSamples = (I2S_SPK_SAMPLE_RATE * durationMs) / 1000;
  int fadeSamples = (I2S_SPK_SAMPLE_RATE * 6) / 1000; // 6ms fade-in/out sem estalo
  float phase = 0.0f;
  const float step = 2.0f * PI * freqHz / (float)I2S_SPK_SAMPLE_RATE;
  int written = 0;
  while (written < totalSamples) {
    int n = totalSamples - written;
    if (n > SPK_FRAME_SAMPLES) n = SPK_FRAME_SAMPLES;
    for (int i = 0; i < n; i++) {
      int idx = written + i;
      float env = 1.0f;
      if (idx < fadeSamples) env = (float)idx / (float)fadeSamples;
      else if (idx > totalSamples - fadeSamples) env = (float)(totalSamples - idx) / (float)fadeSamples;
      int16_t v = (int16_t)(sinf(phase) * 32767.0f * gain * env);
      toneBuf[i * 2] = v;
      toneBuf[i * 2 + 1] = v;
      phase += step;
      if (phase >= 2.0f * PI) phase -= 2.0f * PI;
    }
    size_t bw = 0;
    i2s_channel_write(spkTxChan, toneBuf, n * 2 * sizeof(int16_t), &bw, portMAX_DELAY);
    written += n;
  }
}

// ===================== DSP AO VIVO DO ALTO-FALANTE (painel "Ajustes de Áudio") =====================
// Cadeia: passa-alta (corta grave que estoura) -> passa-baixa (tira chiado/aspereza)
//         -> realce de presença ~2,5kHz (clareza da voz) -> ganho -> limitador suave
static volatile float dspHpfHz = 300.0f;    // 0 = desligado
static volatile float dspLpfHz = 9000.0f;   // 0 = desligado
static volatile float dspPresDb = 3.0f;     // -6..+12 dB
static volatile float dspLimit = 0.80f;     // 0.3..1.0 (fração da escala onde o limitador começa)
static volatile uint32_t dspPrebuf = SPK_PREBUFFER_BYTES;
static volatile bool dspDirty = true;

struct DspBiquad {
  float b0 = 1, b1 = 0, b2 = 0, a1 = 0, a2 = 0, z1 = 0, z2 = 0;
  inline float run(float x) { float y = b0 * x + z1; z1 = b1 * x - a1 * y + z2; z2 = b2 * x - a2 * y; return y; }
  void bypass() { b0 = 1; b1 = b2 = a1 = a2 = 0; }
  void hp(float f, float q, float fs) { float w = 2 * PI * f / fs, c = cosf(w), al = sinf(w) / (2 * q), a0 = 1 + al;
    b0 = (1 + c) / 2 / a0; b1 = -(1 + c) / a0; b2 = b0; a1 = -2 * c / a0; a2 = (1 - al) / a0; }
  void lp(float f, float q, float fs) { float w = 2 * PI * f / fs, c = cosf(w), al = sinf(w) / (2 * q), a0 = 1 + al;
    b0 = (1 - c) / 2 / a0; b1 = (1 - c) / a0; b2 = b0; a1 = -2 * c / a0; a2 = (1 - al) / a0; }
  void peak(float f, float q, float db, float fs) { float A = powf(10, db / 40), w = 2 * PI * f / fs, c = cosf(w), al = sinf(w) / (2 * q), a0 = 1 + al / A;
    b0 = (1 + al * A) / a0; b1 = -2 * c / a0; b2 = (1 - al * A) / a0; a1 = -2 * c / a0; a2 = (1 - al / A) / a0; }
};
static DspBiquad dspHp1, dspHp2, dspLp1, dspLp2, dspPres;

static void dspRebuild() {
  const float fs = (float)I2S_SPK_SAMPLE_RATE;
  float hp = dspHpfHz, lp = dspLpfHz;
  if (hp >= 20.0f) { dspHp1.hp(hp, 0.5412f, fs); dspHp2.hp(hp, 1.3066f, fs); } else { dspHp1.bypass(); dspHp2.bypass(); }
  if (lp >= 1000.0f && lp < fs * 0.48f) { dspLp1.lp(lp, 0.5412f, fs); dspLp2.lp(lp, 1.3066f, fs); } else { dspLp1.bypass(); dspLp2.bypass(); }
  if (fabsf(dspPresDb) > 0.1f) dspPres.peak(2500.0f, 0.9f, dspPresDb, fs); else dspPres.bypass();
  DspBiquad* all[] = {&dspHp1, &dspHp2, &dspLp1, &dspLp2, &dspPres};
  for (auto* b : all) b->z1 = b->z2 = 0;
}

static inline int16_t dspProcess(int16_t s, float g) {
  float x = dspPres.run(dspLp2.run(dspLp1.run(dspHp2.run(dspHp1.run((float)s))))) * g;
  const float T = 32767.0f * dspLimit, R = 32767.0f - T;
  float a = fabsf(x);
  if (a > T) { a = (R > 1.0f) ? T + R * tanhf((a - T) / R) : T; x = x < 0 ? -a : a; }
  if (x > 32767.0f) x = 32767.0f; if (x < -32768.0f) x = -32768.0f;
  return (int16_t)x;
}

// Lê "chave":numero de um JSON simples; retorna false se ausente
static bool jsonNum(const String& m, const char* key, float& out) {
  String k = String("\"") + key + "\":";
  int i = m.indexOf(k);
  if (i < 0) return false;
  out = m.substring(i + k.length()).toFloat();
  return true;
}

void spkTask(void* arg) {
  static int16_t out[SPK_FRAME_SAMPLES * 2];
  bool playing = false;
  bool justWokeUp = false;
  unsigned long lastActiveMs = 0;

  for (;;) {
    if (spkFlushRequest) {
      spkTail = spkHead;
      spkFlushRequest = false;
      playing = false;
      dspDirty = true;
    }
    if (dspDirty) { dspDirty = false; dspRebuild(); }

    uint32_t used = spkUsed();
    if (!playing) {
      bool enough = used >= dspPrebuf;
      bool draining = used > 0 && (millis() - spkLastPushMs) > SPK_DRAIN_IDLE_MS;
      if (!enough && !draining) {
        if (spkClkOn && (millis() - lastActiveMs) > SPK_IDLE_OFF_MS) {
          memset(out, 0, sizeof(out));
          size_t bw = 0;
          i2s_channel_write(spkTxChan, out, sizeof(out), &bw, pdMS_TO_TICKS(50));
          i2s_channel_disable(spkTxChan);
          spkClkOn = false;
        }
        vTaskDelay(pdMS_TO_TICKS(5));
        continue;
      }
      if (!spkClkOn) {
        i2s_channel_enable(spkTxChan);
        memset(out, 0, sizeof(out));
        size_t bw = 0;
        i2s_channel_write(spkTxChan, out, sizeof(out), &bw, pdMS_TO_TICKS(20));
        spkClkOn = true;
        justWokeUp = true;
      }
      playing = true;
    }

    lastActiveMs = millis();
    uint32_t avail = used / 2;
    if (avail == 0) {
      if ((millis() - spkLastPushMs) < SPK_DRAIN_IDLE_MS) spkUnderruns++;
      playing = false;
      continue;
    }

    size_t n = avail < SPK_FRAME_SAMPLES ? avail : SPK_FRAME_SAMPLES;
    uint32_t t = spkTail;
    float g = spkGain;
    for (size_t i = 0; i < n; i++) {
      int16_t s = (int16_t)(spkRing[t] | (spkRing[(t + 1) % SPK_RING_BYTES] << 8));
      t = (t + 2) % SPK_RING_BYTES;
      float ramp = justWokeUp ? ((float)(i + 1) / (float)n) : 1.0f;
      int16_t v = dspProcess(s, g * ramp);
      out[i * 2] = v;
      out[i * 2 + 1] = v;
    }
    justWokeUp = false;
    spkTail = t;
    {
      float acc = 0.0f;
      for (size_t i = 0; i < n; i++) { float f = (float)out[i * 2]; acc += f * f; }
      float r = sqrtf(acc / (float)(n ? n : 1));
      spkOutEnv = (r > spkOutEnv) ? r : (spkOutEnv * 0.9f + r * 0.1f);
      if (r > 200.0f) spkOutLastMs = millis();
    }

    size_t bw = 0;
    i2s_channel_write(spkTxChan, out, n * 2 * sizeof(int16_t), &bw, portMAX_DELAY);
  }
}

void i2sMicInit() {
  i2sMic.setPins(I2S_SCK_PIN, I2S_WS_PIN, -1, I2S_SD_PIN);
  if (!i2sMic.begin(I2S_MODE_STD, I2S_SAMPLE_RATE, I2S_DATA_BIT_WIDTH_32BIT, I2S_SLOT_MODE_STEREO)) {
    LOG_PRINTF("[I2S] ERRO na inicialização do microfone (err=%d)\n", i2sMic.lastError());
    return;
  }
  LOG_PRINTLN("[I2S] Microfone inicializado com captura estéreo.");
}

void i2sSpeakerInit() {
  i2s_chan_config_t chan_cfg = I2S_CHANNEL_DEFAULT_CONFIG(I2S_NUM_1, I2S_ROLE_MASTER);
  chan_cfg.dma_desc_num = 8;
  chan_cfg.dma_frame_num = 256;
  chan_cfg.auto_clear = true;
  if (i2s_new_channel(&chan_cfg, &spkTxChan, NULL) != ESP_OK) {
    LOG_PRINTLN("[I2S SPK] ERRO ao alocar canal I2S TX (I2S_NUM_1).");
    return;
  }

  i2s_std_config_t std_cfg = {
    .clk_cfg = {
      .sample_rate_hz = I2S_SPK_SAMPLE_RATE,
      .clk_src = I2S_CLK_SRC_APLL,
      .mclk_multiple = I2S_MCLK_MULTIPLE_256,
      .bclk_div = 8,
    },
    .slot_cfg = I2S_STD_PHILIPS_SLOT_DEFAULT_CONFIG(I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_STEREO),
    .gpio_cfg = {
      .mclk = I2S_GPIO_UNUSED,
      .bclk = (gpio_num_t)I2S_SPK_BCLK_PIN,
      .ws = (gpio_num_t)I2S_SPK_LRC_PIN,
      .dout = (gpio_num_t)I2S_SPK_DIN_PIN,
      .din = I2S_GPIO_UNUSED,
      .invert_flags = { .mclk_inv = false, .bclk_inv = false, .ws_inv = false },
    },
  };

  esp_err_t spkInitErr = i2s_channel_init_std_mode(spkTxChan, &std_cfg);
  if (spkInitErr != ESP_OK) {
    LOG_PRINTF("[I2S SPK] APLL indisponível (0x%x), usando clock padrão...\n", spkInitErr);
    std_cfg.clk_cfg.clk_src = I2S_CLK_SRC_DEFAULT;
    spkInitErr = i2s_channel_init_std_mode(spkTxChan, &std_cfg);
  }
  if (spkInitErr != ESP_OK) {
    LOG_PRINTF("[I2S SPK] ERRO ao inicializar MAX98357A em modo Philips Stereo (0x%x).\n", spkInitErr);
    return;
  }

  // Chime curto de boot (2 notas suaves, antes do Wi-Fi iniciar) e desliga o clock em seguida
  i2s_channel_enable(spkTxChan);
  spkPlayToneSync(523.25f, 110, 0.16f);
  spkPlayToneSync(659.25f, 130, 0.16f);
  static const int16_t zeros[SPK_FRAME_SAMPLES * 2] = {0};
  size_t bw = 0;
  i2s_channel_write(spkTxChan, zeros, sizeof(zeros), &bw, pdMS_TO_TICKS(50));
  i2s_channel_disable(spkTxChan);

  xTaskCreatePinnedToCore(spkTask, "spk", 4096, NULL, 3, NULL, 1);
  spkReady = true;
  LOG_PRINTF("[I2S SPK] MAX98357A pronto (BCLK=%d LRC=%d DIN=%d | 24kHz Stereo auto_clear | ganho %.2f)\n",
             I2S_SPK_BCLK_PIN, I2S_SPK_LRC_PIN, I2S_SPK_DIN_PIN, spkGain);
}

void webSocketEvent(uint8_t num, WStype_t type, uint8_t* payload, size_t length) {
  switch (type) {
    case WStype_DISCONNECTED:
      LOG_PRINTF("[WebSocket] Cliente #%u desconectado.\n", num);
      break;
    case WStype_CONNECTED: {
      IPAddress ip = webSocket.remoteIP(num);
      LOG_PRINTF("[WebSocket] Cliente #%u conectado de %d.%d.%d.%d\n", num, ip[0], ip[1], ip[2], ip[3]);
      SERVER_VOICE_URL = String("http://") + ip.toString() + ":8080/api/pipeline/voice";
      LOG_PRINTF("[EVA] Backend atualizado automaticamente: %s\n", SERVER_VOICE_URL.c_str());
      webSocket.sendTXT(num, "{\"level\":0,\"rms\":0.0}");
      break;
    }
    case WStype_TEXT: {
      String msg = String((char*)payload);
      if (msg.indexOf("\"interrupt\"") >= 0) {
        speakerMuteUntil = 0;
        clearSpeakerBuffer();
        LOG_PRINTLN("[BARGE-IN] ⚡ Interrupção de fala recebida! VAD reativado imediatamente.");
      } else if (msg.indexOf("\"cmd\":\"dsp\"") >= 0) {
        float v;
        if (jsonNum(msg, "gain", v)) spkGain = constrain(v, 0.0f, 1.0f);
        if (jsonNum(msg, "hpf", v))  dspHpfHz = constrain(v, 0.0f, 2000.0f);
        if (jsonNum(msg, "lpf", v))  dspLpfHz = constrain(v, 0.0f, 11500.0f);
        if (jsonNum(msg, "pres", v)) dspPresDb = constrain(v, -6.0f, 12.0f);
        if (jsonNum(msg, "lim", v))  dspLimit = constrain(v, 0.3f, 1.0f);
        if (jsonNum(msg, "pre", v))  dspPrebuf = (uint32_t)constrain(v, 512.0f, (float)(SPK_RING_BYTES - 2048)) & ~1u;
        if (jsonNum(msg, "mic", v))  micGain = constrain(v, 0.25f, 4.0f);
        dspDirty = true;
        LOG_PRINTF("[DSP] vol=%.2f hpf=%.0f lpf=%.0f pres=%.1fdB lim=%.2f pre=%u mic=%.2f\n",
                   spkGain, dspHpfHz, dspLpfHz, dspPresDb, dspLimit, (unsigned)dspPrebuf, micGain);
        char resp[200];
        snprintf(resp, sizeof(resp), "{\"type\":\"dsp_state\",\"gain\":%.2f,\"hpf\":%.0f,\"lpf\":%.0f,\"pres\":%.1f,\"lim\":%.2f,\"pre\":%u,\"mic\":%.2f}",
                 spkGain, dspHpfHz, dspLpfHz, dspPresDb, dspLimit, (unsigned)dspPrebuf, micGain);
        webSocket.sendTXT(num, resp);
      } else if (msg.indexOf("\"cmd\":\"volume\"") >= 0) {
        int gIdx = msg.indexOf("\"gain\":");
        if (gIdx >= 0) {
          float g = msg.substring(gIdx + 7).toFloat();
          if (g < 0.05f) g = 0.05f;
          if (g > 0.85f) g = 0.85f;
          spkGain = g;
          LOG_PRINTF("[I2S SPK] 🎚️ Ganho ajustado ao vivo para %.2f\n", spkGain);
          char resp[64];
          snprintf(resp, sizeof(resp), "{\"type\":\"spk_volume\",\"gain\":%.2f}", spkGain);
          webSocket.sendTXT(num, resp);
        }
      } else if (msg.indexOf("\"cmd\":\"speaker\"") >= 0 || msg.indexOf("\"speaker\"") >= 0) {
        if (msg.indexOf("true") >= 0) {
          unsigned long dur = 5000;
          int durIdx = msg.indexOf("\"durationMs\":");
          if (durIdx >= 0) {
            unsigned long parsed = msg.substring(durIdx + 13).toInt();
            if (parsed >= 1000 && parsed <= 60000) dur = parsed;
          }
          speakerMuteUntil = millis() + dur;
          LOG_PRINTF("[AEC] 🔊 Alto-falante ativo. Janela de áudio: %lu ms.\n", dur);
        } else {
          speakerMuteUntil = 0;
          clearSpeakerBuffer();
          LOG_PRINTLN("[AEC] 🔈 Alto-falante finalizado. VAD pronto.");
        }
      }
      break;
    }
    case WStype_BIN: {
      if (length > 0 && spkReady && millis() >= spkRejectUntil) {
        spkPush(payload, length);
      }
      break;
    }
    default:
      break;
  }
}

void setup() {
  Serial.begin(115200);
#if CONFIG_IDF_TARGET_ESP32S3
  Serial0.begin(115200);
#endif
  delay(1000);

  LOG_PRINTLN("\n==================================");
  LOG_PRINTLN("     EVA — ESP32 VOICE ENGINE     ");
  LOG_PRINTLN("==================================");

  pinMode(LED_PIN, OUTPUT);
  digitalWrite(LED_PIN, LOW);

  // Aloca buffer de áudio WAV (usa PSRAM no ESP32-S3 se disponível)
#if CONFIG_IDF_TARGET_ESP32S3
  wavBuffer = (uint8_t*)ps_malloc(MAX_RECORD_BYTES);
  if (wavBuffer == nullptr) wavBuffer = (uint8_t*)malloc(MAX_RECORD_BYTES);
#else
  wavBuffer = (uint8_t*)malloc(MAX_RECORD_BYTES);
#endif
  if (wavBuffer != nullptr) {
    LOG_PRINTF("[MEM] Buffer de voz alocado: %d bytes (%.1f KB) | Heap livre: %u\n",
               MAX_RECORD_BYTES, MAX_RECORD_BYTES / 1024.0, ESP.getFreeHeap());
  } else {
    LOG_PRINTLN("[MEM] ERRO CRÍTICO ao alocar buffer de voz!");
  }

  i2sMicInit();
  i2sSpeakerInit();

  LOG_PRINTF("[WiFi] Conectando a: %s\n", WIFI_SSID);
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASS);

  int retries = 0;
  while (WiFi.status() != WL_CONNECTED && retries < 35) {
    delay(300);
    LOG_PRINTLN(".");
    retries++;
  }

  if (WiFi.status() == WL_CONNECTED) {
    LOG_PRINTLN("\n[WiFi] Conectado!");
    LOG_PRINTF("[WiFi] IP do ESP32: %s\n", WiFi.localIP().toString().c_str());
    LOG_PRINTF("[EVA] Backend: %s\n", SERVER_VOICE_URL.c_str());
  } else {
    LOG_PRINTLN("\n[WiFi] Falha ao conectar. Operando modo offline.");
  }

  webSocket.begin();
  webSocket.onEvent(webSocketEvent);
  LOG_PRINTLN("[WebSocket] Servidor escutando na porta 80.");
}

void loop() {
  webSocket.loop();

  // Controle de fluxo de volta para o backend enquanto o alto-falante está ativo
  static unsigned long lastFlow = 0;
  if (spkReady && webSocket.connectedClients() > 0 && (millis() - lastFlow >= 40) &&
      (spkUsed() > 0 || (millis() - spkLastPushMs) < 600)) {
    lastFlow = millis();
    char flowMsg[64];
    snprintf(flowMsg, sizeof(flowMsg), "{\"type\":\"flow_control\",\"free_bytes\":%u}", (unsigned)spkFree());
    webSocket.broadcastTXT(flowMsg);
  }
  static uint32_t lastOv = 0, lastUr = 0;
  if (spkOverflowBytes != lastOv || spkUnderruns != lastUr) {
    lastOv = spkOverflowBytes;
    lastUr = spkUnderruns;
    LOG_PRINTF("[I2S SPK] ⚠️ Buffer: %u bytes overflow, %u underruns\n", (unsigned)lastOv, (unsigned)lastUr);
  }

  size_t bytesRead = i2sMic.readBytes((char*)audioBuffer, sizeof(audioBuffer));

  if (bytesRead > 0) {
    size_t pairs = (bytesRead / sizeof(int32_t)) / 2;
    double sumL = 0, sumR = 0;
    int nonZero = 0;
    static int16_t cleanFrame[BUFFER_PAIRS];

    for (size_t i = 0; i < pairs; i++) {
      int32_t sL = audioBuffer[i * 2]     >> 14;
      int32_t sR = audioBuffer[i * 2 + 1] >> 14;
      sumL += sL;
      sumR += sR;
      if (audioBuffer[i * 2] != 0 || audioBuffer[i * 2 + 1] != 0) {
        nonZero++;
      }
      // Remove DC offset do INMP441 em tempo real antes de qualquer buffer/stream
      cleanFrame[i] = processInmp441Sample(audioBuffer[i * 2]);
    }

    double meanL = sumL / pairs;
    double meanR = sumR / pairs;
    double sqDiffL = 0, sqDiffR = 0;

    for (size_t i = 0; i < pairs; i++) {
      double acL = (audioBuffer[i * 2]     >> 14) - meanL;
      double acR = (audioBuffer[i * 2 + 1] >> 14) - meanR;
      sqDiffL += acL * acL;
      sqDiffR += acR * acR;
    }

    float rmsL = sqrt(sqDiffL / pairs);
    float rmsR = sqrt(sqDiffR / pairs);
    float activeRms = (rmsL >= rmsR) ? rmsL : rmsR;

    // Limiares dinâmicos baseados no ruído real do ambiente (adaptam-se a silêncio ou sala movimentada)
    float vadStartThresh = max(ambientRms * 2.25f, ambientRms + 300.0f);
    float vadHoldThresh  = max(ambientRms * 1.65f, ambientRms + 170.0f);

    // Normaliza para 0 - 100% com piso de ruído adaptativo
    int level = 0;
    if (activeRms > ambientRms) {
      level = (int)(((activeRms - ambientRms) / 1400.0f) * 100.0f);
      level = constrain(level, 0, 100);
    }

    // =========================================================================
    // MÁQUINA DE ESTADOS DO VAD ORGÂNICO (1 PALAVRA ATÉ DISCURSOS DE 60s)
    // =========================================================================
    {
      // Alimenta buffer circular de pré-roll (últimos 320ms) quando em repouso
      if (micState == STATE_IDLE) {
        for (size_t i = 0; i < pairs; i++) {
          prerollBuffer[(prerollHead + i) % PREROLL_SAMPLES] = cleanFrame[i];
        }
        prerollHead = (prerollHead + pairs) % PREROLL_SAMPLES;

        // ---- Barge-in: enquanto a EVA fala, só dispara se a voz superar o eco esperado ----
        bool spkActiveNow = (millis() - spkOutLastMs) < 250;
        bool suppressVad = false;
        if (!spkActiveNow) { spkSessionStartMs = 0; echoPeakEnv = 0.0f; }
        if (spkActiveNow && nonZero > 0) {
          if (spkSessionStartMs == 0) spkSessionStartMs = millis();
          // Envelope com retenção de pico (o eco chega com atraso em relação ao que foi enviado)
          float curEnv = spkOutEnv > 1.0f ? spkOutEnv : 1.0f;
          echoPeakEnv = (curEnv > echoPeakEnv) ? curEnv : (echoPeakEnv * 0.995f + curEnv * 0.005f);
          float env = echoPeakEnv;
          float ratio = activeRms / env;
          // Aprende o acoplamento pelo MAIOR eco visto (nunca subestima); decai bem devagar
          if (!echoLearned) { echoCoupling = ratio; echoLearned = true; }
          else if (ratio > echoCoupling && ratio < echoCoupling * 3.0f) echoCoupling = echoCoupling * 0.8f + ratio * 0.2f;
          else if (ratio < echoCoupling) echoCoupling = echoCoupling * 0.9995f + ratio * 0.0005f;
          float bargeThresh = max(max(vadStartThresh, BARGE_MIN_ABS_RMS), echoCoupling * env * BARGE_ECHO_FACTOR + 250.0f);
          bool inGrace = (millis() - spkSessionStartMs) < BARGE_GRACE_MS;
          if (!inGrace && activeRms >= bargeThresh) bargeFrames++;
          else if (bargeFrames > 0) bargeFrames--;
          if (bargeFrames >= BARGE_FRAMES) {
            bargeFrames = 0;
            clearSpeakerBuffer();
            spkRejectUntil = millis() + 700;
            spkOutLastMs = 0;
            bargeForceTrigger = true;
            LOG_PRINTF("[BARGE-IN] 🛑 Voz por cima da EVA (RMS=%.0f > %.0f). Cortando fala e ouvindo.\n", activeRms, bargeThresh);
            webSocket.broadcastTXT("{\"type\":\"barge_in\"}");
          } else {
            suppressVad = true;  // é só o eco da própria EVA
          }
        } else {
          bargeFrames = 0;
        }

        // Atualiza lentamente o piso de ruído ambiente quando não há fala (nem eco)
        if (!spkActiveNow && nonZero > 0 && activeRms < vadStartThresh) {
          ambientRms = ambientRms * 0.975f + activeRms * 0.025f;
          if (ambientRms < AMBIENT_RMS_MIN) ambientRms = AMBIENT_RMS_MIN;
          if (ambientRms > AMBIENT_RMS_MAX) ambientRms = AMBIENT_RMS_MAX;
        }

        // Fala detectada acima do limiar adaptativo
        if (bargeForceTrigger || (!suppressVad && nonZero > 0 && activeRms >= vadStartThresh)) {
          voiceDetectFrames++;
          if (bargeForceTrigger || voiceDetectFrames >= VAD_TRIGGER_FRAMES) {
            bargeForceTrigger = false; // ~64ms de voz confirmada
            micState = STATE_RECORDING;
            silenceFrames = 0;
            speechFramesCount = VAD_TRIGGER_FRAMES;
            peakSpeechRms = activeRms;
            streamChunkIndex = 0;
            streamDroppedChunks = 0;
            digitalWrite(LED_PIN, HIGH);
            LOG_PRINTF("[EVA] 🎙️ Fala detectada (RMS=%.0f | piso=%.0f | limiar=%.0f)! Transmitindo...\n",
                       activeRms, ambientRms, vadStartThresh);
            webSocket.broadcastTXT("{\"type\":\"hw_status\",\"state\":\"recording\"}");

            // Copia o pré-roll (320ms) para nunca perder a 1ª sílaba
            int16_t* pcm16 = wavBuffer ? (int16_t*)(wavBuffer + WAV_HEADER_SIZE) : nullptr;
            for (int i = 0; i < PREROLL_SAMPLES; i++) {
              int16_t sample = prerollBuffer[(prerollHead + i) % PREROLL_SAMPLES];
              if (pcm16 && i < MAX_RECORD_SAMPLES) pcm16[i] = sample;
              linPreroll[i] = sample;
            }
            recordedSamples = PREROLL_SAMPLES;

            // Inicia streaming contínuo no WebSocket (T1 - P0)
            if (webSocket.connectedClients() > 0) {
              webSocket.broadcastTXT("{\"type\":\"audio_stream_start\"}");
              webSocket.broadcastBIN((uint8_t*)linPreroll, PREROLL_SAMPLES * sizeof(int16_t));
            }
          }
        } else {
          voiceDetectFrames = 0;
        }
      }

      if (micState == STATE_RECORDING) {
        const bool wsActive = (webSocket.connectedClients() > 0);
        const uint32_t maxAllowedSamples = wsActive ? MAX_STREAM_SAMPLES : (uint32_t)MAX_RECORD_SAMPLES;
        int16_t* pcm16 = wavBuffer ? (int16_t*)(wavBuffer + WAV_HEADER_SIZE) : nullptr;

        for (size_t i = 0; i < pairs; i++) {
          int16_t sample = cleanFrame[i];

          // Guarda no wavBuffer apenas até o limite da RAM local (fallback HTTP)
          if (recordedSamples < (uint32_t)MAX_RECORD_SAMPLES && pcm16) {
            pcm16[recordedSamples] = sample;
          }
          if (recordedSamples < maxAllowedSamples) {
            recordedSamples++;
          }

          streamChunkBuffer[streamChunkIndex++] = sample;
          if (streamChunkIndex >= CHUNK_SAMPLES) {
            if (wsActive) {
              if (esp_get_free_heap_size() >= 20480) {
                webSocket.broadcastBIN((uint8_t*)streamChunkBuffer, CHUNK_BYTES);
              } else {
                streamDroppedChunks++;
              }
            }
            streamChunkIndex = 0;
          }
        }

        // Atualiza pico da fala atual com decaimento suave e calcula corte relativo ao pico
        if (activeRms > peakSpeechRms) {
          peakSpeechRms = activeRms;
        } else {
          peakSpeechRms = peakSpeechRms * 0.996f + activeRms * 0.004f;
        }
        float peakRelativeFloor = min(peakSpeechRms * 0.30f, ambientRms + 650.0f);
        float dynamicSilenceThresh = max(vadHoldThresh, peakRelativeFloor);

        // Contabiliza frames com energia real de fala
        if (activeRms >= dynamicSilenceThresh) {
          speechFramesCount++;
        }

        // Endpointing orgânico adaptativo conforme o comprimento da fala:
        // - Curta (<1.5s): 480ms | Média (1.5-5.0s): 700ms | Longa (>5.0s): 960ms
        int requiredSilenceFrames = VAD_SILENCE_SHORT_FRAMES;
        if (recordedSamples >= 80000) {        // > 5.0s (discurso / frase longa)
          requiredSilenceFrames = VAD_SILENCE_LONG_FRAMES;
        } else if (recordedSamples >= 24000) { // 1.5s - 5.0s (frase normal)
          requiredSilenceFrames = VAD_SILENCE_MED_FRAMES;
        }

        if (activeRms < dynamicSilenceThresh) {
          silenceFrames++;
          if (silenceFrames >= requiredSilenceFrames && recordedSamples >= MIN_RECORDED_SAMPLES) {
            micState = STATE_SENDING;
          }
        } else {
          silenceFrames = 0;
        }

        if (recordedSamples >= maxAllowedSamples) {
          micState = STATE_SENDING;
        }
      }

        if (micState == STATE_SENDING) {
          unsigned long t0_cutoff = millis();
          digitalWrite(LED_PIN, LOW);

          // Validação anti-falso-positivo: descarta se não houver fala real suficiente
          if (speechFramesCount < MIN_SPEECH_FRAMES || recordedSamples < MIN_RECORDED_SAMPLES) {
            LOG_PRINTF("[VAD] ⚠️ Descartado ruído impulsivo/estalo (%d frames de voz, %u amostras).\n",
                       speechFramesCount, recordedSamples);
            if (webSocket.connectedClients() > 0) {
              webSocket.broadcastTXT("{\"type\":\"audio_stream_cancel\"}");
            }
            micState = STATE_IDLE;
            voiceDetectFrames = 0;
            silenceFrames = 0;
            speechFramesCount = 0;
            streamChunkIndex = 0;
            webSocket.broadcastTXT("{\"type\":\"hw_status\",\"state\":\"idle\"}");
          } else {
            if (webSocket.connectedClients() > 0) {
              // Flush do chunk residual final (se houver amostras pendentes)
              if (streamChunkIndex > 0) {
                webSocket.broadcastBIN((uint8_t*)streamChunkBuffer, streamChunkIndex * sizeof(int16_t));
                streamChunkIndex = 0;
              }
              unsigned long t_upload_complete = millis();
              char endMsg[160];
              snprintf(endMsg, sizeof(endMsg),
                       "{\"type\":\"audio_stream_end\",\"t0\":%lu,\"t_upload_complete\":%lu,\"samples\":%u,\"dropped\":%u}",
                       t0_cutoff, t_upload_complete, recordedSamples, streamDroppedChunks);
              webSocket.broadcastTXT(endMsg);

              LOG_PRINTF("[STREAM T1] ⚡ Áudio finalizado! Cutoff -> Upload: %lu ms (%u amostras, %u descartes)\n",
                         t_upload_complete - t0_cutoff, recordedSamples, streamDroppedChunks);

              lastPostTime = millis();
              micState = STATE_IDLE;
              voiceDetectFrames = 0;
              silenceFrames = 0;
              speechFramesCount = 0;
            } else if (wavBuffer != nullptr) {
              // Fallback HTTP POST caso nenhum cliente WebSocket esteja conectado
              webSocket.broadcastTXT("{\"type\":\"hw_status\",\"state\":\"sending\"}");
              sendVoiceToBackend(t0_cutoff);
              lastPostTime = millis();
              micState = STATE_IDLE;
              voiceDetectFrames = 0;
              silenceFrames = 0;
              speechFramesCount = 0;
              streamChunkIndex = 0;
            } else {
              micState = STATE_IDLE;
              voiceDetectFrames = 0;
              silenceFrames = 0;
              speechFramesCount = 0;
              streamChunkIndex = 0;
            }
          }
        }
      }

    // Telemetria via WebSocket a cada ~50ms (pausa durante reprodução no speaker para liberar o socket)
    static unsigned long lastWs = 0;
    if (millis() - lastWs > 50 && micState != STATE_SENDING && !spkClkOn && spkUsed() == 0) {
      lastWs = millis();
      char jsonMsg[110];
      snprintf(jsonMsg, sizeof(jsonMsg), "{\"level\":%d,\"rms\":%.1f,\"rmsL\":%.1f,\"rmsR\":%.1f,\"nz\":%d,\"st\":\"%s\"}",
               level, activeRms, rmsL, rmsR, nonZero, 
               (micState == STATE_RECORDING ? "rec" : (micState == STATE_SENDING ? "send" : "idle")));
      webSocket.broadcastTXT(jsonMsg);
    }

    // Log na Serial a cada 500ms
    static unsigned long lastSerial = 0;
    if (millis() - lastSerial > 500 && micState == STATE_IDLE) {
      lastSerial = millis();
      if (nonZero == 0) {
        LOG_PRINTLN("[MIC] SINAL ZERO (0.0). Verifique pinos SD/SCK/WS/VDD.");
      } else {
        LOG_PRINTF("[MIC] RMS: %.1f | Vol: %d%% | nz: %d | Estado: IDLE (Pronto para ouvir)\n", 
                   activeRms, level, nonZero);
      }
    }
  }

  // Auto-reconectar Wi-Fi se cair
  if (WiFi.status() != WL_CONNECTED) {
    static unsigned long lastRec = 0;
    if (millis() - lastRec > 8000) {
      lastRec = millis();
      WiFi.reconnect();
    }
  }
}
