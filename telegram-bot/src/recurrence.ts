// Detecção de recorrências nos lançamentos manuais (v1.19.0, item 9
// do Kanban, inspiração Pierre: agentes que percebem padrões — aqui
// como regra local determinística). Sem IA, sem gastar o limite diário.
//
// Muita "conta fixa" começa como lançamento manual repetido todo mês
// (aluguel, internet, academia). O sistema percebe o padrão e oferece
// transformar em conta fixa — sem o usuário precisar lembrar de
// cadastrar. Puro e testável (tests/recurrence.test.ts) — não depende
// de Telegram, Gemini, rede ou banco.
import { formatBRL } from "./parse.js";
import { addMonthsToKey, monthOf, normalizeName, previousMonths } from "./projection.js";

export interface RecurrenceTx {
  type: string;
  amount: number;
  /** "YYYY-MM-DD". */
  date: string;
  description: string;
  category?: string;
  installment_plan_id?: string | null;
}

/** Uma despesa que se repete todo mês: nome, valor e dia sugeridos
 * para virar conta fixa. */
export interface Recurrence {
  /** Descrição mais comum do grupo (com a grafia original). */
  name: string;
  /** Mediana dos valores do grupo. */
  amount: number;
  /** Dia do mês mais comum entre as ocorrências. */
  day: number;
  /** Em quantos meses distintos da janela o grupo aparece. */
  months: number;
  /** Categoria mais comum do grupo. */
  category: string;
}

/** Prefixo dos callbacks da pergunta de conta fixa ("rc:create" / "rc:no"). */
export const RECURRENCE_PREFIX = "rc:";

/** Janela: mês atual + 3 meses completos anteriores. */
export const RECURRENCE_WINDOW_MONTHS = 3;
/** Mínimo de meses distintos para ser recorrência. */
export const RECURRENCE_MIN_MONTHS = 2;
/** Tolerância dos valores em relação à mediana (±10%). */
export const RECURRENCE_TOLERANCE = 0.1;
/** No máximo 10 sugestões, ordenadas por valor (maior primeiro). */
export const MAX_RECURRENCES = 10;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Valor mais frequente (o primeiro, em caso de empate). */
function mostCommon<T>(values: T[]): T {
  const counts = new Map<T, number>();
  let best = values[0];
  let bestCount = 0;
  for (const v of values) {
    const c = (counts.get(v) ?? 0) + 1;
    counts.set(v, c);
    if (c > bestCount) {
      best = v;
      bestCount = c;
    }
  }
  return best;
}

/**
 * Detecta despesas recorrentes: agrupa despesas por descrição
 * normalizada (mesmo normalizeName da projeção) na janela e devolve
 * os grupos que aparecem em pelo menos 2 meses distintos, com todos
 * os valores dentro de ±10% da mediana. Pagamentos de conta fixa
 * (descrição = nome de uma fixed_bill) e parcelas (installment_plan_id
 * não nulo) NÃO contam. Ordenadas por valor, no máximo 10.
 */
export function detectRecurrences(
  transactions: RecurrenceTx[],
  fixedBillNames: Set<string>,
  currentMonth: string
): Recurrence[] {
  const windowMonths = [currentMonth, ...previousMonths(currentMonth, RECURRENCE_WINDOW_MONTHS)];
  const groups = new Map<string, RecurrenceTx[]>();
  for (const tx of transactions) {
    if (tx.type !== "despesa") continue;
    if (!DATE_RE.test(tx.date)) continue;
    if (tx.installment_plan_id !== null && tx.installment_plan_id !== undefined) continue;
    const key = normalizeName(tx.description);
    if (fixedBillNames.has(key)) continue;
    if (!windowMonths.includes(monthOf(tx.date))) continue;
    const group = groups.get(key) ?? [];
    group.push(tx);
    groups.set(key, group);
  }
  const out: Recurrence[] = [];
  for (const group of groups.values()) {
    const months = new Set(group.map((t) => monthOf(t.date)));
    if (months.size < RECURRENCE_MIN_MONTHS) continue;
    const amounts = group.map((t) => Number(t.amount));
    const med = median(amounts);
    if (!amounts.every((v) => Math.abs(v - med) <= med * RECURRENCE_TOLERANCE + 1e-9)) continue;
    out.push({
      name: mostCommon(group.map((t) => t.description)),
      amount: Math.round(med * 100) / 100,
      day: mostCommon(group.map((t) => Number(t.date.slice(8, 10)))),
      months: months.size,
      category: mostCommon(group.map((t) => t.category ?? "Diversos")),
    });
  }
  return out.sort((a, b) => b.amount - a.amount).slice(0, MAX_RECURRENCES);
}

/**
 * A recorrência que casa com o gasto que acabou de ser salvo: mesma
 * descrição normalizada. Só despesa casa — receita nunca é recorrência.
 */
export function findRecurrenceForExpense(
  recurrences: Recurrence[],
  expense: { type: string; description: string }
): Recurrence | null {
  if (expense.type !== "despesa") return null;
  const key = normalizeName(expense.description);
  return recurrences.find((r) => normalizeName(r.name) === key) ?? null;
}

/** Valida uma recorrência lida do estado guardado (telegram_pending
 * ou Map): mesma tolerância do normalizeSaveState — sem isso um
 * estado corrompido quebraria o callback. */
export function isRecurrenceLike(value: unknown): value is Recurrence {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.name === "string" &&
    r.name.length > 0 &&
    typeof r.amount === "number" &&
    Number.isFinite(r.amount) &&
    r.amount > 0 &&
    typeof r.day === "number" &&
    Number.isInteger(r.day) &&
    r.day >= 1 &&
    r.day <= 31 &&
    typeof r.months === "number" &&
    Number.isInteger(r.months) &&
    r.months >= RECURRENCE_MIN_MONTHS &&
    typeof r.category === "string" &&
    r.category.length > 0
  );
}

/** Linha acrescentada à resposta do "Salvei ✅" quando o gasto casa
 * com uma recorrência e ainda não existe conta fixa com esse nome. */
export function recurrenceQuestionLine(): string {
  return "Parece uma conta que você paga todo mês — quer que eu crie como conta fixa?";
}

/** Resposta do [Criar conta fixa]: a conta foi criada no back-end. */
export function recurrenceCreatedText(r: Recurrence): string {
  return `Pronto, criei a conta fixa ${r.name} de ${formatBRL(r.amount)}, todo dia ${r.day}.`;
}

/** "2026-12" -> "2026-09" (início da janela de detecção). */
export function recurrenceWindowStart(currentMonth: string): string {
  return `${addMonthsToKey(currentMonth, -RECURRENCE_WINDOW_MONTHS)}-01`;
}
