// Salvar na hora + corrigir/desfazer (v1.8.0).
// Puro e testável — não depende de Telegram, Gemini, rede ou banco.
// O bot SALVA o gasto único (texto, foto ou voz) imediatamente e guarda
// o estado para corrigir ou desfazer por 30 minutos:
//   - o webhook guarda o estado na tabela telegram_pending (migração
//     0004, coluna jsonb `expense` — o formato é livre, sem migração
//     nova; a expiração usa o created_at da linha);
//   - o bot legado guarda o estado num Map em memória, com createdAtMs.
// A importação de extrato NÃO muda: continua com resumo + [Importar
// tudo ✅] (desfazer um lote é outro recurso, fora deste escopo).
import { isValidCategory } from "./categories.js";
import { formatBRL, parseAmount, todayBrasilia, type ParsedExpense } from "./parse.js";
import { categoriesForType, type InlineButton } from "./importFix.js";
import { isRecurrenceLike, RECURRENCE_PREFIX, type Recurrence } from "./recurrence.js";

/** Prefixo dos callbacks de corrigir/desfazer (distinto de "imp_fix:", "ob:" etc.). */
export const SAVE_FIX_PREFIX = "sv:";

/** Janela para corrigir ou desfazer um gasto já salvo: 30 minutos. */
export const SAVE_FIX_EXPIRY_MINUTES = 30;

export type FixField = "amount" | "description" | "category" | "date";

export interface SavedExpenseState {
  kind: "saved";
  transactionId: string;
  expense: ParsedExpense;
  createdAtMs: number;
  /** v1.13.0: gasto parcelado — o Desfazer apaga o plano inteiro. */
  installmentPlanId?: string;
  installmentsTotal?: number;
  installmentTotalAmount?: number;
  /** v1.19.0: recorrência detectada do gasto — pergunta de conta fixa. */
  recurrence?: Recurrence;
  /** v1.19.0: texto da mensagem "Salvei ✅" SEM a pergunta (para o
   * [Não, obrigado] editar a mensagem removendo-a). */
  savedText?: string;
}

export interface FixingExpenseState {
  kind: "fixing";
  transactionId: string;
  expense: ParsedExpense;
  field: FixField;
  createdAtMs: number;
}

export type ExpenseSaveState = SavedExpenseState | FixingExpenseState;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isRealDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime());
}

function isExpenseLike(o: unknown): o is ParsedExpense {
  if (!o || typeof o !== "object") return false;
  const e = o as Record<string, unknown>;
  return (
    (e.type === "receita" || e.type === "despesa") &&
    typeof e.description === "string" &&
    e.description.length > 0 &&
    typeof e.amount === "number" &&
    Number.isFinite(e.amount) &&
    e.amount > 0 &&
    typeof e.category === "string" &&
    e.category.length > 0 &&
    typeof e.date === "string" &&
    isRealDate(e.date)
  );
}

function isFixField(value: unknown): value is FixField {
  return value === "amount" || value === "description" || value === "category" || value === "date";
}

/**
 * Valida um estado lido do armazenamento (telegram_pending ou Map).
 * Rascunhos do fluxo antigo (gasto sem `kind`, aguardando confirmação)
 * NÃO são válidos aqui — o gasto nunca foi salvo e o botão de confirmar
 * daquela mensagem expirou junto com o fluxo antigo.
 */
export function normalizeSaveState(raw: unknown): ExpenseSaveState | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.transactionId !== "string" || !o.transactionId) return null;
  if (!isExpenseLike(o.expense)) return null;
  const createdAtMs = typeof o.createdAtMs === "number" && Number.isFinite(o.createdAtMs) ? o.createdAtMs : Date.now();
  if (o.kind === "saved") {
    const state: SavedExpenseState = { kind: "saved", transactionId: o.transactionId, expense: o.expense, createdAtMs };
    if (typeof o.installmentPlanId === "string" && o.installmentPlanId) state.installmentPlanId = o.installmentPlanId;
    if (typeof o.installmentsTotal === "number" && Number.isInteger(o.installmentsTotal)) state.installmentsTotal = o.installmentsTotal;
    if (typeof o.installmentTotalAmount === "number" && Number.isFinite(o.installmentTotalAmount)) state.installmentTotalAmount = o.installmentTotalAmount;
    if (isRecurrenceLike(o.recurrence)) state.recurrence = o.recurrence;
    if (typeof o.savedText === "string" && o.savedText) state.savedText = o.savedText;
    return state;
  }
  if (o.kind === "fixing" && isFixField(o.field)) {
    return { kind: "fixing", transactionId: o.transactionId, expense: o.expense, field: o.field, createdAtMs };
  }
  return null;
}

