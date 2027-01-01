import { z } from 'zod';
import { ToolDefinition } from '../../core/tools/types';
import { evaStore } from '../../core/memory/eva-store';

export const SalvarMemoriaSchema = z.object({
  chave: z.string().min(1, 'A chave é obrigatória').describe('Nome do fato ou preferência (ex: "nome_usuario", "cidade_padrao", "cafe_preferido")'),
  valor: z.string().min(1, 'O valor é obrigatório').describe('Informação a lembrar sobre o usuário'),
});

export type SalvarMemoriaParams = z.infer<typeof SalvarMemoriaSchema>;

const findSavedFact = (key: string): string | undefined => evaStore.getFacts()[key.trim()]?.value;

export const salvarMemoriaTool: ToolDefinition<SalvarMemoriaParams, any> = {
  name: 'salvar_memoria',
  description: 'Salva um fato, preferência ou informação importante sobre o usuário na memória persistente da EVA para lembrar em conversas futuras. Trocar um valor já salvo requer confirmação do usuário.',
  sensitivity: 'low',
  requiresConfirmation: (p) => {
    const saved = findSavedFact(p.chave);
    return saved !== undefined && saved !== p.valor.trim();
  },
  confirmationPrompt: (p) =>
    `Eu já tinha guardado ${p.chave.trim().replace(/_/g, ' ')} como "${findSavedFact(p.chave)}". Posso trocar para "${p.valor.trim()}"?`,
  schema: SalvarMemoriaSchema,
  execute: async (params) => {
    const saved = evaStore.setFact(params.chave, params.valor);
    return {
      sucesso: true,
      chave: params.chave.trim(),
      valor: saved.value,
      atualizadoEm: saved.updatedAt,
    };
  },
};

export const ListarLembretesSchema = z.object({
  incluirDisparados: z.boolean().optional().describe('Se true, inclui lembretes já disparados/concluídos'),
});

export type ListarLembretesParams = z.infer<typeof ListarLembretesSchema>;

export const listarLembretesTool: ToolDefinition<ListarLembretesParams, any> = {
  name: 'listar_lembretes',
  description: 'Lista os lembretes agendados (ou já disparados) salvos na memória da EVA.',
  sensitivity: 'low',
  requiresConfirmation: false,
  schema: ListarLembretesSchema,
  execute: async (params) => {
    const lembretes = evaStore.listReminders(!!params.incluirDisparados);
    return {
      total: lembretes.length,
      lembretes,
    };
  },
};

export const BuscarMemoriaSchema = z.object({
  consulta: z.string().min(2, 'Informe o termo de busca').describe('Palavras-chave ou assunto para buscar na memória local compactada e arquivada (ex: "ESP32 pinos", "Juiz de Fora", "café")'),
  limite: z.number().int().min(1).max(10).optional().describe('Número máximo de resultados (padrão 5)'),
});

export type BuscarMemoriaParams = z.infer<typeof BuscarMemoriaSchema>;

export const buscarMemoriaTool: ToolDefinition<BuscarMemoriaParams, any> = {
  name: 'buscar_memoria',
  description: 'Pesquisa instantaneamente (SQLite FTS5 local) em todo o histórico arquivado e blocos compactados de conversas anteriores da EVA.',
  sensitivity: 'low',
  requiresConfirmation: false,
  schema: BuscarMemoriaSchema,
  execute: async (params) => {
    const res = evaStore.searchMemory(params.consulta, params.limite ?? 5, false);
    return {
      consulta: res.query,
      tempoMs: res.elapsedMs,
      blocosEncontrados: res.blocks.map((b) => ({
        blocoId: b.id,
        mensagens: b.messageCount,
        topicos: b.topics,
        resumo: b.summary,
        data: b.createdAt,
      })),
      mensagensEncontradas: res.messages.map((m) => ({
        id: m.id,
        blocoId: m.blockId,
        papel: m.role,
        conteudo: m.content,
        data: m.createdAt,
      })),
    };
  },
};

export const ExpandirMemoriaSchema = z.object({
  bloco_id: z.number().int().min(1).describe('ID do bloco compactado para ler as mensagens originais completas sem perda'),
});

export type ExpandirMemoriaParams = z.infer<typeof ExpandirMemoriaSchema>;

export const expandirMemoriaTool: ToolDefinition<ExpandirMemoriaParams, any> = {
  name: 'expandir_memoria',
  description: 'Descompacta e retorna as mensagens originais exatas de um bloco de memória compactado (use quando precisar de detalhes exatos de uma conversa antiga).',
  sensitivity: 'low',
  requiresConfirmation: false,
  schema: ExpandirMemoriaSchema,
  execute: async (params) => {
    const expanded = evaStore.expandBlock(params.bloco_id);
    if (!expanded.block) {
      return { encontrado: false, erro: `Bloco #${params.bloco_id} não encontrado.` };
    }
    return {
      encontrado: true,
      bloco: {
        id: expanded.block.id,
        topicos: expanded.block.topics,
        resumo: expanded.block.summary,
      },
      mensagensOriginais: expanded.messages.map((m) => ({
        id: m.id,
        papel: m.role,
        conteudo: m.content,
        data: m.createdAt,
      })),
    };
  },
};

export const CompactarMemoriaSchema = z.object({
  manter_recentes: z.number().int().min(0).max(20).optional().describe('Quantas mensagens recentes manter na janela ativa (padrão 6)'),
});

export type CompactarMemoriaParams = z.infer<typeof CompactarMemoriaSchema>;

export const compactarMemoriaTool: ToolDefinition<CompactarMemoriaParams, any> = {
  name: 'compactar_memoria',
  description: 'Compacta imediatamente as mensagens mais antigas da janela ativa em um bloco resumido local (sem perder o texto original no SQLite).',
  sensitivity: 'low',
  requiresConfirmation: false,
  schema: CompactarMemoriaSchema,
  execute: async (params) => {
    const block = evaStore.compactNow(params.manter_recentes ?? 6);
    const stats = evaStore.getMemoryStats();
    if (!block) {
      return {
        compactado: false,
        mensagem: 'Ainda não há mensagens antigas suficientes na janela ativa para compactar.',
        stats,
      };
    }
    return {
      compactado: true,
      blocoId: block.id,
      mensagensCompactadas: block.messageCount,
      tokensOriginais: block.originalTokens,
      tokensResumo: block.summaryTokens,
      resumo: block.summary,
      stats,
    };
  },
};
