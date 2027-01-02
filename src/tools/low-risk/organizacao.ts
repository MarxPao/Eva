import { z } from 'zod';
import { ToolDefinition } from '../../core/tools/types';
import { lifeOsStore, parseDurationMs } from '../../core/memory/life-os-store';
import { parseClockPt } from '../../core/memory/pt-datetime';
import { pickSingleTarget } from '../ambiguity';

const unclearTime = (horario: string) => ({
  sucesso: false,
  erro: `Nada foi salvo: não entendi o horário "${horario}". Pergunte ao usuário o horário certo.`,
});

// =========================================================================
// 1. EVENTOS NA AGENDA
// =========================================================================
export const GerenciarEventosSchema = z.object({
  acao: z.enum(['criar', 'listar', 'remover']).default('criar').describe('Ação na agenda'),
  titulo: z.string().optional().describe('Título do evento (ex: "Dentista", "Reunião com equipe")'),
  data: z.string().optional().describe('Data (ex: "hoje", "amanhã", "sexta", "15/12", "2026-12-15")'),
  hora: z.string().optional().describe('Horário (ex: "14:30", "9h")'),
  local: z.string().optional().describe('Local do evento (opcional)'),
  notas: z.string().optional().describe('Observações (opcional)'),
});

export const gerenciarEventosTool: ToolDefinition<z.infer<typeof GerenciarEventosSchema>, any> = {
  name: 'gerenciar_eventos',
  description: 'Cria, lista ou remove eventos e compromissos na agenda local da EVA. Remover requer confirmação do usuário.',
  sensitivity: 'low',
  requiresConfirmation: (p) => p.acao === 'remover' && !!p.titulo,
  resolveTarget: (params) => {
    if (params.acao !== 'remover' || !params.titulo) return { params };
    const picked = pickSingleTarget(
      lifeOsStore.findEventCandidates(params.titulo, params.data),
      (e) => `${e.titulo} em ${e.data} às ${e.hora}`,
      'Evento não encontrado.'
    );
    return 'target' in picked ? { params: { ...params, titulo: picked.target.id } } : picked;
  },
  confirmationPrompt: (p) => {
    const e = lifeOsStore.findEventCandidates(p.titulo || '')[0];
    return e ? `Posso remover "${e.titulo}", do dia ${e.data.split('-').reverse().join('/')} às ${e.hora}, da sua agenda?` : 'Posso remover o evento?';
  },
  schema: GerenciarEventosSchema,
  execute: async (params) => {
    if (params.acao === 'listar') {
      const eventos = lifeOsStore.listEvents(params.data);
      return { total: eventos.length, eventos };
    }
    if (params.acao === 'remover') {
      if (!params.titulo) return { sucesso: false, erro: 'Informe o título do evento para remover.' };
      const ok = lifeOsStore.deleteEvent(params.titulo);
      return { sucesso: ok, mensagem: ok ? 'Evento removido da agenda.' : 'Evento não encontrado.' };
    }
    if (!params.titulo) return { sucesso: false, erro: 'Informe o título do evento.' };
    if (params.hora && !parseClockPt(params.hora, true)) return unclearTime(params.hora);
    const evento = lifeOsStore.addEvent({
      titulo: params.titulo,
      data: params.data || 'hoje',
      hora: params.hora || '09:00',
      local: params.local,
      notas: params.notas,
    });
    return { sucesso: true, evento };
  },
};

// =========================================================================
// 2. DESPERTADORES
// =========================================================================
export const GerenciarDespertadorSchema = z.object({
  acao: z.enum(['criar', 'listar', 'ativar', 'desativar', 'remover']).describe('Ação no despertador'),
  horario: z.string().optional().describe('Horário do despertador (ex: "07:00", "6h30")'),
  rotulo: z.string().optional().describe('Nome do despertador (ex: "Acordar", "Remédio")'),
  dias_semana: z.string().optional().describe('Recorrência (ex: "todos", "uteis", ou vazio para uma vez)'),
});

