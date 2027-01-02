import { afterAll, describe, expect, it } from 'vitest';
import path from 'path';
import { VoiceServer, sleep, waitFor } from '../helpers/voice-server';

const eva = new VoiceServer();
afterAll(() => eva.dispose());
const env = { EVA_STORE_PATH: path.join(eva.dir, 'teste.db'), TZ: 'UTC' };

describe('Alarmes no servidor real', () => {
  it('usa o horário de Brasília mesmo com o computador em outro fuso', async () => {
    await eva.start(env);
    const { alarm } = (await eva.post('/api/life/alarms', { horario: '07:00' })).body;
    expect(alarm.proximoDisparoIso).toMatch(/T10:00:00/);

    await eva.kill();
    await eva.start({ ...env, EVA_TIMEZONE: 'America/Manaus' });
    const other = (await eva.post('/api/life/alarms', { horario: '07:00' })).body.alarm;
    expect(other.proximoDisparoIso).toMatch(/T11:00:00/);
  }, 20_000);

  it('o que venceu com a Eva desligada é avisado quando alguém pode ouvir, uma vez só', async () => {
    await eva.kill();
    await eva.start(env);
    await eva.post('/api/life/timers', { duracaoMs: 1_000, rotulo: 'Bolo' });
    eva.setMode({ llmTool: { name: 'criar_lembrete', args: { texto: 'regar as plantas', quando: 'em 1 segundo' } } });
    await eva.post('/api/chat', { message: 'Cria um lembrete' });
    await eva.kill();
    await sleep(1_200);

    await eva.start(env);
    await sleep(2_500); // passa por uma verificação de cada tipo sem ninguém ouvindo
    await eva.openPage();
    await waitFor(() => eva.spoken().length >= 2, 'os dois avisos', 8_000);
    expect(eva.spoken().sort()).toEqual(['MP3:Lembrete: regar as plantas.', 'MP3:O cronômetro terminou: Bolo.']);

    await eva.kill();
    eva.events.length = 0;
    await eva.start(env);
    await eva.openPage();
    await sleep(2_500);
    expect(eva.spoken()).toEqual([]);
  }, 30_000);
});

