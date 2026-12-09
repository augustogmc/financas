// Dividir transação entre categorias (v1.21.0).
// Lógica pura e testável (tests/split.test.ts) — não depende de
// Telegram, Gemini, rede ou banco. O servidor (backend.ts) importa este
// módulo, como installments e safeToSpend.
import { isValidCategory } from "./categories.js";

export interface SplitPartInput {
  category: string;
  amount: number;
}

export const MIN_SPLIT_PARTS = 2;
export const MAX_SPLIT_PARTS = 10;

/** Valor em centavos (inteiro), para a soma fechar exata sem erro de float. */
export function toCents(amount: number): number {
  return Math.round(amount * 100);
}

/**
 * Valida a divisão de um lançamento: 2 a 10 partes, cada uma > R$ 0,00
 * com categoria de despesa válida, e a soma das partes EXATAMENTE igual
 * ao valor original (em centavos — arredondamento não pode sobrar nem
 * faltar).
 */
export function validateSplit(
  parts: SplitPartInput[],
  originalAmount: number
): { ok: true } | { ok: false; error: string } {
  if (!Array.isArray(parts) || parts.length < MIN_SPLIT_PARTS) {
    return { ok: false, error: "A divisão precisa de pelo menos 2 partes." };
  }
  if (parts.length > MAX_SPLIT_PARTS) {
    return { ok: false, error: "A divisão aceita no máximo 10 partes." };
  }
  if (typeof originalAmount !== "number" || !Number.isFinite(originalAmount) || originalAmount <= 0) {
    return { ok: false, error: "Valor original inválido." };
  }
  for (const part of parts) {
    if (typeof part.amount !== "number" || !Number.isFinite(part.amount) || part.amount <= 0) {
      return { ok: false, error: "Cada parte precisa de um valor maior que zero." };
    }
    if (typeof part.category !== "string" || !isValidCategory("despesa", part.category)) {
      return { ok: false, error: `Categoria inválida para despesa: ${part.category}.` };
    }
  }
  const sumCents = parts.reduce((s, p) => s + toCents(p.amount), 0);
  const originalCents = toCents(originalAmount);
  if (sumCents > originalCents) {
    return { ok: false, error: "A soma das partes é maior que o valor original." };
  }
  if (sumCents < originalCents) {
    return { ok: false, error: "A soma das partes é menor que o valor original." };
  }
  return { ok: true };
}

/** Quanto ainda falta para fechar a soma, em reais (negativo = passou). */
export function splitRemaining(parts: SplitPartInput[], originalAmount: number): number {
  const sumCents = parts.reduce((s, p) => s + toCents(Number(p.amount) || 0), 0);
  return (toCents(originalAmount) - sumCents) / 100;
}

/**
 * Descrições das partes: herdam a do original com o sufixo
 * " (parte i/N)". Ex.: "Mercado teste (parte 1/2)".
 */
export function buildSplitParts(
  description: string,
  parts: SplitPartInput[]
): { description: string; category: string; amount: number }[] {
  return parts.map((part, i) => ({
    description: `${description} (parte ${i + 1}/${parts.length})`,
    category: part.category,
    amount: Math.round(part.amount * 100) / 100,
  }));
}
