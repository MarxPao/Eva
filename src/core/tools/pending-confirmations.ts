import { randomUUID } from 'crypto';
import { normSearch } from '../memory/pt-datetime';
import { ConfirmationRequest } from './types';

export type PendingConfirmation = ConfirmationRequest & { id: string };

/**
 * Guarda no servidor a única pergunta de confirmação em aberto. Um "sim" vale uma vez, dentro do
 * prazo e só para ela: uma pergunta nova invalida a anterior.
 */
export class PendingConfirmations {
  private open: { request: PendingConfirmation; expiresAt: number } | null = null;

  constructor(
    private readonly ttlMs = 2 * 60_000,
    private readonly now: () => number = Date.now
  ) {}

  ask({ toolName, prompt, parameters }: ConfirmationRequest): PendingConfirmation {
    const request = { id: randomUUID(), toolName, prompt, parameters };
    this.open = { request, expiresAt: this.now() + this.ttlMs };
    return request;
  }

  current(): PendingConfirmation | null {
    if (this.open && this.now() > this.open.expiresAt) this.open = null;
    return this.open?.request ?? null;
  }

  /** Entrega o pedido guardado e encerra a pergunta. Um id que não é dela não a afeta. */
  take(id: unknown, toolName?: string): PendingConfirmation | null {
    const request = this.current();
    if (!request || request.id !== id || (toolName && request.toolName !== toolName)) return null;
    this.open = null;
    return request;
  }
}

const YES = /^(sim|claro|ok|isso|pode|confirm[oa]|autoriz[oa]|com certeza)( (sim|claro|ok|isso|pode|ser|fazer|confirm[oa]|autoriz[oa]|por favor))*$/;
const NO = /^(nao|cancela|cancelar|deixa pra la|esquece)( (nao|precisa|quero|cancela|cancelar|pode cancelar|deixa pra la|esquece|obrigad[oa]|por favor))*$/;

/** Lê "sim" ou "não" quando a fala é só a resposta; qualquer outro pedido devolve null. */
export function readConfirmationAnswer(text: string): 'sim' | 'nao' | null {
  const words = normSearch(text).replace(/[^a-z0-9]+/g, ' ').trim();
  return YES.test(words) ? 'sim' : NO.test(words) ? 'nao' : null;
}