export const gerenciarDespertadorTool: ToolDefinition<z.infer<typeof GerenciarDespertadorSchema>, any> = {
  name: 'gerenciar_despertador',
  description: 'Marca, lista, ativa, desativa ou remove despertadores locais (com alerta falado automático).',
  sensitivity: 'low',
  requiresConfirmation: false,
  resolveTarget: (params) => {
    if (params.acao === 'listar' || params.acao === 'criar') return { params };
    const picked = pickSingleTarget(
      lifeOsStore.findAlarmCandidates(params.rotulo, params.horario),
      (a) => `${a.rotulo} das ${a.horario}`,
      'Despertador não encontrado.'
    );
    return 'target' in picked ? { params: { ...params, rotulo: picked.target.id } } : picked;
  },
  schema: GerenciarDespertadorSchema,
  execute: async (params) => {
    if (params.acao === 'listar') {
      const despertadores = lifeOsStore.listAlarms();
      return { total: despertadores.length, despertadores };
    }
    if (params.acao === 'criar') {
      if (!params.horario) return { sucesso: false, erro: 'Informe o horário do despertador.' };
      if (!parseClockPt(params.horario, true)) return unclearTime(params.horario);
      const alarm = lifeOsStore.addAlarm({
        horario: params.horario,
        rotulo: params.rotulo,
        diasSemana: params.dias_semana,
      });
      return { sucesso: true, despertador: alarm };
    }
    const alvo = params.rotulo || params.horario || '';
    if (params.acao === 'ativar' || params.acao === 'desativar') {
      const updated = lifeOsStore.toggleAlarm(alvo, params.acao === 'ativar');
      return updated
        ? { sucesso: true, despertador: updated }
        : { sucesso: false, erro: 'Despertador não encontrado.' };
    }
    const removed = lifeOsStore.deleteAlarm(alvo);
    return { sucesso: removed, mensagem: removed ? 'Despertador removido.' : 'Despertador não encontrado.' };
  },
};

// =========================================================================
// 3. CRONÔMETROS / TEMPORIZADORES
// =========================================================================
export const GerenciarCronometroSchema = z.object({
  acao: z.enum(['iniciar', 'listar', 'pausar', 'retomar', 'cancelar']).describe('Ação no cronômetro/temporizador'),
  duracao: z.string().optional().describe('Duração (ex: "5 minutos", "30 segundos", "1 hora e meia")'),
  rotulo: z.string().optional().describe('Nome do cronômetro (ex: "Macarrão", "Treino", "Pomodoro")'),
});

export const gerenciarCronometroTool: ToolDefinition<z.infer<typeof GerenciarCronometroSchema>, any> = {
  name: 'gerenciar_cronometro',
  description: 'Inicia, lista, pausa, retoma ou cancela cronômetros regressivos (temporizadores) com aviso sonoro ao finalizar.',
  sensitivity: 'low',
  requiresConfirmation: false,
  resolveTarget: (params) => {
    if (params.acao === 'listar' || params.acao === 'iniciar') return { params };
    const picked = pickSingleTarget(
      lifeOsStore.findTimerCandidates(params.rotulo),
      (t) => `${t.rotulo}, faltando ${Math.ceil(t.restanteMs / 1000)} segundos`,
      'Nenhum cronômetro ativo encontrado com esse nome.'
    );
    return 'target' in picked ? { params: { ...params, rotulo: picked.target.id } } : picked;
  },
  schema: GerenciarCronometroSchema,
  execute: async (params) => {
    if (params.acao === 'listar') {
      const cronometros = lifeOsStore.listTimers(false);
      return { total: cronometros.length, cronometros };
    }
    if (params.acao === 'iniciar') {
      const ms = parseDurationMs(params.duracao || '');
      if (ms < 1000) return { sucesso: false, erro: 'Informe uma duração válida (ex: "5 minutos" ou "30 segundos").' };
      const timer = lifeOsStore.startTimer(ms, params.rotulo || 'Cronômetro');
      return { sucesso: true, cronometro: timer };
    }
    const updated = lifeOsStore.controlTimer(params.rotulo, params.acao);
    return updated
      ? { sucesso: true, cronometro: updated }
      : { sucesso: false, erro: 'Nenhum cronômetro ativo encontrado.' };
  },
};

