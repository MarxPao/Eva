import { FallbackOrchestrator } from '../providers/fallback-orchestrator';
import { LLMProvider, ChatMessage } from '../providers/types';
import { ToolRegistry } from '../tools/tool-registry';
import { ToolExecutor } from '../tools/tool-executor';
import { ToolExecutionContext, ToolExecutionResult } from '../tools/types';
import { CostTracker } from '../instrumentation/cost-tracker';
import { EVA_SYSTEM_PROMPT, getEvaSystemPrompt, getDynamicTemporalContext } from './system-prompt';
import { cleanVoiceResponse } from './clean-response';
import { SentenceAccumulator } from './sentence-stream';
import { AgentRunOptions, AgentRunResult, AgentStepEvent } from './types';
import { InteractionTelemetry } from '../../domain/types';

export interface AgentEngineConfig {
  llmOrchestrator: FallbackOrchestrator<LLMProvider>;
  registry: ToolRegistry;
  executor: ToolExecutor;
  costTracker?: CostTracker;
  systemPrompt?: string;
}

/**
 * Seleciona dinamicamente apenas as ferramentas relevantes ao pedido do usuário.
 * Evita enviar todos os ~22 schemas JSON (~4.000 tokens) em turnos simples,
 * reduzindo drasticamente o consumo de TPM no Groq e a latência do 1º token.
 */
function selectToolsForPrompt(
  userInput: string,
  allTools: ReturnType<ToolRegistry['getFunctionDefinitions']>
): ReturnType<ToolRegistry['getFunctionDefinitions']> {
  if (allTools.length <= 4) return allTools;

  const norm = userInput
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

  const selectedNames = new Set<string>();

  const buckets: Array<{ pattern: RegExp; tools: string[] }> = [
    {
      pattern: /\b(clima|tempo|chuva|chover|sol|temperatura|graus|previsao|calor|frio|umidade)\b/,
      tools: ['consultar_clima'],
    },
    {
      pattern: /\b(toca|tocar|toque|toquem|bota|botar|coloca|colocar|coloque|poe|ponha|ouvir|escutar|musica|musicas|cancao|faixa|banda|artista|album|som|youtube|yotube|iutube|spotify|video|podcast|playlist|fila|favorito|favorita|favoritar|radio|autoplay|pausa|pausar|parar|stop|retomar|continuar|pular|proxima|anterior|voltar|volume|aumentar|baixar|mutar)\b/,
      tools: ['tocar_youtube', 'buscar_youtube', 'controlar_midia'],
    },
    {
      pattern: /\b(liga|ligar|ligue|ligacao|ligacoes|chama|chamar|chamada|disca|discar|telefonar|telefone|celular|numero|contato|contatos|whatsapp|zap|zapzap)\b/,
      tools: ['gerenciar_contatos', 'realizar_ligacao'],
    },
    {
      pattern: /\b(comprar|compre|pedido|pedir|peca|ifood|mercado livre|mercadolivre|amazon|shopee|magalu|magazine|carrefour|delivery|entrega|pizza|hamburguer|lanche|sushi|acai|marmita|restaurante|carrinho|loja|app)\b/,
      tools: ['acionar_compra_app', 'gerenciar_compras'],
    },
    {
      pattern: /\b(agenda|evento|eventos|compromisso|compromissos|reuniao|consulta|calendario|marcar|agendar|lembrete|lembretes|lembrar|lembra)\b/,
      tools: ['consultar_agenda', 'gerenciar_eventos', 'criar_lembrete', 'listar_lembretes'],
    },
    {
      pattern: /\b(despertador|despertadores|alarme|alarmes|acordar|despertar)\b/,
      tools: ['gerenciar_despertador'],
    },
    {
      pattern: /\b(cronometro|timer|temporizador|contagem|minuto|minutos|segundo|segundos)\b/,
      tools: ['gerenciar_cronometro'],
    },
    {
      pattern: /\b(tarefa|tarefas|afazer|afazeres|concluir|concluida|feito|feita|checklist|pendente|pendentes)\b/,
      tools: ['gerenciar_tarefas'],
    },
    {
      pattern: /\b(compra|compras|mercado|supermercado|lista|comprar|item|itens|leite|pao|arroz|feijao|cafe|acucar)\b/,
      tools: ['gerenciar_compras'],
    },
    {
      pattern: /\b(conta|contas|boleto|boletos|pagar|pagamento|vencimento|fatura|agua|luz|internet|aluguel|reais)\b/,
      tools: ['gerenciar_contas'],
    },
    {
      pattern: /\b(ligar|desligar|acender|apagar|luz|luzes|lampada|ar|condicionado|ventilador|tv|televisao|tomada|porta|fechadura|destrancar|abrir|trancar|casa|quarto|sala|cozinha)\b/,
      tools: ['ligar_dispositivo', 'desligar_dispositivo', 'destrancar_fechadura'],
    },
    {
      pattern: /\b(memoria|lembra|lembrar|esquecer|salvar|guarda|guardar|meu nome|eu gosto|eu moro|prefiro|preferencia|compactar|bloco|historico|conversamos|falamos)\b/,
      tools: ['salvar_memoria', 'buscar_memoria', 'expandir_memoria', 'compactar_memoria'],
    },
    {
      pattern: /\b(pesquisa|pesquisar|busca|buscar|procura|procurar|google|internet|noticia|noticias|cotacao|dolar|bitcoin|preco|quem e|o que e|quando foi|placar|jogo|resultado|horas|horario|data|que dia)\b/,
      tools: ['buscar_na_web', 'consultar_data_hora'],
    },
  ];

  for (const bucket of buckets) {
    if (bucket.pattern.test(norm)) {
      for (const name of bucket.tools) {
        selectedNames.add(name);
      }
    }
  }

  if (selectedNames.size === 0) return [];
  return allTools.filter((t) => selectedNames.has(t.function.name));
}

