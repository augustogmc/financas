// Preços de referência do Gemini, em USD por 1 milhão de tokens.
// ATENÇÃO: confira no Google AI Studio antes de confiar nestes valores —
// modelo e preço mudam, e a cota gratuita varia por projeto. O custo
// gravado em ai_usage é uma ESTIMATIVA com estes preços, não uma fatura.
// Ordem de grandeza (modelo Flash, dez/2026): uma foto de nota custa
// cerca de US$ 0,001 — ~100 gastos/mês por usuário ficam perto de US$ 0,08.
export interface ModelPrice {
  inputPerMillion: number;
  outputPerMillion: number;
}

export const GEMINI_PRICES: Record<string, ModelPrice> = {
  // 2.5-flash foi descontinuado para novos usuários (404 NOT_FOUND em
  // 2026-12-07); mantido aqui só para o custo histórico já registrado.
  "gemini-2.5-flash": { inputPerMillion: 0.3, outputPerMillion: 2.5 },
  "gemini-2.5-flash-lite": { inputPerMillion: 0.1, outputPerMillion: 0.4 },
  "gemini-3.5-flash-lite": { inputPerMillion: 0.3, outputPerMillion: 2.5 },
};

// Modelo desconhecido usa o preço do Flash-Lite atual — estimativa
// conservadora documentada, nunca zero silencioso.
export function priceFor(model: string): ModelPrice {
  return GEMINI_PRICES[model] ?? GEMINI_PRICES["gemini-3.5-flash-lite"];
}

export function estimateCostUsd(model: string, tokensIn: number, tokensOut: number): number {
  const p = priceFor(model);
  const cost = (tokensIn * p.inputPerMillion + tokensOut * p.outputPerMillion) / 1_000_000;
  return Math.round(cost * 1_000_000) / 1_000_000;
}
