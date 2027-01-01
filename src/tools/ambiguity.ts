/**
 * Escolhe o alvo de uma ação a partir dos itens que correspondem ao nome falado.
 * Com nenhum ou mais de um, devolve a resposta para o agente em vez de escolher.
 */
export function pickSingleTarget<T>(
  candidates: T[],
  describe: (item: T) => string,
  notFoundMessage: string
): { target: T } | { response: { sucesso: false; mensagem: string } } {
  if (candidates.length === 1) return { target: candidates[0] };
  if (candidates.length === 0) return { response: { sucesso: false, mensagem: notFoundMessage } };

  const shown = candidates.slice(0, 5).map(describe).join('; ');
  const rest = candidates.length > 5 ? ` e mais ${candidates.length - 5}` : '';
  return {
    response: {
      sucesso: false,
      mensagem: `Nada foi feito: há mais de uma opção (${shown}${rest}). Pergunte ao usuário qual delas.`,
    },
  };
}