const MAX_TURN_DURATION_MS = 45_000;

/** Espera a promessa só até o prazo, mesmo que ela ignore o cancelamento e nunca termine. */
function untilDeadline<T>(promise: Promise<T>, deadline: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onDeadline = () => reject(deadline.reason);
    if (deadline.aborted) onDeadline();
    deadline.addEventListener('abort', onDeadline, { once: true });
    promise.then(resolve, reject).finally(() => deadline.removeEventListener('abort', onDeadline));
  });
}

function buildFailureNotice(error: unknown, toolExecutions: ToolExecutionResult[]): string {
  const last = toolExecutions.at(-1);
  const lastSucceeded = last?.status === 'success' && (last.data as any)?.sucesso !== false;
  if (lastSucceeded) {
    return 'A ação foi executada, mas não consegui terminar a resposta. Confira o resultado antes de pedir de novo.';
  }
  if ((error as any)?.name === 'TimeoutError') {
    return 'Demorei demais para responder. Pode tentar de novo?';
  }
  if (/\b429\b|rate[_ ]?limit|quota|too many requests/i.test(String((error as any)?.message || error))) {
    return 'Não consegui responder porque atingi o limite de uso do serviço. Tente de novo daqui a pouco.';
  }
  return 'Desculpe, não consegui responder agora. Pode tentar de novo?';
}

export class AgentEngine {
  private readonly llmOrchestrator: FallbackOrchestrator<LLMProvider>;
  private readonly registry: ToolRegistry;
  private readonly executor: ToolExecutor;
  private readonly costTracker: CostTracker;
  private readonly systemPrompt: string;

  constructor(config: AgentEngineConfig) {
    this.llmOrchestrator = config.llmOrchestrator;
    this.registry = config.registry;
    this.executor = config.executor;
    this.costTracker = config.costTracker ?? new CostTracker();
    this.systemPrompt = config.systemPrompt ?? EVA_SYSTEM_PROMPT;
  }

  /**
   * Executa uma interação completa do usuário no loop de raciocínio da EVA.
   */
  public async run(
    userInput: string,
    history: ChatMessage[] = [],
    options: AgentRunOptions = {}
  ): Promise<AgentRunResult> {
    const deadline = new AbortController();
    const timer = setTimeout(
      () => deadline.abort(new DOMException('Prazo da resposta esgotado', 'TimeoutError')),
      options.maxDurationMs ?? MAX_TURN_DURATION_MS
    );
    try {
      return await this.runUntil(deadline.signal, userInput, history, options);
    } finally {
      clearTimeout(timer);
    }
  }

