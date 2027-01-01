export const LLM_TIMEOUT_MS = 12_000;
export const STT_TIMEOUT_MS = 15_000;

interface GuardOptions {
  provider: string;
  apiKey: string;
  timeoutMs: number;
  /** Interrupção pedida pelo usuário (barge-in). */
  signal?: AbortSignal;
}

/**
 * Executa um pedido a um provedor, leitura da resposta incluída, com tempo limite.
 * Todo erro sai sem a chave de API: a mensagem do provedor ou do fetch pode conter a chave,
 * e esses erros vão para o log e para a página.
 */
export async function guardRequest<T>(
  { provider, apiKey, timeoutMs, signal }: GuardOptions,
  request: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), timeoutMs);
  try {
    return await request(signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal);
  } catch (err: any) {
    if (signal?.aborted) throw new Error(`[${provider}] Pedido interrompido`);
    if (timeout.signal.aborted) throw new Error(`[${provider}] Tempo esgotado (${timeoutMs}ms)`);
    throw new Error(String(err?.message || err).replaceAll(apiKey, '[chave]'));
  } finally {
    clearTimeout(timer);
  }
}

/** Espera que termina com erro assim que o pedido é cancelado. */
export function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
}
