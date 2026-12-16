/*
 * ============================================================================
 * EVA — TESTE MUSICAL MAX98357A: TEMA DO TETRIS (KOROBEINIKI) — ÁUDIO PURO
 * ============================================================================
 * Ciclo infinito:
 *   - Toca o tema do Tetris em 50% (LED azul GPIO 2 ACESO durante toda a música)
 *   - Espera 5 segundos em silêncio I2S (LED azul GPIO 2 APAGADO)
 *
 * Pinagem:
 *   - DIN  -> GPIO 33 (D33)
 *   - BCLK -> GPIO 26 (D26)
 *   - LRC  -> GPIO 27 (D27)
 * ============================================================================
 */

#include <Arduino.h>
#include "driver/i2s_std.h"
#include <math.h>

#define SPK_DIN_PIN   33
#define SPK_BCLK_PIN  26
#define SPK_LRC_PIN   27
#define LED_PIN       2
#define SAMPLE_RATE   44100
#define SINE_LUT_SIZE 4096
// Volume digital (0.0-1.0). 0.5W/8ohm em 5V com GAIN 9dB: ~0.6 e o maximo seguro.
// Com o falante 3W/4ohm pode usar 0.95.
#define VOLUME        0.60f

// Frequências das notas (Hz)
#define NOTE_REST 0
#define NOTE_A4   440
#define NOTE_B4   494
#define NOTE_C5   523
#define NOTE_D5   587
#define NOTE_E5   659
#define NOTE_F5   698
#define NOTE_G5   784
#define NOTE_A5   880

static i2s_chan_handle_t txChan = NULL;
static float sineLut[SINE_LUT_SIZE + 1];
static int16_t stereoBuf[256 * 2];

// Melodia do Tetris (Korobeiniki): pares {nota, divisor_duracao}
// Divisor positivo = nota normal (4=semínima, 8=colcheia); negativo = nota pontuada (1.5x)
const int melody[] = {
  NOTE_E5, 4,  NOTE_B4, 8,  NOTE_C5, 8,  NOTE_D5, 4,  NOTE_C5, 8,  NOTE_B4, 8,
  NOTE_A4, 4,  NOTE_A4, 8,  NOTE_C5, 8,  NOTE_E5, 4,  NOTE_D5, 8,  NOTE_C5, 8,
  NOTE_B4, -4, NOTE_C5, 8,  NOTE_D5, 4,  NOTE_E5, 4,
  NOTE_C5, 4,  NOTE_A4, 4,  NOTE_A4, 4,  NOTE_REST, 4,

  NOTE_REST, 8, NOTE_D5, 4, NOTE_F5, 8,  NOTE_A5, 4,  NOTE_G5, 8,  NOTE_F5, 8,
  NOTE_E5, -4,  NOTE_C5, 8, NOTE_E5, 4,  NOTE_D5, 8,  NOTE_C5, 8,
  NOTE_B4, 4,   NOTE_B4, 8, NOTE_C5, 8,  NOTE_D5, 4,  NOTE_E5, 4,
  NOTE_C5, 4,   NOTE_A4, 4, NOTE_A4, 4,  NOTE_REST, 4
};

const int numNotes = sizeof(melody) / sizeof(melody[0]) / 2;
const int tempoBpm = 148;
const int wholeNoteMs = (60000 * 4) / tempoBpm;

void buildSineLut() {
  for (int i = 0; i <= SINE_LUT_SIZE; i++) {
    float x = (2.0f * (float)M_PI * (float)i) / (float)SINE_LUT_SIZE;
    // Fundamental + harmonicos (timbre de "chiptune"): mais presenca e volume percebido
    sineLut[i] = (sinf(x) + 0.5f * sinf(2 * x) + 0.33f * sinf(3 * x) + 0.2f * sinf(4 * x));
  }
  float pk = 0;
  for (int i = 0; i <= SINE_LUT_SIZE; i++) pk = fmaxf(pk, fabsf(sineLut[i]));
  for (int i = 0; i <= SINE_LUT_SIZE; i++) {
    sineLut[i] /= pk;  // normaliza: pico exato = 1.0, sem clipping
  }
}

void writeI2sStereo(const int16_t* buf, size_t bytes) {
  if (!txChan || bytes == 0) return;
  size_t totalWritten = 0;
  const uint8_t* ptr = (const uint8_t*)buf;
  while (totalWritten < bytes) {
    size_t bw = 0;
    esp_err_t err = i2s_channel_write(txChan, ptr + totalWritten, bytes - totalWritten, &bw, portMAX_DELAY);
    if (err != ESP_OK || bw == 0) break;
    totalWritten += bw;
  }
}

void playSilence(int durationMs) {
  memset(stereoBuf, 0, sizeof(stereoBuf));
  int totalSamples = (SAMPLE_RATE * durationMs) / 1000;
  int written = 0;

  while (written < totalSamples) {
    int chunk = totalSamples - written;
    if (chunk > 256) chunk = 256;
    writeI2sStereo(stereoBuf, (size_t)chunk * 2 * sizeof(int16_t));
    written += chunk;
  }
}

