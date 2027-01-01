import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const ROOT = path.join(__dirname, '..', '..');
const SKETCH_DIRS = ['.', 'eva_arduino'];

describe('Credenciais de Wi-Fi fora do firmware versionado', () => {
  for (const dir of SKETCH_DIRS) {
    const ino = fs.readFileSync(path.join(ROOT, dir, 'eva_arduino.ino'), 'utf8');

    it(`${dir}: o sketch não define SSID nem senha no código`, () => {
      // Booleano de propósito: uma falha não pode imprimir o valor no log.
      expect(/WIFI_(SSID|PASS)\w*\s*(=|\[|")/.test(ino)).toBe(false);
    });

    it(`${dir}: usa secrets.h e explica o que fazer quando ele falta`, () => {
      expect(/#if\s+__has_include\("secrets\.h"\)\s+#include "secrets\.h"\s+#else\s+#error ".*secrets\.example\.h.*"/.test(ino)).toBe(true);
    });

    it(`${dir}: traz um secrets.example.h com as duas credenciais`, () => {
      const example = fs.readFileSync(path.join(ROOT, dir, 'secrets.example.h'), 'utf8');
      expect(/WIFI_SSID = "EXEMPLO/.test(example)).toBe(true);
      expect(/WIFI_PASS = "EXEMPLO/.test(example)).toBe(true);
    });
  }

  it('o git ignora secrets.h em qualquer pasta', () => {
    const lines = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8').split(/\r?\n/);
    expect(lines).toContain('secrets.h');
  });
});
