import { describe, it, expect, vi } from 'vitest';
import { resolveProviderKeys } from '../../src/core/providers/key-pool';
import { FallbackOrchestrator } from '../../src/core/providers/fallback-orchestrator';

describe('resolveProviderKeys', () => {
  it('combina chave explícita, lista por vírgula e variáveis numeradas sem duplicar', () => {
    const keys = resolveProviderKeys('GROQ', 'gsk_exp1, gsk_exp2', {
      GROQ_API_KEY: 'gsk_exp2',
      GROQ_API_KEYS: 'gsk_list1,gsk_list2',
      GROQ_API_KEY_2: 'gsk_num2',
      GROQ_API_KEY_1: 'gsk_num1',
      GROQ_API_KEY_3: 'your_groq_api_key_here',
    });

    expect(keys).toEqual(['gsk_exp1', 'gsk_exp2', 'gsk_list1', 'gsk_list2', 'gsk_num1', 'gsk_num2']);
  });
});

describe('FallbackOrchestrator multi-key', () => {
  it('rotaciona entre múltiplas chaves e aplica cooldown em erro 429', async () => {
    const p1 = { name: 'groq-k1' };
    const p2 = { name: 'groq-k2' };
    const p3 = { name: 'gemini-k1' };

    const orchestrator = new FallbackOrchestrator([p1, p2, p3], undefined, { cooldownMs: 10000 });
    const op = vi.fn(async (p: { name: string }) => {
      if (p.name === 'groq-k1') throw Object.assign(new Error('429 rate limit'), { status: 429 });
      if (p.name === 'groq-k2') return 'ok-k2';
      return 'ok-gemini';
    });

    const first = await orchestrator.execute(op, 'test');
    expect(first.result).toBe('ok-k2');
    expect(first.providerUsed).toBe('groq-k2');
    expect(first.fallbackTriggered).toBe(true);

    // Segunda chamada deve pular groq-k1 que entrou em cooldown
    op.mockClear();
    const second = await orchestrator.execute(op, 'test');
    expect(second.result).toBe('ok-k2');
    expect(op).toHaveBeenCalledTimes(1);
    expect(op).toHaveBeenCalledWith(p2);
  });
});
