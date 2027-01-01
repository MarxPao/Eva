export interface FallbackResult<T> {
  result: T;
  providerUsed: string;
  fallbackTriggered: boolean;
  primaryError?: Error;
}

export interface FallbackOrchestratorOptions {
  cooldownMs?: number;
  /** Passado este tempo, não tenta mais nenhum provedor. */
  totalTimeoutMs?: number;
}

const RATE_LIMIT_OR_AUTH_REGEX = /\b(429|401|403|rate[_ ]?limit|quota|too many requests|unauthorized|invalid api key)\b/i;

export class FallbackOrchestrator<TProvider extends { name: string }> {
  private readonly providers: TProvider[];
  private readonly cooldownUntil = new Map<number, number>();
  private readonly cooldownMs: number;
  private readonly totalTimeoutMs: number;

  constructor(
    primary: TProvider | TProvider[],
    fallback?: TProvider,
    options: FallbackOrchestratorOptions = {}
  ) {
    const list = Array.isArray(primary) ? [...primary] : [primary];
    if (fallback) list.push(fallback);
    if (list.length === 0) {
      throw new Error('FallbackOrchestrator requer ao menos um provedor.');
    }
    this.providers = list;
    this.cooldownMs = options.cooldownMs ?? 60_000;
    this.totalTimeoutMs = options.totalTimeoutMs ?? 20_000;
  }

  private shouldCooldown(err: any): boolean {
    const msg = String(err?.message || err || '');
    const status = err?.status ?? err?.statusCode;
    return status === 429 || status === 401 || status === 403 || RATE_LIMIT_OR_AUTH_REGEX.test(msg);
  }

  /**
   * Executa uma ação percorrendo a cadeia de provedores/chaves configurada.
   * Em caso de rate-limit (429) ou erro de chave (401/403), coloca o slot em cooldown
   * e rotaciona automaticamente para a próxima chave ou provedor disponível.
   */
  public async execute<TResult>(
    operation: (provider: TProvider) => Promise<TResult>,
    operationName: string = 'ProviderOperation'
  ): Promise<FallbackResult<TResult>> {
    const now = Date.now();
    const healthyIndices: number[] = [];
    const cooledIndices: number[] = [];

    for (let i = 0; i < this.providers.length; i++) {
      const until = this.cooldownUntil.get(i) ?? 0;
      if (until <= now) {
        healthyIndices.push(i);
      } else {
        cooledIndices.push(i);
      }
    }

    const order = healthyIndices.length > 0 ? [...healthyIndices, ...cooledIndices] : cooledIndices;
    let firstError: Error | undefined;
    let lastError: any;

    for (let attempt = 0; attempt < order.length; attempt++) {
      if (attempt > 0 && Date.now() - now >= this.totalTimeoutMs) break;
      const idx = order[attempt];
      const provider = this.providers[idx];

      try {
        const result = await operation(provider);
        this.cooldownUntil.delete(idx);
        return {
          result,
          providerUsed: provider.name,
          fallbackTriggered: attempt > 0 || idx > 0,
          ...(firstError ? { primaryError: firstError } : {}),
        };
      } catch (err: any) {
        const errObj = err instanceof Error ? err : new Error(String(err));
        if (!firstError) firstError = errObj;
        lastError = err;

        if (this.shouldCooldown(err)) {
          this.cooldownUntil.set(idx, Date.now() + this.cooldownMs);
        }

        console.warn(
          `[FallbackOrchestrator] Falha no provedor '${provider.name}' (slot ${idx + 1}/${this.providers.length}) durante '${operationName}':`,
          err?.message || err
        );
      }
    }

    if (this.providers.length === 1) {
      throw lastError;
    }

    throw new Error(
      `Falha em todos os provedores (${this.providers.length}) para '${operationName}'. Primário: [${firstError?.message}]. Último: [${lastError?.message || lastError}]`
    );
  }

  public getPrimary(): TProvider {
    return this.providers[0];
  }

  public getFallback(): TProvider | undefined {
    return this.providers[1];
  }

  public getProviders(): readonly TProvider[] {
    return this.providers;
  }
}