/** True quando a janela de 30 minutos já passou. */
export function isSaveStateExpired(state: ExpenseSaveState, nowMs: number = Date.now()): boolean {
  return nowMs - state.createdAtMs > SAVE_FIX_EXPIRY_MINUTES * 60_000;
}

/** Uma linha com o gasto salvo: "− R$ 100.000,00 · Carro · Transporte · 2026-12-07". */
export function savedOneLiner(expense: ParsedExpense): string {
  const sign = expense.type === "receita" ? "+" : "−";
  return `${sign} ${formatBRL(expense.amount)} · ${expense.description} · ${expense.category} · ${expense.date}`;
}

/** Mensagem enviada logo após salvar (e após cada correção). */
export function savedMessageText(expense: ParsedExpense): string {
  return (
    `Salvei ✅ — ${savedOneLiner(expense)}\n\n` +
    `Se estiver errado, toque em Corrigir. Se não era para salvar, toque em Desfazer (vale por 30 minutos).`
  );
}

/**
 * Mensagem do plano parcelado (v1.13.0): o valor é a parcela mensal e
 * o total vai entre parênteses. Só há [Desfazer] — corrigir um plano é
 * no app (editar/excluir as parcelas ou o plano).
 */
export function savedPlanMessageText(expense: ParsedExpense, installmentsTotal: number, totalAmount: number): string {
  const firstDate = expense.date.split("-").reverse().join("/");
  return (
    `Salvei ✅ — ${expense.description} · ${installmentsTotal}x de ${formatBRL(expense.amount)} (total ${formatBRL(totalAmount)}) · ${expense.category} · 1ª parcela ${firstDate}\n\n` +
    `Se não era para salvar, toque em Desfazer (vale por 30 minutos) — apaga o plano inteiro. Para corrigir, edite no app, na aba Parcelas.`
  );
}

/** Teclado do plano parcelado: só desfazer (não há correção de plano no bot). */
export function buildSavedPlanKeyboard(): InlineButton[][] {
  return [[{ text: "↩ Desfazer", callback_data: `${SAVE_FIX_PREFIX}undo` }]];
}

/** Teclado do gasto salvo: corrigir ou desfazer. */
export function buildSavedKeyboard(): InlineButton[][] {
  return [
    [
      { text: "✏️ Corrigir", callback_data: `${SAVE_FIX_PREFIX}fix` },
      { text: "↩ Desfazer", callback_data: `${SAVE_FIX_PREFIX}undo` },
    ],
  ];
}

/** Teclado do gasto salvo com duplicada suspeita (v1.11a): ganha [Manter]. */
export function buildSavedKeyboardWithKeep(): InlineButton[][] {
  return [
    [
      { text: "✏️ Corrigir", callback_data: `${SAVE_FIX_PREFIX}fix` },
      { text: "↩ Desfazer", callback_data: `${SAVE_FIX_PREFIX}undo` },
    ],
    [{ text: "✓ Manter", callback_data: `${SAVE_FIX_PREFIX}keep` }],
  ];
}

/** Linha da pergunta de conta fixa (v1.19.0): acrescentada ao teclado
 * do gasto salvo quando ele casa com uma recorrência detectada. */
export function appendRecurrenceRow(keyboard: InlineButton[][]): InlineButton[][] {
  return [
    ...keyboard,
    [
      { text: "📌 Criar conta fixa", callback_data: `${RECURRENCE_PREFIX}create` },
      { text: "Não, obrigado", callback_data: `${RECURRENCE_PREFIX}no` },
    ],
  ];
}

