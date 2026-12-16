/*
 * EVA — VARREDURA DE FREQUÊNCIA DO ALTO-FALANTE (MAX98357A)
 * Toca senoides puras, do grave ao agudo, 2s cada, com 1s de silêncio entre elas.
 * Antes de cada tom o LED (GPIO 2) pisca N vezes = número do passo (1..13).
 * Anote o PRIMEIRO passo em que o som fica limpo (sem estouro/zumbido).
 *
 *  1=100Hz  2=150Hz  3=200Hz  4=250Hz  5=300Hz  6=400Hz  7=500Hz
 *  8=700Hz  9=1000Hz 10=1500Hz 11=2000Hz 12=3000Hz 13=5000Hz
 */
#include <Arduino.h>
#include "driver/i2s_std.h"
#include <math.h>

#define SPK_DIN_PIN  33
#define SPK_BCLK_PIN 26
#define SPK_LRC_PIN  27
#define LED_PIN      2
#define SAMPLE_RATE  44100
#define VOLUME       0.25f

static i2s_chan_handle_t tx = NULL;
static int16_t buf[256 * 2];
const int freqs[] = {100, 150, 200, 250, 300, 400, 500, 700, 1000, 1500, 2000, 3000, 5000};
const int N = sizeof(freqs) / sizeof(freqs[0]);

void out(int n) { size_t w; i2s_channel_write(tx, buf, n * 4, &w, portMAX_DELAY); }

void silence(int ms) {
  memset(buf, 0, sizeof(buf));
  for (int t = SAMPLE_RATE * ms / 1000; t > 0; t -= 256) out(t > 256 ? 256 : t);
}

void tone(float f, int ms) {
  int total = SAMPLE_RATE * ms / 1000, fade = SAMPLE_RATE / 50;  // 20ms rampas
  float ph = 0, step = 2 * M_PI * f / SAMPLE_RATE;
  for (int done = 0; done < total;) {
    int n = min(256, total - done);
    for (int i = 0; i < n; i++, done++) {
      float env = min(1.0f, min(done / (float)fade, (total - done) / (float)fade));
      int16_t s = (int16_t)(sinf(ph) * 32767 * VOLUME * env);
      ph += step; if (ph > 2 * M_PI) ph -= 2 * M_PI;
      buf[i * 2] = buf[i * 2 + 1] = s;
    }
    out(n);
  }
}

void setup() {
  Serial.begin(115200);
  pinMode(LED_PIN, OUTPUT);
  i2s_chan_config_t cc = I2S_CHANNEL_DEFAULT_CONFIG(I2S_NUM_0, I2S_ROLE_MASTER);
  cc.dma_desc_num = 8; cc.dma_frame_num = 256; cc.auto_clear = true;
  i2s_new_channel(&cc, &tx, NULL);
  i2s_std_config_t sc = {
    .clk_cfg = I2S_STD_CLK_DEFAULT_CONFIG(SAMPLE_RATE),
    .slot_cfg = I2S_STD_PHILIPS_SLOT_DEFAULT_CONFIG(I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_STEREO),
    .gpio_cfg = { I2S_GPIO_UNUSED, (gpio_num_t)SPK_BCLK_PIN, (gpio_num_t)SPK_LRC_PIN,
                  (gpio_num_t)SPK_DIN_PIN, I2S_GPIO_UNUSED, {false, false, false} },
  };
  sc.clk_cfg.clk_src = I2S_CLK_SRC_APLL;
  if (i2s_channel_init_std_mode(tx, &sc) != ESP_OK) {
    sc.clk_cfg.clk_src = I2S_CLK_SRC_DEFAULT;
    i2s_channel_init_std_mode(tx, &sc);
  }
  i2s_channel_enable(tx);
}

void loop() {
  Serial.println("\n=== VARREDURA DE FREQUENCIA ===");
  for (int k = 0; k < N; k++) {
    for (int b = 0; b <= k; b++) { digitalWrite(LED_PIN, HIGH); silence(120); digitalWrite(LED_PIN, LOW); silence(180); }
    Serial.printf("Passo %d: %d Hz\n", k + 1, freqs[k]);
    digitalWrite(LED_PIN, HIGH);
    tone(freqs[k], 2000);
    digitalWrite(LED_PIN, LOW);
    silence(1000);
  }
  silence(4000);
}
