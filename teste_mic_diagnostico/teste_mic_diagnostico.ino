/*
 * ============================================================================
 * EVA — TESTE DIAGNÓSTICO DE MICROFONE I2S (ESP32)
 * ============================================================================
 * Placa: ESP32 DevKit (ESP-WROOM-32) / ESP32-S3
 * Microfone: MEMS I2S (MS3625 / INMP441 / ICS-43434)
 * ============================================================================
 */

#include <Arduino.h>
#include <ESP_I2S.h>
#include <math.h>

#define I2S_SD_PIN    32
#define I2S_WS_PIN    25
#define I2S_SCK_PIN   14
#define SAMPLE_RATE   16000
#define BUFFER_PAIRS  256

I2SClass i2sMic(I2S_NUM_0);
// Buffer para captura estéreo (Left + Right intercalados)
int32_t rawBuffer[BUFFER_PAIRS * 2];

#if CONFIG_IDF_TARGET_ESP32S3
#define LOG_PRINTLN(x) do { Serial.println(x); Serial0.println(x); } while(0)
#define LOG_PRINTF(...) do { Serial.printf(__VA_ARGS__); Serial0.printf(__VA_ARGS__); } while(0)
#else
#define LOG_PRINTLN(x) Serial.println(x)
#define LOG_PRINTF(...) Serial.printf(__VA_ARGS__)
#endif

void initI2S() {
  i2sMic.setPins(I2S_SCK_PIN, I2S_WS_PIN, -1, I2S_SD_PIN);
  if (!i2sMic.begin(I2S_MODE_STD, SAMPLE_RATE, I2S_DATA_BIT_WIDTH_32BIT, I2S_SLOT_MODE_STEREO)) {
    LOG_PRINTF("[ERRO] Falha ao inicializar I2S (err=%d)\n", i2sMic.lastError());
    return;
  }

  LOG_PRINTLN(">> Driver I2S inicializado com sucesso.");
}

void setup() {
  Serial.begin(115200);
#if CONFIG_IDF_TARGET_ESP32S3
  Serial0.begin(115200);
#endif
  delay(1200);

  LOG_PRINTLN("\n\n==================================================");
  LOG_PRINTLN("      DIAGNÓSTICO DE MICROFONE I2S — ESP32        ");
  LOG_PRINTLN("==================================================");
  LOG_PRINTF("Pinos: SD=GPIO%d | WS=GPIO%d | SCK=GPIO%d\n", I2S_SD_PIN, I2S_WS_PIN, I2S_SCK_PIN);
  LOG_PRINTLN("--------------------------------------------------");

  initI2S();
  LOG_PRINTLN("Aguardando sinal de áudio... Fale perto do mic ou estale os dedos!\n");
}

void loop() {
  size_t bytesRead = i2sMic.readBytes((char*)rawBuffer, sizeof(rawBuffer));

  if (bytesRead == 0) {
    delay(100);
    return;
  }

  size_t pairs = (bytesRead / sizeof(int32_t)) / 2;
  double sumL = 0, sumR = 0;
  int nonZeroCount = 0;

  for (size_t i = 0; i < pairs; i++) {
    int32_t sampleL = rawBuffer[i * 2]     >> 14;
    int32_t sampleR = rawBuffer[i * 2 + 1] >> 14;

    sumL += sampleL;
    sumR += sampleR;

    if (rawBuffer[i * 2] != 0 || rawBuffer[i * 2 + 1] != 0) {
      nonZeroCount++;
    }
  }

  double meanL = sumL / pairs;
  double meanR = sumR / pairs;

  double sqDiffL = 0, sqDiffR = 0;
  for (size_t i = 0; i < pairs; i++) {
    double acL = (rawBuffer[i * 2]     >> 14) - meanL;
    double acR = (rawBuffer[i * 2 + 1] >> 14) - meanR;
    sqDiffL += acL * acL;
    sqDiffR += acR * acR;
  }

  float rmsL = sqrt(sqDiffL / pairs);
  float rmsR = sqrt(sqDiffR / pairs);

  static unsigned long lastPrint = 0;
  if (millis() - lastPrint >= 300) {
    lastPrint = millis();

    if (nonZeroCount == 0) {
      LOG_PRINTLN("[SILÊNCIO TOTAL - 0.0] Todos os bits lidos são ZERO.");
      LOG_PRINTF("  -> Verifique: Pino SD no GPIO %d, VDD em 3.3V e GND.\n", I2S_SD_PIN);
    } 
    else if (rmsL > 3.0 && rmsR < 2.0) {
      LOG_PRINTF("✅ [CANAL ESQUERDO ATIVO] RMS: %.1f | (L/R no GND OK!)\n", rmsL);
    } 
    else if (rmsR > 3.0 && rmsL < 2.0) {
      LOG_PRINTF("⚠️ [CANAL DIREITO ATIVO] RMS: %.1f | (L/R em 3.3V/solto! Ligue L/R no GND).\n", rmsR);
    } 
    else {
      LOG_PRINTF("[SINAL DETECTADO] RMS Left: %.1f | RMS Right: %.1f\n", rmsL, rmsR);
    }
  }
}