/** Teclado de escolha do campo a corrigir (+ Concluir volta ao resumo salvo). */
export function buildFixFieldKeyboard(): InlineButton[][] {
  return [
    [
      { text: "Valor", callback_data: `${SAVE_FIX_PREFIX}field:amount` },
      { text: "Descrição", callback_data: `${SAVE_FIX_PREFIX}field:description` },
    ],
    [
      { text: "Categoria", callback_data: `${SAVE_FIX_PREFIX}field:category` },
      { text: "Data", callback_data: `${SAVE_FIX_PREFIX}field:date` },
    ],
    [{ text: "✓ Concluir", callback_data: `${SAVE_FIX_PREFIX}back` }],
  ];
}

/** Teclado para escolher a categoria (2 por linha), com Voltar ao menu de correção. */
export function buildFixCategoryKeyboard(type: "receita" | "despesa"): InlineButton[][] {
  const cats = categoriesForType(type);
  const rows: InlineButton[][] = [];
  for (let i = 0; i < cats.length; i += 2) {
    rows.push(
      cats.slice(i, i + 2).map((c) => ({
        text: c,
        callback_data: `${SAVE_FIX_PREFIX}setcat:${c}`,
      }))
    );
  }
  rows.push([{ text: "↩ Voltar", callback_data: `${SAVE_FIX_PREFIX}fix` }]);
  return rows;
}

/** Pergunta pelo novo valor do campo (a categoria usa botões, não texto). */
export function fieldPrompt(field: FixField): string {
  const cancel = "\n\n(ou envie /cancelar para sair sem mudar nada)";
  switch (field) {
    case "amount":
      return `Qual é o novo valor?\n\nEnvie só o número — por exemplo: 45 ou 3.500,50.${cancel}`;
    case "description":
      return `Qual é a nova descrição?\n\nEnvie o texto — por exemplo: Mercado.${cancel}`;
    case "date":
      return `Qual é a nova data?\n\nEnvie AAAA-MM-DD (ex.: 2026-12-07) ou "hoje".${cancel}`;
    case "category":
      return `Escolha a nova categoria:`;
  }
}

export type FixPatch = Partial<Pick<ParsedExpense, "amount" | "description" | "category" | "date">>;

/**
 * Lê o novo valor digitado para um campo. Devolve { patch } ou
 * { error } com a mensagem a enviar (o estado de correção é mantido
 * para tentar de novo). A categoria não passa aqui: vem dos botões.
 */
export function parseFixValue(
  field: FixField,
  text: string,
  expense: ParsedExpense
): { patch: FixPatch } | { error: string } {
  const trimmed = text.trim();
  if (field === "amount") {
    const amount = parseAmount(trimmed);
    if (amount === null) {
      return { error: "Não entendi esse valor — envie só o número, por exemplo: 45 ou 3.500,50." };
    }
    return { patch: { amount } };
  }
  if (field === "description") {
    if (!trimmed) return { error: "A descrição não pode ficar vazia — envie o texto de novo." };
    return { patch: { description: trimmed.slice(0, 200) } };
  }
  if (field === "date") {
    if (trimmed.toLowerCase() === "hoje") return { patch: { date: todayBrasilia() } };
    if (!isRealDate(trimmed)) {
      return { error: `Data inválida — use AAAA-MM-DD (ex.: 2026-12-07) ou "hoje".` };
    }
    return { patch: { date: trimmed } };
  }
  // Categoria: só pelos botões — texto digitado não vale.
  return { error: "Escolha a categoria nos botões abaixo." };
}

/** Aplica UM patch ao gasto e devolve um NOVO objeto (não muta o original). */
export function applyFixPatch(expense: ParsedExpense, patch: FixPatch): ParsedExpense {
  return { ...expense, ...patch };
}

/** Valida uma categoria digitada/escolhida para o tipo do lançamento. */
export function isCategoryForExpense(expense: ParsedExpense, category: string): boolean {
  return isValidCategory(expense.type, category);
}
