import { afterAll, describe, expect, it } from 'vitest';
import path from 'path';
import { VoiceServer, sleep } from '../helpers/voice-server';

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
});
