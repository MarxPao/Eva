import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { EvaStore, parseReminderTime } from '../../src/core/memory/eva-store';

describe('parseReminderTime', () => {
  const base = new Date(2026, 10, 27, 14, 0, 0, 0);

  it('interpreta expressões relativas em segundos, minutos e horas', () => {
    expect(parseReminderTime('em 30 segundos', base)?.getTime()).toBe(base.getTime() + 30_000);
    expect(parseReminderTime('daqui a 5 minutos', base)?.getTime()).toBe(base.getTime() + 300_000);
    expect(parseReminderTime('daqui 2h', base)?.getTime()).toBe(base.getTime() + 7_200_000);
  });

  it('interpreta horários fixos hoje e amanhã', () => {
    const todayLater = parseReminderTime('às 18:30', base);
    expect(todayLater?.getDate()).toBe(27);
    expect(todayLater?.getHours()).toBe(18);
    expect(todayLater?.getMinutes()).toBe(30);

    const tomorrow = parseReminderTime('amanhã às 9h', base);
    expect(tomorrow?.getDate()).toBe(28);
    expect(tomorrow?.getHours()).toBe(9);
    expect(tomorrow?.getMinutes()).toBe(0);
  });

  const at = (y: number, m: number, d: number, h: number, min = 0) => new Date(y, m - 1, d, h, min).getTime();

  it('"amanhã" vale também quando o horário ainda não passou hoje', () => {
    const morning = new Date(2026, 10, 27, 8, 0); // sexta-feira
    expect(parseReminderTime('amanhã às 9h', morning)?.getTime()).toBe(at(2026, 11, 28, 9));
    expect(parseReminderTime('amanha às 9h', morning)?.getTime()).toBe(at(2026, 11, 28, 9));
    expect(parseReminderTime('depois de amanhã às 9h', morning)?.getTime()).toBe(at(2026, 11, 29, 9));
  });

  it('respeita o dia pedido em vez de usar o próximo horário', () => {
    expect(parseReminderTime('segunda às 18h', base)?.getTime()).toBe(at(2026, 11, 30, 18));
    expect(parseReminderTime('dia 5 às 18:30', base)?.getTime()).toBe(at(2026, 12, 5, 18, 30));
    expect(parseReminderTime('10/12 às 15h', base)?.getTime()).toBe(at(2026, 12, 10, 15));
    expect(parseReminderTime('2026-12-10 15:00', base)?.getTime()).toBe(at(2026, 12, 10, 15));
    expect(parseReminderTime('2026-12-10T15:00:00', base)?.getTime()).toBe(at(2026, 12, 10, 15));
    expect(parseReminderTime('2026-12-10T15:00:00Z', base)?.toISOString()).toBe('2026-12-10T15:00:00.000Z');
    expect(parseReminderTime('2026-11-01 15:00', base)).toBeNull(); // já passou
  });

  it('entende o período do dia e durações por extenso', () => {
    expect(parseReminderTime('às 9 da noite', base)?.getTime()).toBe(at(2026, 11, 27, 21));
    expect(parseReminderTime('amanhã às 3h da tarde', base)?.getTime()).toBe(at(2026, 11, 28, 15));
    expect(parseReminderTime('amanhã ao meio-dia', base)?.getTime()).toBe(at(2026, 11, 28, 12));
    expect(parseReminderTime('daqui a uma hora', base)?.getTime()).toBe(base.getTime() + 3_600_000);
    expect(parseReminderTime('daqui a meia hora', base)?.getTime()).toBe(base.getTime() + 1_800_000);
    expect(parseReminderTime('daqui a 2 dias', base)?.getTime()).toBe(at(2026, 11, 29, 14));
    expect(parseReminderTime('qualquer hora', base)).toBeNull();
    expect(parseReminderTime('9 da noite', base)?.getTime()).toBe(at(2026, 11, 27, 21));
  });

  it('o dia da semana de hoje vale para hoje se o horário ainda não passou', () => {
    expect(parseReminderTime('sexta às 18h', base)?.getTime()).toBe(at(2026, 11, 27, 18));
    expect(parseReminderTime('sexta que vem às 18h', base)?.getTime()).toBe(at(2026, 12, 4, 18));
    expect(parseReminderTime('sexta às 9h', base)?.getTime()).toBe(at(2026, 12, 4, 9));
  });
});

