// Radar proativo (v1.11a): alertas determinísticos na hora de salvar,
// sem IA e sem custo do limite diário. Puro e testável — não depende de
// Telegram, Gemini, rede ou banco (tests/radar.test.ts).
//
// O que o radar avisa, na hora de salvar um gasto único:
//   1. Cobrança duplicada suspeita — mesmo tipo, mesmo valor e mesma
//      descrição normalizada nos últimos 7 dias (janela RADAR_DUPLICATE_WINDOW_DAYS).
//      Só avisa; nunca apaga nada sozinho. O usuário decide com [Manter] / [Desfazer].
//   2. Orçamento por categoria em 50% / 75% / 100% — quando o gasto cruza
//      um patamar no mês. Só dispara se houver orçamento cadastrado.
//   3. Ritmo de essenciais — se os essenciais do mês já passaram do
//      esperado para o dia, dada a soma dos orçamentos de essenciais.
//      Também aparece na resposta de "quanto gastei esse mês?".
//
// Limitação honesta: a checagem usa os lançamentos do mês corrente
// (getMonthData). Uma duplicada de fim do mês anterior, repetida nos
// primeiros dias do mês seguinte, não é detectada.
import { isEssentialCategory } from "./categories.js";
import { formatBRL, type ParsedExpense } from "./parse.js";

/** Janela da duplicada: 7 dias (default decidido por Bender; ajustável). */
export const RADAR_DUPLICATE_WINDOW_DAYS = 7;

/** Patamares de alerta de orçamento, em % do limite mensal. */
export const RADAR_BUDGET_THRESHOLDS = [50, 75, 100] as const;

export interface RadarTransaction {
  id: string;
  type: "receita" | "despesa";
  description: string;
  amount: number;
  category: string;
  date: string; // YYYY-MM-DD
}

export interface RadarBudget {
  category: string;
  monthly_limit: number;
  /** Gasto acumulado da categoria no mês, JÁ incluindo o gasto salvo agora. */
  spent: number;
}

