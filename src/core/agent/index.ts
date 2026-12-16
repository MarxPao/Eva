import { AgentEngine } from './agent-engine';
import { FallbackOrchestrator } from '../providers/fallback-orchestrator';
import { resolveProviderKeys } from '../providers/key-pool';
import { LLMProvider } from '../providers/types';
import { GroqLLMProvider } from '../providers/groq/groq-llm';
import { GeminiLLMProvider } from '../providers/gemini/gemini-llm';
import { createDefaultToolRegistry } from '../../tools';
import { ToolExecutor } from '../tools/tool-executor';
import { SafetyGate } from '../tools/safety-gate';
import { CostTracker } from '../instrumentation/cost-tracker';

export interface CreateAgentEngineOptions {
  groqApiKey?: string | string[];
  groqApiKeys?: string[];
  groqModel?: string;
  geminiApiKey?: string | string[];
  geminiApiKeys?: string[];
  geminiModel?: string;
  systemPrompt?: string;
}

export function createDefaultAgentEngine(options: CreateAgentEngineOptions): AgentEngine {
  const groqKeys = resolveProviderKeys('GROQ', options.groqApiKeys ?? options.groqApiKey);
  const geminiKeys = resolveProviderKeys('GEMINI', options.geminiApiKeys ?? options.geminiApiKey);

  const primaryGroqModel = options.groqModel || 'openai/gpt-oss-120b';
  const secondaryGroqModel = primaryGroqModel === 'openai/gpt-oss-20b'
    ? 'qwen/qwen3.8-27b'
    : 'openai/gpt-oss-20b';

  const providers: LLMProvider[] = [
    ...groqKeys.map(
      (apiKey) =>
        new GroqLLMProvider({
          apiKey,
          model: primaryGroqModel,
        })
    ),
    // 2ª camada Groq (bucket independente de 8.000 TPM na mesma chave — elimina falhas 429)
    ...groqKeys.map(
      (apiKey) =>
        new GroqLLMProvider({
          apiKey,
          model: secondaryGroqModel,
        })
    ),
    ...geminiKeys.map(
      (apiKey) =>
        new GeminiLLMProvider({
          apiKey,
          model: options.geminiModel || 'gemini-3.5-flash',
        })
    ),
  ];

  if (providers.length === 0) {
    providers.push(
      new GroqLLMProvider({
        apiKey: '',
        model: options.groqModel || 'openai/gpt-oss-120b',
      })
    );
  }

  const orchestrator = new FallbackOrchestrator<LLMProvider>(providers);
  const registry = createDefaultToolRegistry();
  const safetyGate = new SafetyGate();
  const executor = new ToolExecutor(registry, { safetyGate });
  const costTracker = new CostTracker();

  return new AgentEngine({
    llmOrchestrator: orchestrator,
    registry,
    executor,
    costTracker,
    systemPrompt: options.systemPrompt,
  });
}

export * from './types';
export * from './system-prompt';
export * from './agent-engine';
