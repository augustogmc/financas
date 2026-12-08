// Correção do que falta na importação de extrato (v1.6.3).
// Puro e testável — não depende de Telegram, Gemini, rede ou banco.
// O resumo da importação mostra os itens com `needsType`/`needsCategory`
// (ou categoria "Outros") e o teclado inline oferece corrigir cada um.
// O rascunho (telegram_imports / Map do bot legado) é atualizado por
// delete+reinsert — a tabela NÃO tem política de update de propósito.
import { DEFAULT_CATEGORIES, INCOME_CATEGORIES, isValidCategory } from "./categories.js";
import type { ParsedExpense } from "./parse.js";

export type FixKind = "category" | "type";

export interface MissingFix {
  index: number;
  kinds: FixKind[];
}

/** Prefixo dos callbacks de correção (distinto de "confirm", "ob:" etc.). */
export const IMPORT_FIX_PREFIX = "imp_fix:";

/** Um item precisa de categoria quando a flag está marcada ou quando a
 * categoria é um genérico ("Outros"/"Diversos") sem escolha explícita do
 * usuário (rascunhos antigos não têm a flag — o valor genérico denuncia
 * o fallback). */
export function txNeedsCategory(tx: ParsedExpense): boolean {
  return tx.needsCategory ?? (tx.category === "Outros" || tx.category === "Diversos");
}

/** Um item precisa de tipo quando a flag está marcada. */
export function txNeedsType(tx: ParsedExpense): boolean {
  return tx.needsType === true;
}

/** O que falta em cada item: tipo e/ou categoria, com o índice. */
export function missingFixes(transactions: ParsedExpense[]): MissingFix[] {
  const out: MissingFix[] = [];
  transactions.forEach((tx, index) => {
    const kinds: FixKind[] = [];
    if (txNeedsType(tx)) kinds.push("type");
    if (txNeedsCategory(tx)) kinds.push("category");
    if (kinds.length > 0) out.push({ index, kinds });
  });
  return out;
}

/** Categorias que o teclado oferece para o tipo do item. */
export function categoriesForType(type: "receita" | "despesa"): readonly string[] {
  return type === "receita" ? INCOME_CATEGORIES : DEFAULT_CATEGORIES;
}

export type ImportFix =
  | { kind: "category"; category: string }
  | { kind: "type"; type: "receita" | "despesa" };

/**
 * Aplica UMA correção e devolve uma NOVA lista (não muta a original).
 * - categoria: grava a escolha e limpa a flag (inclusive o genérico,
 *   que aqui é escolha explícita do usuário, não fallback).
 * - tipo: grava o tipo e limpa a flag; a categoria é revalidada para
 *   o novo tipo — se não servir, volta para o genérico do tipo com a flag.
 * Devolve null quando o índice é inválido ou a escolha não serve
 * (ex.: categoria que não existe para o tipo do item).
 */
export function applyFix(
  transactions: ParsedExpense[],
  index: number,
  fix: ImportFix
): ParsedExpense[] | null {
  if (!Number.isInteger(index) || index < 0 || index >= transactions.length) return null;
  const tx = transactions[index];
  const next = { ...tx };
  if (fix.kind === "category") {
    if (!isValidCategory(tx.type, fix.category)) return null;
    next.category = fix.category;
    next.needsCategory = false;
  } else {
    next.type = fix.type;
    next.needsType = false;
    if (!isValidCategory(fix.type, next.category)) {
      next.category = fix.type === "receita" ? "Outros" : "Diversos";
      next.needsCategory = true;
    }
  }
  const out = transactions.slice();
  out[index] = next;
  return out;
}

export interface InlineButton {
  text: string;
  callback_data: string;
}

/**
 * Teclado do resumo da importação: um botão por item que falta
 * ("N. Definir tipo/categoria"), [Importar tudo] SÓ quando não falta
 * nada, e sempre [Cancelar]. O [Importar tudo] de mensagens antigas
 * continua protegido pelo guarda no import_confirm.
 */
export function buildImportKeyboard(transactions: ParsedExpense[]): InlineButton[][] {
  const rows: InlineButton[][] = [];
  for (const { index, kinds } of missingFixes(transactions)) {
    for (const kind of kinds) {
      rows.push([
        {
          text: `${index + 1}. Definir ${kind === "type" ? "tipo" : "categoria"}`,
          callback_data: `${IMPORT_FIX_PREFIX}${kind === "type" ? "type" : "cat"}:${index}`,
        },
      ]);
    }
  }
  if (missingFixes(transactions).length === 0) {
    rows.push([{ text: "✅ Importar tudo", callback_data: "import_confirm" }]);
  }
  rows.push([{ text: "❌ Cancelar", callback_data: "import_cancel" }]);
  return rows;
}

/** Teclado para escolher a categoria de um item (2 por linha). */
export function buildCategoryKeyboard(index: number, type: "receita" | "despesa"): InlineButton[][] {
  const cats = categoriesForType(type);
  const rows: InlineButton[][] = [];
  for (let i = 0; i < cats.length; i += 2) {
    rows.push(
      cats.slice(i, i + 2).map((c) => ({
        text: c,
        callback_data: `${IMPORT_FIX_PREFIX}setcat:${index}:${c}`,
      }))
    );
  }
  rows.push([{ text: "↩ Voltar ao resumo", callback_data: `${IMPORT_FIX_PREFIX}back` }]);
  return rows;
}

/** Teclado para escolher o tipo de um item. */
export function buildTypeKeyboard(index: number): InlineButton[][] {
  return [
    [
      { text: "Receita (+)", callback_data: `${IMPORT_FIX_PREFIX}settype:${index}:receita` },
      { text: "Despesa (−)", callback_data: `${IMPORT_FIX_PREFIX}settype:${index}:despesa` },
    ],
    [{ text: "↩ Voltar ao resumo", callback_data: `${IMPORT_FIX_PREFIX}back` }],
  ];
}
