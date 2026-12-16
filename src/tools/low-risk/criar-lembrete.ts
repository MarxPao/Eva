import { z } from 'zod';
import { ToolDefinition } from '../../core/tools/types';
import { evaStore } from '../../core/memory/eva-store';

export const CriarLembreteSchema = z.object({
  texto: z.string().min(1, 'A descrição do lembrete é obrigatória').describe('Texto ou assunto do lembrete'),
  quando: z.string().min(1, 'O horário ou data é obrigatório').describe('Quando o lembrete deve disparar (ex: "daqui a 5 minutos", "às 15:00", "amanhã às 9h")'),
});

export type CriarLembreteParams = z.infer<typeof CriarLembreteSchema>;

export interface LembreteResult {
  id: string;
  texto: string;
  quando: string;
  status: 'agendado';
  criadoEm: string;
  disparoPrevisto: string | null;
}

export const criarLembreteTool: ToolDefinition<CriarLembreteParams, LembreteResult> = {
  name: 'criar_lembrete',
  description: 'Cria e persiste um lembrete com data/hora para o usuário, disparando aviso automático por voz quando chegar o horário.',
  sensitivity: 'low',
  requiresConfirmation: false,
  schema: CriarLembreteSchema,
  execute: async (params) => {
    const saved = evaStore.addReminder(params.texto, params.quando);
    return {
      id: saved.id,
      texto: saved.texto,
      quando: saved.quando,
      status: 'agendado',
      criadoEm: saved.criadoEm,
      disparoPrevisto: saved.triggerAtIso ?? null,
    };
  },
};
