import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentEngine } from '../../src/core/agent/agent-engine';
import { FallbackOrchestrator } from '../../src/core/providers/fallback-orchestrator';
import { LLMCompletionOptions, LLMCompletionResult, LLMProvider, TTSProvider } from '../../src/core/providers/types';
import { ToolExecutor } from '../../src/core/tools/tool-executor';
import { VoicePipeline } from '../../src/pipeline/voice-pipeline';
import { lifeOsStore } from '../../src/core/memory/life-os-store';
import { createDefaultToolRegistry } from '../../src/tools';

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

type Step = (options: LLMCompletionOptions) => Promise<LLMCompletionResult>;
const done = (content: string | null, toolCalls?: LLMCompletionResult['toolCalls']): LLMCompletionResult => ({
  content, toolCalls, usage: { inputTokens: 1, outputTokens: 1 }, provider: 'm', model: 'm', latencyMs: 1,
});
const stream = (text: string, toolCalls?: LLMCompletionResult['toolCalls']): Step => async (o) => {
  for (const t of text.split(/(?<= )/)) o.onToken?.(t);
  return done(text, toolCalls);
};
const fail = (message: string): Step => async () => { throw new Error(message); };
const call = (name: string, args: Record<string, unknown>) => [
  { id: 'c', name, rawArguments: JSON.stringify(args), parsedArguments: args },
];

function setup(providers: Step[][], tts: TTSProvider['synthesize'] = async (t) => ({
  audioBuffer: Buffer.from(t), characterCount: t.length, provider: 't', latencyMs: 1,
})) {
  const registry = createDefaultToolRegistry();
  const llms: LLMProvider[] = providers.map((steps, i) => ({
    name: `m${i}`, model: 'm', isHealthy: async () => true,
    generate: (_m, o = {}) => (steps.length > 1 ? steps.shift()! : steps[0])(o),
  }));
  const spoken: string[] = [];
  const pipeline = new VoicePipeline({
    agentEngine: new AgentEngine({
      llmOrchestrator: new FallbackOrchestrator(llms), registry, executor: new ToolExecutor(registry),
    }),
    sttOrchestrator: new FallbackOrchestrator({
      name: 's', isHealthy: async () => true,
      transcribe: async () => ({ text: 'oi', durationSeconds: 1, provider: 's', latencyMs: 1 }),
    }),
    ttsOrchestrator: new FallbackOrchestrator<TTSProvider>({ name: 't', synthesize: tts, isHealthy: async () => true }),
  });
  const say = (text: string, extra = {}) =>
    pipeline.processText(text, [], { onSentenceAudio: (b) => spoken.push(b.toString()), ...extra });
  return { pipeline, spoken, say };
}