/** Normalização de descrição para comparar gastos (minúsculas, sem acento/pontuação). */
function normalizeDesc(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function daysBetween(aIso: string, bIso: string): number {
  const a = Date.parse(`${aIso}T00:00:00Z`);
  const b = Date.parse(`${bIso}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return Number.POSITIVE_INFINITY;
  return Math.round((b - a) / 86_400_000);
}

/**
 * A transação anterior suspeita de ser a mesma cobrança: mesmo tipo,
 * mesmo valor, mesma descrição normalizada, dentro da janela de 7 dias
 * antes da data do gasto (nunca depois dela), excluindo o próprio
 * lançamento recém-salvo.
 */
export function findDuplicate(
  expense: ParsedExpense,
  transactions: RadarTransaction[],
  savedTransactionId: string
): RadarTransaction | null {
  const wantDesc = normalizeDesc(expense.description);
  for (const t of transactions) {
    if (t.id === savedTransactionId) continue;
    if (t.type !== expense.type) continue;
    if (Number(t.amount) !== expense.amount) continue;
    if (normalizeDesc(t.description) !== wantDesc) continue;
    const gap = daysBetween(t.date, expense.date);
    if (gap < 0 || gap > RADAR_DUPLICATE_WINDOW_DAYS) continue;
    return t;
  }
  return null;
}

/**
 * Maior patamar de orçamento cruzado POR ESTE gasto (0 = nenhum).
 * `spent` é o gasto acumulado da categoria no mês, já incluindo o gasto
 * salvo agora; o anterior é `spent - amount`. Só vale para despesa com
 * orçamento cadastrado e limite positivo. Se já estava acima do patamar
 * antes deste gasto, não dispara de novo.
 */
export function budgetThresholdCrossed(expense: ParsedExpense, budgets: RadarBudget[]): number {
  if (expense.type !== "despesa") return 0;
  const budget = budgets.find((b) => b.category === expense.category);
  if (!budget || !(Number(budget.monthly_limit) > 0)) return 0;
  const limit = Number(budget.monthly_limit);
  const post = Number(budget.spent);
  const pre = post - expense.amount;
  let crossed = 0;
  for (const pct of RADAR_BUDGET_THRESHOLDS) {
    if (pre < (limit * pct) / 100 && post >= (limit * pct) / 100) crossed = pct;
  }
  return crossed;
}

/** Dias do mês de `todayIso` (YYYY-MM-DD), para o cálculo do ritmo. */
export function daysInMonthOf(todayIso: string): number {
  const [y, m] = todayIso.split("-").map(Number);
  if (!y || !m) return 30;
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/**
 * Linha do ritmo de essenciais, ou null quando não há o que avisar:
 * sem orçamento de essenciais cadastrado, ou gasto dentro do esperado.
 * Esperado até hoje = (dia do mês / dias do mês) × soma dos orçamentos
 * de categorias essenciais.
 */
export function essentialsPaceLine(
  byCategory: { category: string; total: number }[],
  budgets: RadarBudget[],
  todayIso: string
): string | null {
  const essentialBudgetsTotal = budgets
    .filter((b) => isEssentialCategory(b.category))
    .reduce((s, b) => s + Number(b.monthly_limit), 0);
  if (!(essentialBudgetsTotal > 0)) return null;
  const essentialsSpent = byCategory
    .filter((c) => isEssentialCategory(c.category))
    .reduce((s, c) => s + Number(c.total), 0);
  const day = Number(todayIso.split("-")[2] ?? 1);
  const expected = (day / daysInMonthOf(todayIso)) * essentialBudgetsTotal;
  if (essentialsSpent <= expected) return null;
  return (
    `⚠️ Ritmo: essenciais já somam ${formatBRL(essentialsSpent)} — ` +
    `acima do esperado para hoje (${formatBRL(expected)}).`
  );
}

export interface RadarSaveAlerts {
  /** Linhas de alerta para anexar à mensagem "Salvei ✅". */
  lines: string[];
  /** True quando há duplicada suspeita (teclado ganha o botão [Manter]). */
  duplicate: boolean;
}

/**
 * Todos os alertas do radar para um gasto recém-salvo, a partir dos dados
 * do mês (transações + orçamentos, como devolve o getMonthData).
 */
export function radarSaveAlerts(
  expense: ParsedExpense,
  month: { transactions: RadarTransaction[]; byCategory: { category: string; total: number }[]; budgets: RadarBudget[] },
  savedTransactionId: string,
  todayIso: string
): RadarSaveAlerts {
  const lines: string[] = [];
  const dup = findDuplicate(expense, month.transactions, savedTransactionId);
  if (dup) {
    lines.push(
      `⚠️ Pode ser duplicado: já existe um gasto igual (${formatBRL(Number(dup.amount))} · ${dup.description} · ${dup.date}).`
    );
  }
  if (expense.type === "despesa") {
    const crossed = budgetThresholdCrossed(expense, month.budgets);
    if (crossed > 0) {
      const budget = month.budgets.find((b) => b.category === expense.category)!;
      const monthName = monthNamePtShort(expense.date.slice(0, 7));
      lines.push(
        crossed >= 100
          ? `⚠️ ${expense.category} estourou o orçamento de ${monthName} (${formatBRL(Number(budget.spent))} de ${formatBRL(Number(budget.monthly_limit))}).`
          : `⚠️ ${expense.category} chegou a ${crossed}% do orçamento de ${monthName} (${formatBRL(Number(budget.spent))} de ${formatBRL(Number(budget.monthly_limit))}).`
      );
    }
    if (isEssentialCategory(expense.category)) {
      const pace = essentialsPaceLine(month.byCategory, month.budgets, todayIso);
      if (pace) lines.push(pace);
    }
  }
  return { lines, duplicate: dup !== null };
}

const MONTH_NAMES_SHORT = [
  "janeiro", "fevereiro", "março", "abril", "maio", "junho",
  "julho", "agosto", "setembro", "outubro", "novembro", "dezembro",
];

function monthNamePtShort(month: string): string {
  const m = Number(month.split("-")[1] ?? 1);
  return MONTH_NAMES_SHORT[(m >= 1 && m <= 12 ? m : 1) - 1];
}

/** Anexa as linhas de alerta a uma mensagem base (ex.: "Salvei ✅ ..."). */
export function appendRadarLines(base: string, lines: string[]): string {
  if (lines.length === 0) return base;
  return `${base}\n\n${lines.join("\n")}`;
}
