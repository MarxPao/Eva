/*
 * EVA — TETRIS EM 10 VARIANTES (MAX98357A)
 * Antes de cada variante o LED (GPIO 2) pisca N vezes = número da variante (1..10).
 * Também imprime no Monitor Serial (115200). Anote quais ficaram claras.
 *
 * Varia: OITAVA (banda de frequência), VOLUME e TIMBRE (forma de onda).
 *  #  | oitava            | timbre      | volume
 *  1  | original 440-880  | senoide     | 25%
 *  2  | +1 (880-1760)     | senoide     | 25%
 *  3  | +2 (1760-3520)    | senoide     | 25%
 *  4  | original          | senoide     | 10%
 *  5  | +1                | senoide     | 50%
 *  6  | +1                | triangular  | 35%
 *  7  | +1                | harmônicos  | 35%
 *  8  | +1                | quadrada sv.| 25%
 *  9  | +2                | senoide     | 55%
 * 10  | +2                | harmônicos  | 40%
 */
#include <Arduino.h>
#include "driver/i2s_std.h"
#include <math.h>

#define SPK_DIN_PIN  33
#define SPK_BCLK_PIN 26
#define SPK_LRC_PIN  27
#define LED_PIN      2
#define SR           44100
#define LUT          2048

enum Wave { SINE, TRI, HARM, SQR };
struct Variant { int octave; Wave wave; float vol; const char* name; };
const Variant V[] = {
  {0, SINE, 0.25f, "original | senoide | 25%"},
  {1, SINE, 0.25f, "+1 oitava | senoide | 25%"},
  {2, SINE, 0.25f, "+2 oitavas | senoide | 25%"},
  {0, SINE, 0.10f, "original | senoide | 10%"},
  {1, SINE, 0.50f, "+1 oitava | senoide | 50%"},
  {1, TRI,  0.35f, "+1 oitava | triangular | 35%"},
  {1, HARM, 0.35f, "+1 oitava | harmonicos | 35%"},
  {1, SQR,  0.25f, "+1 oitava | quadrada suave | 25%"},
  {2, SINE, 0.55f, "+2 oitavas | senoide | 55%"},
  {2, HARM, 0.40f, "+2 oitavas | harmonicos | 40%"},
};
const int NV = sizeof(V) / sizeof(V[0]);

// Primeira frase do Tetris: {freq, divisor} (negativo = pontuada)
const int mel[] = {659,4, 494,8, 523,8, 587,4, 523,8, 494,8, 440,4, 440,8, 523,8, 659,4,
                   587,8, 523,8, 494,-4, 523,8, 587,4, 659,4, 523,4, 440,4, 440,4};
const int NM = sizeof(mel) / sizeof(mel[0]) / 2;
const int WHOLE = 60000 * 4 / 148;

static i2s_chan_handle_t tx = NULL;
static int16_t buf[256 * 2];
static float tbl[4][LUT + 1];

void buildTables() {
  for (int w = 0; w < 4; w++) {
    float pk = 0;
    for (int i = 0; i <= LUT; i++) {
      float x = 2 * M_PI * i / LUT, v = 0;
      if (w == SINE) v = sinf(x);
      else if (w == TRI) for (int k = 1; k <= 9; k += 2) v += ((k / 2) % 2 ? -1 : 1) * sinf(k * x) / (k * k);
      else if (w == HARM) v = sinf(x) + 0.5f * sinf(2 * x) + 0.33f * sinf(3 * x) + 0.2f * sinf(4 * x);
      else for (int k = 1; k <= 7; k += 2) v += sinf(k * x) / k;   // quadrada com banda limitada
      tbl[w][i] = v; pk = fmaxf(pk, fabsf(v));
    }
    for (int i = 0; i <= LUT; i++) tbl[w][i] /= pk;
  }
}

void out(int n) { size_t w; i2s_channel_write(tx, buf, n * 4, &w, portMAX_DELAY); }
void silence(int ms) { memset(buf, 0, sizeof(buf)); for (int t = SR * ms / 1000; t > 0; t -= 256) out(t > 256 ? 256 : t); }

void note(float f, int ms, const Variant& v) {
  int snd = ms * 88 / 100, total = SR * snd / 1000, fade = SR * 10 / 1000;
  float pos = 0, step = f * LUT / SR, amp = 32767 * v.vol;
  const float* t = tbl[v.wave];
  for (int done = 0; done < total;) {
    int n = min(256, total - done);
    for (int i = 0; i < n; i++, done++) {
      float env = fminf(1.0f, fminf(done / (float)fade, (total - done) / (float)fade));
      int i0 = (int)pos; float fr = pos - i0;
      int16_t s = (int16_t)((t[i0] + fr * (t[i0 + 1] - t[i0])) * amp * env);
      buf[i * 2] = buf[i * 2 + 1] = s;
      pos += step; if (pos >= LUT) pos -= LUT;
    }
    out(n);
  }
  silence(ms - snd);
}

void setup() {
  Serial.begin(115200);
  pinMode(LED_PIN, OUTPUT);
  buildTables();
  i2s_chan_config_t cc = I2S_CHANNEL_DEFAULT_CONFIG(I2S_NUM_0, I2S_ROLE_MASTER);
  cc.dma_desc_num = 8; cc.dma_frame_num = 256; cc.auto_clear = true;
  i2s_new_channel(&cc, &tx, NULL);
  i2s_std_config_t sc = {
    .clk_cfg = I2S_STD_CLK_DEFAULT_CONFIG(SR),
    .slot_cfg = I2S_STD_PHILIPS_SLOT_DEFAULT_CONFIG(I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_STEREO),
    .gpio_cfg = { I2S_GPIO_UNUSED, (gpio_num_t)SPK_BCLK_PIN, (gpio_num_t)SPK_LRC_PIN,
                  (gpio_num_t)SPK_DIN_PIN, I2S_GPIO_UNUSED, {false, false, false} },
  };
  sc.clk_cfg.clk_src = I2S_CLK_SRC_APLL;
  if (i2s_channel_init_std_mode(tx, &sc) != ESP_OK) { sc.clk_cfg.clk_src = I2S_CLK_SRC_DEFAULT; i2s_channel_init_std_mode(tx, &sc); }
  i2s_channel_enable(tx);
}

void loop() {
  Serial.println("\n=== TETRIS EM 10 VARIANTES ===");
  for (int k = 0; k < NV; k++) {
    silence(1200);
    for (int b = 0; b <= k; b++) { digitalWrite(LED_PIN, HIGH); silence(130); digitalWrite(LED_PIN, LOW); silence(200); }
    Serial.printf("Variante %d: %s\n", k + 1, V[k].name);
    silence(500);
    digitalWrite(LED_PIN, HIGH);
    for (int i = 0; i < NM; i++) {
      int d = mel[i * 2 + 1];
      int ms = d > 0 ? WHOLE / d : WHOLE / -d * 3 / 2;
      note(mel[i * 2] * (float)(1 << V[k].octave), ms, V[k]);
    }
    digitalWrite(LED_PIN, LOW);
  }
  silence(4000);
}