  private async runUntil(
    deadline: AbortSignal,
    userInput: string,
    history: ChatMessage[],
    options: AgentRunOptions
  ): Promise<AgentRunResult> {
    const startTime = Date.now();
    const signal = options.abortSignal ? AbortSignal.any([options.abortSignal, deadline]) : deadline;
    const interactionId = options.interactionId || `int_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const maxTurns = options.maxTurns ?? 5;

    const context: ToolExecutionContext = {
      interactionId,
      userId: options.userId,
      confirmed: options.confirmed,
      timestamp: new Date(),
    };

    // Monta o histórico de mensagens iniciando com o System Prompt da EVA
    const messages: ChatMessage[] = [];
    if (!history.some((m) => m.role === 'system')) {
      const activePrompt = this.systemPrompt === EVA_SYSTEM_PROMPT
        ? getEvaSystemPrompt(userInput)
        : `${this.systemPrompt}\n\n${getDynamicTemporalContext()}`;
      messages.push({ role: 'system', content: activePrompt });
    }
    messages.push(...history);
    messages.push({ role: 'user', content: userInput });

    const toolExecutions: ToolExecutionResult[] = [];
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let fallbackTriggered = false;
    let lastProviderUsed = this.llmOrchestrator.getPrimary().name;
    let textResponse = '';
    let requiresConfirmation = false;
    let pendingConfirmation: AgentRunResult['pendingConfirmation'];

    const notify = (event: Omit<AgentStepEvent, 'timestamp'>) => {
      options.onStep?.({ ...event, timestamp: new Date() });
    };

    // Se há uma ação pendente que acabou de ser confirmada, executa o atuador físico
    if (options.confirmed && options.pendingConfirmation) {
      const pending = options.pendingConfirmation;
      notify({
        type: 'tool_call_start',
        toolName: pending.toolName,
        params: pending.parameters,
      });

      const execResult = await this.executor.execute(
        pending.toolName,
        pending.parameters,
        { ...context, confirmed: true }
      );

      toolExecutions.push(execResult);

      notify({
        type: 'tool_call_finish',
        toolName: pending.toolName,
        result: execResult.data ?? execResult.error,
      });

      // Injecao segura de contexto de execucao fisica para que o LLM sintetize a voz
      messages.push({
        role: 'system',
        content: execResult.status === 'success'
          ? `[EVENTO DE SISTEMA]: A ação sensível '${pending.toolName}' foi expressamente confirmada e executada com resultado: ${JSON.stringify(execResult.data)}. Responda em linguagem falada concisa e amigável, de acordo com esse resultado.`
          : `[EVENTO DE SISTEMA]: O usuário confirmou a ação '${pending.toolName}', mas ela FALHOU: ${execResult.error}. Diga que não foi possível concluir, em linguagem falada concisa.`,
      });

      // O "sim" valeu para esta ação; qualquer outra que o modelo pedir precisa de nova confirmação
      context.confirmed = false;
    }

    // Se o usuário enviou uma fala longa/complexa (Modo Escuta Longa ou discurso), permite resposta proporcionalmente completa
    if (options.longSpeechContext) {
      messages.push({
        role: 'system',
        content: `[CONTEXTO DE FALA LONGA / DISCURSO]: O usuário compartilhou um pensamento mais longo ou complexo. Responda de forma natural, clara e proporcional à profundidade do que foi dito (pode usar mais de 2 frases se necessário), mantendo estilo conversacional fluido para voz em português do Brasil.`,
      });
    }

    // Se houve interrupção da fala anterior (Barge-In), injeta contexto para refatoração a partir da segunda fala
    if (options.interruptedFrom) {
      const prevPartial = options.interruptedFrom.partialResponse?.trim() || '(fala anterior interrompida)';
      messages.push({
        role: 'system',
        content: `[INTERRUPÇÃO DE FALA (BARGE-IN) DETECTADA]:
O usuário interrompeu a fala anterior da EVA.
A EVA estava dizendo: "${prevPartial} [INTERROMPIDA]".
O usuário disse agora: "${userInput}".
DIRETRIZES DE REFATORAÇÃO:
1. Interrompa completamente o raciocínio da fala anterior.
2. Refatore e produza a sua resposta focando EXCLUSIVAMENTE nesta nova solicitação.
3. Se a segunda fala for uma correção, pergunta diferente, complemento ou mudança de assunto, responda com naturalidade, clareza, concisão e sem pedir desculpas excessivas.`,
      });
    }

    if (options.abortSignal?.aborted) {
      return {
        textResponse: '',
        requiresConfirmation: false,
        toolExecutions: [],
        telemetry: {
          interactionId,
          timestamp: new Date(),
          providerUsed: { llm: this.llmOrchestrator.getPrimary().name },
          fallbackTriggered: false,
          costs: {
            llm: { inputTokens: 0, outputTokens: 0, costUSD: 0 },
            stt: { durationSeconds: 0, costUSD: 0 },
            tts: { characterCount: 0, costUSD: 0 },
            totalCostUSD: 0,
          },
          latency: { llmMs: 0, totalMs: 0 },
        },
        messages,
      };
    }

    // Índice único em todo o turno: cada frase falada ocupa a sua posição, mesmo que o modelo
    // seja chamado de novo após uma ferramenta ou que outro provedor assuma no meio.
    let spokenSentences = 0;
    const speak = (sentence: string) => options.onSentence?.(sentence, spokenSentences++);
    // Sem nenhuma frase ainda, quem chama sintetiza textResponse inteiro.
    const speakWhole = (text: string) => {
      if (spokenSentences > 0 && !options.abortSignal?.aborted) speak(text);
    };

    let failed = false;
    const reportFailure = (error: unknown) => {
      failed = true;
      textResponse = buildFailureNotice(error, toolExecutions);
      messages.push({ role: 'assistant', content: textResponse });
      notify({ type: 'error', message: textResponse });
      speakWhole(textResponse);
    };

    let turns = 0;
    while (turns < maxTurns) {
      if (options.abortSignal?.aborted) break;
      turns++;
      notify({ type: 'thinking', message: `Iniciando raciocínio turno ${turns}` });

      const allTools = this.registry.getFunctionDefinitions();
      const tools = selectToolsForPrompt(userInput, allTools);

      // Execução com orquestrador de contingência (Groq primário ➔ Gemini fallback)
      let attemptStart = spokenSentences;
      const sentenceAccumulator = options.onSentence
        ? new SentenceAccumulator({
            minSentenceChars: 12,
            onFirstToken: () => {
              if (options.onToken) options.onToken('');
            },
            onSentence: (sentence) => {
              if (signal.aborted) return;
              speak(sentence);
            },
          })
        : null;

      let orchestratorResult;
      try {
        orchestratorResult = await untilDeadline(this.llmOrchestrator.execute(async (provider) => {
          if (signal.aborted) throw signal.reason;
          sentenceAccumulator?.reset();
          attemptStart = spokenSentences;
          const completion = await provider.generate(messages, {
            tools: tools.length > 0 ? tools : undefined,
            temperature: options.temperature ?? 0.6,
            signal,
            onToken: (token) => {
              if (signal.aborted) return;
              if (options.onToken) options.onToken(token);
              sentenceAccumulator?.push(token);
            },
          });
          const isEmpty = !completion.toolCalls?.length && !cleanVoiceResponse(completion.content || '').trim();
          if (isEmpty && !options.abortSignal?.aborted) throw new Error(`[${provider.name}] Resposta vazia`);
          return completion;
        }, 'AgentLoop_Inference'), deadline);
      } catch (err) {
        if (!options.abortSignal?.aborted) reportFailure(deadline.aborted ? deadline.reason : err);
        break;
      }

      // Um pedido interrompido não pode mais agir, mesmo que o modelo já tenha escolhido a ferramenta.
      if (options.abortSignal?.aborted) break;

      lastProviderUsed = orchestratorResult.providerUsed;
      if (orchestratorResult.fallbackTriggered) {
        fallbackTriggered = true;
      }

      const llmResult = orchestratorResult.result;
      totalInputTokens += llmResult.usage.inputTokens;
      totalOutputTokens += llmResult.usage.outputTokens;

      // Se o LLM não solicitou ferramentas, chegamos à resposta final falada
      if (!llmResult.toolCalls || llmResult.toolCalls.length === 0) {
        sentenceAccumulator?.end();
        textResponse = cleanVoiceResponse(llmResult.content || '');
        // Provedor que responde sem streaming não emite frases
        if (spokenSentences === attemptStart && textResponse) speakWhole(textResponse);
        messages.push({ role: 'assistant', content: textResponse });
        notify({ type: 'completed', message: textResponse });
        break;
      }

      let confirmationSuspended = false;

      // Verifica antecipadamente se alguma ferramenta chamada requer confirmação
      for (const toolCall of llmResult.toolCalls) {
        if (options.abortSignal?.aborted) break;
        notify({
          type: 'tool_call_start',
          toolName: toolCall.name,
          params: toolCall.parsedArguments,
        });

        const execResult = await this.executor.execute(
          toolCall.name,
          toolCall.parsedArguments,
          context
        );

        toolExecutions.push(execResult);
        context.confirmed = false; // uma confirmação autoriza uma única execução

        // Verificação de Human-in-the-Loop (SafetyGate)
        if (execResult.status === 'confirmation_required' && execResult.confirmation) {
          notify({
            type: 'confirmation_required',
            toolName: toolCall.name,
            confirmation: execResult.confirmation,
          });

          requiresConfirmation = true;
          pendingConfirmation = execResult.confirmation;
          textResponse = execResult.confirmation.prompt;
          confirmationSuspended = true;
          speakWhole(textResponse);

          // Adiciona apenas a resposta de confirmação sem deixar tool_calls órfãos
          messages.push({
            role: 'assistant',
            content: textResponse,
          });
          break;
        }

        // Ferramenta executada com sucesso ou erro normal
        messages.push({
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: toolCall.id,
              type: 'function',
              function: {
                name: toolCall.name,
                arguments: toolCall.rawArguments,
              },
            },
          ],
        });

        notify({
          type: 'tool_call_finish',
          toolName: toolCall.name,
          result: execResult.data ?? execResult.error,
        });

        messages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          name: toolCall.name,
          content: JSON.stringify(
            execResult.status === 'success'
              ? execResult.data
              : { erro: execResult.error }
          ),
        });
      }

      if (confirmationSuspended) {
        break;
      }
    }

    if (!textResponse && !failed && !options.abortSignal?.aborted) {
      reportFailure(new Error('Limite de voltas do agente atingido sem resposta'));
    }

    const totalMs = Date.now() - startTime;

    // Cálculo e telemetria de custos (Dia 1)
    const costs = this.costTracker.computeTotalBreakdown({
      llmModelKey: `${lastProviderUsed}:${this.llmOrchestrator.getPrimary().model}`,
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
    });

    this.costTracker.logCostEvent(interactionId, costs);

    const telemetry: InteractionTelemetry = {
      interactionId,
      timestamp: new Date(),
      providerUsed: {
        llm: lastProviderUsed,
      },
      fallbackTriggered,
      costs,
      latency: {
        totalMs,
      },
    };

    return {
      textResponse,
      ...(failed ? { failed } : {}),
      requiresConfirmation,
      pendingConfirmation,
      toolExecutions,
      telemetry,
      messages,
    };
  }

  /**
   * Confirma e executa uma ação sensível que estava pendente de aprovação do usuário.
   */
  public async confirmAction(
    pendingConfirmation: NonNullable<AgentRunResult['pendingConfirmation']>,
    history: ChatMessage[] = [],
    options: Omit<AgentRunOptions, 'confirmed' | 'pendingConfirmation'> = {}
  ): Promise<AgentRunResult> {
    return this.run('Sim, confirmo a execução.', history, {
      ...options,
      confirmed: true,
      pendingConfirmation,
    });
  }
}
