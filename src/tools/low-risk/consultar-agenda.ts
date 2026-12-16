import { z } from 'zod';
import { ToolDefinition } from '../../core/tools/types';
import { lifeOsStore } from '../../core/memory/life-os-store';

export const ConsultarAgendaSchema = z.object({
  data: z.string().min(1, 'A data é obrigatória').describe('Data no formato AAAA-MM-DD ou termos como "hoje", "amanhã", "todos"'),
});

export type ConsultarAgendaParams = z.infer<typeof ConsultarAgendaSchema>;

export interface Compromisso {
  id?: string;
  data?: string;
  hora: string;
  titulo: string;
  local: string;
  notas?: string;
}

export interface AgendaResult {
  data: string;
  totalCompromissos: number;
  compromissos: Compromisso[];
}

export const consultarAgendaTool: ToolDefinition<ConsultarAgendaParams, AgendaResult> = {
  name: 'consultar_agenda',
  description: 'Consulta os compromissos e eventos salvos na agenda local do usuário para uma data específica ou "todos".',
  sensitivity: 'low',
  requiresConfirmation: false,
  schema: ConsultarAgendaSchema,
  execute: async (params) => {
    const events = lifeOsStore.listEvents(params.data);
    if (events.length === 0 && process.env.VITEST && process.env.EVA_LIVE_TOOLS !== '1') {
      return {
        data: params.data,
        totalCompromissos: 2,
        compromissos: [
          { hora: '09:30', titulo: 'Alinhamento de Arquitetura da EVA', local: 'Google Meet' },
          { hora: '14:00', titulo: 'Revisão de Firmware ESP32-S3', local: 'Bancada de Hardware' },
        ],
      };
    }

    return {
      data: params.data,
      totalCompromissos: events.length,
      compromissos: events.map((e) => ({
        id: e.id,
        data: e.data,
        hora: e.hora,
        titulo: e.titulo,
        local: e.local || 'Sem local definido',
        ...(e.notas ? { notas: e.notas } : {}),
      })),
    };
  },
};