describe('EvaStore persistência, histórico e lembretes', () => {
  let tmpDir: string;
  let storeFile: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eva-store-'));
    storeFile = path.join(tmpDir, 'eva-store.json');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('persiste fatos, limita histórico a 20 mensagens e dispara lembretes vencidos', () => {
    const store = new EvaStore(storeFile);
    store.setFact('nome', 'Rafael');
    expect(store.getFactsPromptBlock()).toContain('- nome: Rafael');

    for (let i = 1; i <= 12; i++) {
      store.appendTurn(`pergunta ${i}`, `resposta ${i}`);
    }
    expect(store.getConversationHistory()).toHaveLength(20);
    expect(store.getConversationHistory()[0].content).toBe('pergunta 3');

    const now = new Date(2026, 10, 27, 15, 0, 0, 0);
    store.addReminder('Tirar o bolo do forno', 'em 1 minuto', now);

    // Antes do vencimento não dispara
    expect(store.checkDueReminders(new Date(now.getTime() + 30_000))).toHaveLength(0);

    // Após 65s dispara e muda status
    const due = store.checkDueReminders(new Date(now.getTime() + 65_000));
    expect(due).toHaveLength(1);
    expect(due[0].texto).toBe('Tirar o bolo do forno');
    expect(store.listReminders(false)).toHaveLength(0);

    // Recarrega do disco e confirma persistência
    store.close();
    const reloaded = new EvaStore(storeFile);
    expect(reloaded.getFacts().nome.value).toBe('Rafael');
    expect(reloaded.getConversationHistory()).toHaveLength(20);
    expect(reloaded.listReminders(true)[0].status).toBe('disparado');
    reloaded.close();
  });

  it('compacta blocos sem perda, busca via FTS5 local (sem acento) e expande mensagens originais', () => {
    const store = new EvaStore(storeFile);

    store.appendTurn('Qual pino usamos no amplificador MAX98357A do ESP32?', 'Ligamos o MAX98357A nos pinos DIN 33, BCLK 26 e LRC 27.');
    store.appendTurn('Qual a previsão de chuva para Juiz de Fora?', 'Previsão de 80% de chuva em Juiz de Fora amanhã.');
    store.appendTurn('Salva minha preferência de café sem açúcar.', 'Anotado, café sem açúcar.');
    store.appendTurn('Vamos falar de outro assunto agora.', 'Claro, o que você quer conversar?');
    store.appendTurn('Me conta uma piada curta.', 'Por que o computador foi ao médico? Porque pegou um vírus.');

    // Compacta mantendo só 2 mensagens recentes ativas
    const block = store.compactNow(2);
    expect(block).not.toBeNull();
    expect(block!.messageCount).toBe(8);
    expect(store.getConversationHistory()).toHaveLength(2);

    // Busca FTS5 local encontra conteúdo compactado mesmo sem acento ("previsao" -> "previsão")
    const resPin = store.searchMemory('pino MAX98357A');
    expect(resPin.messages.some((m) => m.content.includes('DIN 33'))).toBe(true);
    expect(resPin.blocks.some((b) => b.id === block!.id)).toBe(true);

    const resAccent = store.searchMemory('previsao Juiz de Fora');
    expect(resAccent.messages.some((m) => m.content.includes('80% de chuva'))).toBe(true);

    // Descompacta bloco e confirma recuperação 100% lossless
    const expanded = store.expandBlock(block!.id);
    expect(expanded.block?.id).toBe(block!.id);
    expect(expanded.messages).toHaveLength(8);
    expect(expanded.messages[1].content).toContain('DIN 33, BCLK 26 e LRC 27');

    // Bloco de prompt automático injeta resumo + trechos arquivados relevantes
    const promptBlock = store.getRelevantMemoryPromptBlock('qual era o pino do MAX98357A?');
    expect(promptBlock).toContain(`Bloco #${block!.id}`);
    expect(promptBlock).toContain('DIN 33');

    const stats = store.getMemoryStats();
    expect(stats.totalMessages).toBe(10);
    expect(stats.activeMessages).toBe(2);
    expect(stats.compactedMessages).toBe(8);
    expect(stats.totalBlocks).toBe(1);
    expect(stats.dbSizeBytes).toBeGreaterThan(0);

    store.close();
  });
});