describe('Falha do modelo de linguagem', () => {
  it('todos fora do ar: a Eva diz que falhou e o próximo turno funciona', async () => {
    const { say, spoken } = setup([[fail('503'), stream('Paris é a capital.')]]);
    const res = await say('Qual a capital da França?');
    expect(res.agentResult.failed).toBe(true);
    expect(res.agentResult.textResponse).toMatch(/não consegui/i);
    expect(spoken).toEqual([res.agentResult.textResponse]);

    const next = await say('E agora?');
    expect(next.agentResult.failed).toBeFalsy();
    expect(spoken.at(-1)).toContain('Paris');
  });

  it('limite atingido tem aviso próprio', async () => {
    const res = await setup([[fail('[Groq] Erro na API (429): Rate limit')]]).say('oi');
    expect(res.agentResult.textResponse).toMatch(/limite/i);
  });

  it.each([['vazia', ''], ['só espaços', '  \n'], ['só raciocínio interno', '<think>hum</think>']])(
    'resposta %s não vira silêncio',
    async (_n, content) => {
      const { say, spoken } = setup([[stream(content)]]);
      const res = await say('oi');
      expect(res.agentResult.textResponse).toMatch(/não consegui/i);
      expect(spoken.join('')).toMatch(/não consegui/i);
    }
  );

  it('resposta vazia do primeiro provedor passa para o próximo', async () => {
    const { say, spoken } = setup([[stream('')], [stream('Paris é a capital.')]]);
    await say('oi');
    expect(spoken).toEqual(['Paris é a capital.']);
  });

  it('modelo preso em ferramentas até o limite de voltas também responde', async () => {
    const { say, spoken } = setup([[stream('', call('consultar_data_hora', {}))]]);
    await say('que horas são?');
    expect(spoken.join('')).toMatch(/não consegui/i);
  });

  it('queda no meio da fala: a resposta do reserva é ouvida inteira', async () => {
    const broken: Step = async (o) => {
      o.onToken?.('Deixa eu pensar nisso. Então ');
      throw new Error('conexão caiu');
    };
    for (const backup of [stream('A capital é Paris. Fica na França.'), async () => done('A capital é Paris. Fica na França.')]) {
      const { say, spoken } = setup([[broken], [backup]]);
      await say('oi');
      expect(spoken.join(' ')).toContain('A capital é Paris. Fica na França.');
    }
  });

  it('texto falado antes da ferramenta não engole a resposta nem a pergunta de confirmação', async () => {
    const before = 'Vou verificar isso agora. Um ';
    const a = setup([[stream(before, call('consultar_data_hora', {})), stream('Agora são dez horas.')]]);
    await a.say('que horas são?');
    expect(a.spoken.join(' ')).toContain('Agora são dez horas.');

    const b = setup([[stream(before, call('destrancar_fechadura', { porta: 'principal' }))]]);
    const res = await b.say('abre a porta');
    expect(b.spoken.join(' ')).toContain(res.agentResult.pendingConfirmation!.prompt);
  });

  it('se a ação já foi feita quando o modelo falha, a Eva não diz que ela não aconteceu', async () => {
    const { pipeline } = setup([[fail('503')]]);
    const res = await pipeline.confirmAction({ toolName: 'destrancar_fechadura', prompt: '?', parameters: { porta: 'principal' } });
    expect(res.agentResult.textResponse).toMatch(/foi feit|foi executad/i);

    const broken = await pipeline.confirmAction({ toolName: 'destrancar_fechadura', prompt: '?', parameters: {} });
    expect(broken.agentResult.textResponse).toMatch(/não consegui/i);
  });

  it('modelo que nunca responde: a Eva desiste no prazo, avisa e não fala a resposta atrasada', async () => {
    let late: LLMCompletionOptions = {};
    const stuck: Step = (o) => { late = o; return new Promise(() => {}); };
    const { say, spoken } = setup([[stuck]]);
    const res = await say('oi', { maxDurationMs: 50 });
    expect(res.agentResult.failed).toBe(true);
    expect(spoken.join()).toMatch(/demorei demais/i);
    late.onToken?.('Resposta atrasada que ninguém espera mais. Fim ');
    expect(spoken).toHaveLength(1);
  });

  it('interrupção do usuário não é falha: nada é dito', async () => {
    const abort = new AbortController();
    const { say, spoken } = setup([[async () => { abort.abort(); throw new Error('aborted'); }]]);
    const res = await say('oi', { abortSignal: abort.signal });
    expect(res.agentResult.failed).toBeFalsy();
    expect(res.agentResult.textResponse).toBe('');
    expect(spoken).toEqual([]);
  });

  it('interrupção enquanto o modelo decide: a ferramenta pedida não é executada', async () => {
    const abort = new AbortController();
    const late: Step = async () => { abort.abort(); return done(null, call('gerenciar_tarefas', { acao: 'adicionar', titulo: 'nao devia existir' })); };
    const res = await setup([[late]]).say('anota uma tarefa', { abortSignal: abort.signal });
    expect(res.agentResult.toolExecutions).toEqual([]);
    expect(lifeOsStore.listTasks().some((t) => t.titulo === 'nao devia existir')).toBe(false);
  });
});

describe('Falha da voz', () => {
  it('o texto da resposta chega mesmo sem áudio', async () => {
    const down = async () => { throw new Error('edge fora do ar'); };
    for (const step of [stream('Paris é a capital.'), async () => done('Paris é a capital.')]) {
      const res = await setup([[step]], down).say('oi');
      expect(res.agentResult.textResponse).toBe('Paris é a capital.');
      expect(res.responseAudioBuffer).toBeUndefined();
    }
    const { pipeline } = setup([[stream('Porta aberta.')]], down);
    const confirmed = await pipeline.confirmAction({ toolName: 'destrancar_fechadura', prompt: '?', parameters: { porta: 'principal' } });
    expect(confirmed.agentResult.textResponse).toBe('Porta aberta.');
    expect((await pipeline.processAudio(Buffer.alloc(10))).agentResult.textResponse).toBe('Porta aberta.');
  });
});
