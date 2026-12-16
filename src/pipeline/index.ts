import { VoicePipeline } from './voice-pipeline';
import { createDefaultAgentEngine } from '../core/agent';
import { FallbackOrchestrator } from '../core/providers/fallback-orchestrator';
import { resolveProviderKeys } from '../core/providers/key-pool';
import { STTProvider, TTSProvider } from '../core/providers/types';
import { GroqSTTProvider } from '../core/providers/groq/groq-stt';
import { DeepgramSTTProvider } from '../core/providers/deepgram/deepgram-stt';
import { EdgeTTSProvider } from '../core/providers/tts/edge-tts';
import { CostTracker } from '../core/instrumentation/cost-tracker';

export interface CreateVoicePipelineOptions {
  groqApiKey?: string | string[];
  groqApiKeys?: string[];
  groqModel?: string;
  geminiApiKey?: string | string[];
  geminiApiKeys?: string[];
  geminiModel?: string;
  deepgramApiKey?: string | string[];
  deepgramApiKeys?: string[];
  systemPrompt?: string;
}

export function createDefaultVoicePipeline(options: CreateVoicePipelineOptions): VoicePipeline {
  const groqKeys = resolveProviderKeys('GROQ', options.groqApiKeys ?? options.groqApiKey);
  const geminiKeys = resolveProviderKeys('GEMINI', options.geminiApiKeys ?? options.geminiApiKey);
  const deepgramKeys = resolveProviderKeys('DEEPGRAM', options.deepgramApiKeys ?? options.deepgramApiKey);

  const agentEngine = createDefaultAgentEngine({
    groqApiKeys: groqKeys,
    groqModel: options.groqModel || 'openai/gpt-oss-120b',
    geminiApiKeys: geminiKeys,
    geminiModel: options.geminiModel,
    systemPrompt: options.systemPrompt,
  });

  const sttProviders: STTProvider[] = [
    ...deepgramKeys.map((apiKey) => new DeepgramSTTProvider({ apiKey, model: 'nova-2' })),
    ...groqKeys.map((apiKey) => new GroqSTTProvider({ apiKey })),
  ];

  if (sttProviders.length === 0) {
    sttProviders.push(new GroqSTTProvider({ apiKey: '' }));
  }

  const edgeTTS = new EdgeTTSProvider();

  const sttOrchestrator = new FallbackOrchestrator<STTProvider>(sttProviders);
  const ttsOrchestrator = new FallbackOrchestrator<TTSProvider>(edgeTTS);
  const costTracker = new CostTracker();

  return new VoicePipeline({
    agentEngine,
    sttOrchestrator,
    ttsOrchestrator,
    costTracker,
  });
}

export * from './voice-pipeline';
