import { z } from 'zod';
import { ToolDefinition } from '../../core/tools/types';
import { evaStore, parseReminderTime } from '../../core/memory/eva-store';

export const CriarLembreteSchema = z.object({
  texto: z.string().min(1, 'A descrição do lembrete é obrigatória').describe('Texto ou assunto do lembrete'),
  quando: z.string().min(1, 'O horário ou data é obrigatório').describe('Quando o lembrete deve disparar (ex: "daqui a 5 minutos", "às 15:00", "amanhã às 9h")'),
});

export type CriarLembreteParams = z.infer<typeof CriarLembreteSchema>;

export interface LembreteResult {
  sucesso: boolean;
  erro?: string;
  id?: string;
  texto?: string;
  quando?: string;
  status?: 'agendado';
  criadoEm?: string;
  disparoPrevisto?: string | null;
}

export const criarLembreteTool: ToolDefinition<CriarLembreteParams, LembreteResult> = {
  name: 'criar_lembrete',
  description: 'Cria e persiste um lembrete com data/hora para o usuário, disparando aviso automático por voz quando chegar o horário.',
  sensitivity: 'low',
  requiresConfirmation: false,
  schema: CriarLembreteSchema,
  execute: async (params) => {
    // Sem um horário futuro o lembrete nunca tocaria: melhor perguntar do que prometer.
    if (!parseReminderTime(params.quando)) {
      return {
        sucesso: false,
        erro: `Nada foi salvo: não entendi o horário "${params.quando}" ou ele já passou. Pergunte ao usuário o dia e o horário.`,
      };
    }
    const saved = evaStore.addReminder(params.texto, params.quando);
    return {
      sucesso: true,
      id: saved.id,
      texto: saved.texto,
      quando: saved.quando,
      status: 'agendado',
      criadoEm: saved.criadoEm,
      disparoPrevisto: saved.triggerAtIso ?? null,
    };
  },
};