// =========================================================================
// 4. LISTA DE TAREFAS COM CHECK VERBAL
// =========================================================================
export const GerenciarTarefasSchema = z.object({
  acao: z.enum(['adicionar', 'listar', 'concluir', 'reabrir', 'remover']).describe('Ação na lista de tarefas'),
  titulo: z.string().optional().describe('Descrição da tarefa (ou parte dela para dar check verbal)'),
  prioridade: z.enum(['baixa', 'media', 'alta']).optional().describe('Prioridade da tarefa'),
  incluir_concluidas: z.boolean().optional().describe('Se true, lista também tarefas já concluídas'),
});

export const gerenciarTarefasTool: ToolDefinition<z.infer<typeof GerenciarTarefasSchema>, any> = {
  name: 'gerenciar_tarefas',
  description: 'Adiciona, lista, marca como feita (check verbal), reabre ou remove itens da lista de tarefas local.',
  sensitivity: 'low',
  requiresConfirmation: false,
  schema: GerenciarTarefasSchema,
  execute: async (params) => {
    if (params.acao === 'listar') {
      const tarefas = lifeOsStore.listTasks(params.incluir_concluidas ?? false);
      return { total: tarefas.length, tarefas };
    }
    if (!params.titulo) return { sucesso: false, erro: 'Informe o título da tarefa.' };
    if (params.acao === 'adicionar') {
      const task = lifeOsStore.addTask(params.titulo, params.prioridade ?? 'media');
      return { sucesso: true, tarefa: task };
    }
    if (params.acao === 'concluir' || params.acao === 'reabrir') {
      const updated = lifeOsStore.checkTask(params.titulo, params.acao === 'concluir');
      return updated
        ? { sucesso: true, tarefa: updated }
        : { sucesso: false, erro: `Não encontrei nenhuma tarefa parecida com "${params.titulo}".` };
    }
    const removed = lifeOsStore.deleteTask(params.titulo);
    return { sucesso: removed, mensagem: removed ? 'Tarefa removida.' : 'Tarefa não encontrada.' };
  },
};

// =========================================================================
// 5. LISTA DE COMPRAS
// =========================================================================
export const GerenciarComprasSchema = z.object({
  acao: z
    .enum(['adicionar', 'listar', 'marcar_comprado', 'desmarcar', 'limpar_comprados', 'remover'])
    .describe('Ação na lista de compras'),
  item: z.string().optional().describe('Nome do item (ex: "Leite", "Arroz")'),
  itens: z.array(z.string()).optional().describe('Lista de vários itens de uma vez (ex: ["leite", "pão", "café"])'),
  quantidade: z.string().optional().describe('Quantidade (ex: "2L", "1kg", "3 unidades")'),
  categoria: z.string().optional().describe('Categoria (ex: "Mercado", "Hortifruti", "Limpeza")'),
});

export const gerenciarComprasTool: ToolDefinition<z.infer<typeof GerenciarComprasSchema>, any> = {
  name: 'gerenciar_compras',
  description: 'Gerencia a lista de compras local: adiciona um ou vários itens, lista pendências, marca itens como comprados por voz ou limpa comprados.',
  sensitivity: 'low',
  requiresConfirmation: false,
  schema: GerenciarComprasSchema,
  execute: async (params) => {
    if (params.acao === 'listar') {
      const itens = lifeOsStore.listShoppingItems(false);
      return { totalPendentes: itens.length, itens };
    }
    if (params.acao === 'limpar_comprados') {
      const removidos = lifeOsStore.clearBoughtShoppingItems();
      return { sucesso: true, removidos };
    }
    if (params.acao === 'adicionar') {
      const list = Array.isArray(params.itens) && params.itens.length > 0
        ? params.itens
        : (params.item ? params.item.split(/\s*,\s*|\s+e\s+/i).filter(Boolean) : []);
      if (list.length === 0) return { sucesso: false, erro: 'Informe qual item adicionar na lista de compras.' };
      const added = list.map((name) =>
        lifeOsStore.addShoppingItem(name, list.length === 1 ? (params.quantidade || '1') : '1', params.categoria || 'Mercado')
      );
      return { sucesso: true, adicionados: added };
    }
    const alvo = params.item || params.itens?.[0] || '';
    if (!alvo) return { sucesso: false, erro: 'Informe o nome do item.' };
    if (params.acao === 'marcar_comprado' || params.acao === 'desmarcar') {
      const updated = lifeOsStore.toggleShoppingItem(alvo, params.acao === 'marcar_comprado');
      return updated
        ? { sucesso: true, item: updated }
        : { sucesso: false, erro: `Item "${alvo}" não encontrado na lista de compras.` };
    }
    const removed = lifeOsStore.deleteShoppingItem(alvo);
    return { sucesso: removed, mensagem: removed ? 'Item removido da lista de compras.' : 'Item não encontrado.' };
  },
};