void playNote(int freqHz, int durationMs, int16_t amplitude = (int16_t)(32767 * VOLUME)) {
  if (freqHz <= 0) {
    playSilence(durationMs);
    return;
  }

  // 88% som + 12% pausa curta para articulação nítida
  int soundMs = (durationMs * 88) / 100;
  int gapMs = durationMs - soundMs;

  int totalSamples = (SAMPLE_RATE * soundMs) / 1000;
  int attackSamples = (SAMPLE_RATE * 12) / 1000;  // 12ms fade-in linear sem estalo
  int releaseSamples = (SAMPLE_RATE * 18) / 1000; // 18ms fade-out linear sem estalo
  if (attackSamples + releaseSamples > totalSamples) {
    attackSamples = totalSamples / 3;
    releaseSamples = totalSamples / 3;
  }

  float lutPos = 0.0f;
  const float lutStep = ((float)freqHz * (float)SINE_LUT_SIZE) / (float)SAMPLE_RATE;
  const float ampF = (float)amplitude;
  int written = 0;

  while (written < totalSamples) {
    int chunk = totalSamples - written;
    if (chunk > 256) chunk = 256;

    for (int i = 0; i < chunk; i++) {
      int idx = written + i;
      float env = 1.0f;
      if (idx < attackSamples) {
        env = (float)idx / (float)attackSamples;
      } else if (idx >= totalSamples - releaseSamples) {
        env = (float)(totalSamples - idx) / (float)releaseSamples;
      }

      int i0 = (int)lutPos;
      float frac = lutPos - (float)i0;
      float wave = sineLut[i0] + frac * (sineLut[i0 + 1] - sineLut[i0]);

      int16_t s = (int16_t)(wave * ampF * env);
      stereoBuf[i * 2] = s;
      stereoBuf[i * 2 + 1] = s;

      lutPos += lutStep;
      if (lutPos >= (float)SINE_LUT_SIZE) lutPos -= (float)SINE_LUT_SIZE;
    }

    writeI2sStereo(stereoBuf, (size_t)chunk * 2 * sizeof(int16_t));
    written += chunk;
  }

  if (gapMs > 0) {
    playSilence(gapMs);
  }
}

void playTetris() {
  for (int i = 0; i < numNotes; i++) {
    int note = melody[i * 2];
    int divider = melody[i * 2 + 1];
    int noteDuration = 0;

    if (divider > 0) {
      noteDuration = wholeNoteMs / divider;
    } else if (divider < 0) {
      noteDuration = (wholeNoteMs / abs(divider)) * 3 / 2;
    }

    playNote(note, noteDuration);
  }
}

void setup() {
  Serial.begin(115200);
  pinMode(LED_PIN, OUTPUT);
  digitalWrite(LED_PIN, LOW);
  delay(600);

  buildSineLut();

  Serial.println("\n==================================================");
  Serial.println("  MAX98357A — TETRIS 50% (SENOIDE PURA + APLL)   ");
  Serial.println("==================================================");

  i2s_chan_config_t chanCfg = I2S_CHANNEL_DEFAULT_CONFIG(I2S_NUM_0, I2S_ROLE_MASTER);
  chanCfg.dma_desc_num = 8;
  chanCfg.dma_frame_num = 256;
  chanCfg.auto_clear = true;
  if (i2s_new_channel(&chanCfg, &txChan, NULL) != ESP_OK) {
    Serial.println("[ERRO] Falha ao alocar canal I2S TX.");
    return;
  }

  i2s_std_config_t stdCfg = {
    .clk_cfg = {
      .sample_rate_hz = SAMPLE_RATE,
      .clk_src = I2S_CLK_SRC_APLL,
      .mclk_multiple = I2S_MCLK_MULTIPLE_256,
      .bclk_div = 8,
    },
    .slot_cfg = I2S_STD_PHILIPS_SLOT_DEFAULT_CONFIG(I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_STEREO),
    .gpio_cfg = {
      .mclk = I2S_GPIO_UNUSED,
      .bclk = (gpio_num_t)SPK_BCLK_PIN,
      .ws = (gpio_num_t)SPK_LRC_PIN,
      .dout = (gpio_num_t)SPK_DIN_PIN,
      .din = I2S_GPIO_UNUSED,
      .invert_flags = { .mclk_inv = false, .bclk_inv = false, .ws_inv = false },
    },
  };

  esp_err_t initErr = i2s_channel_init_std_mode(txChan, &stdCfg);
  if (initErr != ESP_OK) {
    Serial.printf("[AVISO] APLL indisponível (0x%x), usando clock padrão...\n", initErr);
    stdCfg.clk_cfg.clk_src = I2S_CLK_SRC_DEFAULT;
    initErr = i2s_channel_init_std_mode(txChan, &stdCfg);
  }
  if (initErr != ESP_OK || i2s_channel_enable(txChan) != ESP_OK) {
    Serial.printf("[ERRO] Falha ao inicializar I2S TX (0x%x)\n", initErr);
    return;
  }

  Serial.println(">> I2S TX APLL 44.1kHz Estéreo OK! Tocando Tetris a 50%...");
}

void loop() {
  Serial.println("[ON]  Tocando Tetris (50%) — LED ACESO");
  digitalWrite(LED_PIN, HIGH);
  playTetris();

  Serial.println("[OFF] Pausa 5s — LED APAGADO");
  digitalWrite(LED_PIN, LOW);
  playSilence(5000);
}