// =========================================================================
// 6. CONTAS & BOLETOS
// =========================================================================
export const GerenciarContasSchema = z.object({
  acao: z.enum(['adicionar', 'listar', 'pagar', 'resumo', 'remover']).describe('Ação no módulo de contas e boletos'),
  nome: z.string().optional().describe('Nome da conta ou boleto (ex: "Conta de Luz", "Internet", "Aluguel")'),
  valor: z.number().nonnegative().optional().describe('Valor em reais (ex: 185.50)'),
  vencimento: z.string().optional().describe('Data de vencimento (ex: "dia 10", "15/12", "amanhã", "2026-12-10")'),
  recorrente: z.boolean().optional().describe('Se true, cria automaticamente o próximo mês ao marcar como paga'),
  incluir_pagas: z.boolean().optional().describe('Se true, lista também contas já pagas'),
});

export const gerenciarContasTool: ToolDefinition<z.infer<typeof GerenciarContasSchema>, any> = {
  name: 'gerenciar_contas',
  description: 'Cadastra, lista, resume valores pendentes/vencidos, marca como paga por voz ou remove contas e boletos locais. Remover requer confirmação do usuário.',
  sensitivity: 'low',
  requiresConfirmation: (p) => p.acao === 'remover' && !!p.nome,
  resolveTarget: (params) => {
    if ((params.acao !== 'remover' && params.acao !== 'pagar') || !params.nome) return { params };
    const picked = pickSingleTarget(
      lifeOsStore.findBillCandidates(params.nome, params.vencimento),
      (b) => `${b.nome} com vencimento em ${b.vencimento}`,
      'Conta não encontrada.'
    );
    return 'target' in picked ? { params: { ...params, nome: picked.target.id } } : picked;
  },
  confirmationPrompt: (p) => {
    const b = lifeOsStore.findBillCandidates(p.nome || '')[0];
    return b ? `Posso remover a conta "${b.nome}", com vencimento em ${b.vencimento.split('-').reverse().join('/')}?` : 'Posso remover a conta?';
  },
  schema: GerenciarContasSchema,
  execute: async (params) => {
    if (params.acao === 'resumo' || params.acao === 'listar') {
      const contas = lifeOsStore.listBills(params.incluir_pagas ?? false);
      const pendentes = contas.filter((b) => !b.pago);
      const totalPendente = Number(pendentes.reduce((acc, b) => acc + b.valor, 0).toFixed(2));
      const vencidas = pendentes.filter((b) => b.statusCalculado === 'vencido');
      const proximas = pendentes.filter((b) => b.statusCalculado === 'vence_hoje' || b.statusCalculado === 'proximo');
      return {
        totalPendentes: pendentes.length,
        totalValorReais: totalPendente,
        vencidasCount: vencidas.length,
        proximasCount: proximas.length,
        contas,
      };
    }
    if (params.acao === 'adicionar') {
      if (!params.nome) return { sucesso: false, erro: 'Informe o nome da conta ou boleto.' };
      const bill = lifeOsStore.addBill({
        nome: params.nome,
        valor: params.valor ?? 0,
        vencimento: params.vencimento || 'amanhã',
        recorrente: !!params.recorrente,
      });
      return { sucesso: true, conta: bill };
    }
    if (!params.nome) return { sucesso: false, erro: 'Informe qual conta ou boleto.' };
    if (params.acao === 'pagar') {
      const result = lifeOsStore.payBill(params.nome);
      return result
        ? { sucesso: true, contaPaga: result.paid, proximoMesGerado: result.nextRecurring || null }
        : { sucesso: false, erro: 'Não encontrei conta pendente com esse nome.' };
    }
    const removed = lifeOsStore.deleteBill(params.nome);
    return { sucesso: removed, mensagem: removed ? 'Conta removida.' : 'Conta não encontrada.' };
  },
};
