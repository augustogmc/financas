// Relatório mensal em formato recibo (v1.23.0, inspiração Visor:
// Relatório Mensal em stories). Conta determinística, sem IA. Puro e
// testável — não depende de Telegram, Gemini ou rede.
// O mesmo recibo no app e no bot, com os mesmos números: receitas e
// despesas por categoria, essenciais x não essenciais, contas fixas
// pagas no mês, parcelas do mês e o saldo final. Sem PDF nem imagem
// nesta versão — o recibo é um texto/cartão dentro do app e uma
// mensagem formatada no bot.

import { isEssentialCategory } from "./categories.js";
import { formatDateBr } from "./goalProgress.js";
import { formatBRL } from "./parse.js";
import { monthOf, normalizeName } from "./projection.js";

export interface MonthlyReportTx {
  type: string;
  amount: number;
  category: string;
  description: string;
  /** "YYYY-MM-DD". */
  date: string;
  installment_plan_id?: string | null;
}

export interface MonthlyReport {
  /** "YYYY-MM". */
  month: string;
  totalReceitas: number;
  totalDespesas: number;
  /** Só categorias > 0, ordenadas por valor (maior primeiro). */
  incomeByCategory: { category: string; total: number }[];
  expenseByCategory: { category: string; total: number }[];
  essentials: number;
  nonEssentials: number;
  fixedBillsPaid: { count: number; total: number };
  installments: { count: number; total: number };
  /** Saldo do mês: receitas − despesas. */
  balance: number;
}

const MONTH_NAMES_PT = [
  "janeiro",
  "fevereiro",
  "março",
  "abril",
  "maio",
  "junho",
  "julho",
  "agosto",
  "setembro",
  "outubro",
  "novembro",
  "dezembro",
];

/** "2026-12" -> "dezembro 2026" (devolve o original se o formato for outro). */
export function monthNameLong(month: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  if (!m) return month;
  return `${MONTH_NAMES_PT[Number(m[2]) - 1] ?? m[2]} ${m[1]}`;
}

/** "2026-12" -> "dezembro" (devolve o original se o formato for outro). */
export function monthNameShort(month: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  if (!m) return month;
  return MONTH_NAMES_PT[Number(m[2]) - 1] ?? month;
}

function groupByCategory(
  txs: MonthlyReportTx[],
  type: "receita" | "despesa"
): { category: string; total: number }[] {
  const byCategory = new Map<string, number>();
  for (const t of txs) {
    if (t.type !== type) continue;
    byCategory.set(t.category, (byCategory.get(t.category) ?? 0) + Number(t.amount));
  }
  return [...byCategory.entries()]
    .filter(([, total]) => total > 0)
    .map(([category, total]) => ({ category, total }))
    .sort((a, b) => b.total - a.total);
}

/**
 * Monta o recibo de um mês a partir dos lançamentos do mês (getMonthData)
 * + os nomes das contas fixas da casa. Conta fixa paga = despesa cuja
 * descrição é o nome de uma conta fixa (mesmo critério da projeção
 * v1.17.0) e que não é parcela; parcela = despesa com installment_plan_id.
 * Uma despesa que seja as duas coisas ao mesmo tempo conta só como
 * parcela, para não contar duas vezes.
 */
export function buildMonthlyReport(input: {
  month: string;
  transactions: MonthlyReportTx[];
  fixedBillNames: Set<string>;
}): MonthlyReport {
  const { month, transactions, fixedBillNames } = input;
  const inMonth = transactions.filter((t) => monthOf(t.date) === month);
  const totalReceitas = inMonth.filter((t) => t.type === "receita").reduce((s, t) => s + Number(t.amount), 0);
  const totalDespesas = inMonth.filter((t) => t.type === "despesa").reduce((s, t) => s + Number(t.amount), 0);
  const expenseByCategory = groupByCategory(inMonth, "despesa");
  const essentials = expenseByCategory
    .filter((c) => isEssentialCategory(c.category))
    .reduce((s, c) => s + c.total, 0);
  let fixedCount = 0;
  let fixedTotal = 0;
  let instCount = 0;
  let instTotal = 0;
  for (const t of inMonth) {
    if (t.type !== "despesa") continue;
    const isInstallment = t.installment_plan_id !== null && t.installment_plan_id !== undefined;
    if (isInstallment) {
      instCount += 1;
      instTotal += Number(t.amount);
      continue;
    }
    if (fixedBillNames.has(normalizeName(t.description))) {
      fixedCount += 1;
      fixedTotal += Number(t.amount);
    }
  }
  return {
    month,
    totalReceitas,
    totalDespesas,
    incomeByCategory: groupByCategory(inMonth, "receita"),
    expenseByCategory,
    essentials,
    nonEssentials: totalDespesas - essentials,
    fixedBillsPaid: { count: fixedCount, total: fixedTotal },
    installments: { count: instCount, total: instTotal },
    balance: totalReceitas - totalDespesas,
  };
}

const DIVIDER = "------------------------------";

/** O recibo em texto — o mesmo no app (cartão monoespaçado) e no bot. */
export function formatMonthlyReport(report: MonthlyReport, todayIso: string): string {
  const lines: string[] = [DIVIDER, `RECIBO — ${monthNameLong(report.month)}`, DIVIDER];
  if (report.totalReceitas <= 0 && report.totalDespesas <= 0) {
    lines.push(`Nenhum lançamento em ${monthNameShort(report.month)}.`);
  } else {
    lines.push(`RECEITAS — ${formatBRL(report.totalReceitas)}`);
    for (const c of report.incomeByCategory) lines.push(`  ${c.category} — ${formatBRL(c.total)}`);
    lines.push(`DESPESAS — ${formatBRL(report.totalDespesas)}`);
    for (const c of report.expenseByCategory) lines.push(`  ${c.category} — ${formatBRL(c.total)}`);
    lines.push(`Essenciais ${formatBRL(report.essentials)} · Não essenciais ${formatBRL(report.nonEssentials)}`);
  }
  lines.push(
    `Contas fixas pagas: ${report.fixedBillsPaid.count} (${formatBRL(report.fixedBillsPaid.total)})`,
    `Parcelas do mês: ${report.installments.count} (${formatBRL(report.installments.total)})`,
    DIVIDER,
    `SALDO DO MÊS — ${formatBRL(report.balance)}`,
    DIVIDER,
    `Gerado em ${formatDateBr(todayIso)}`
  );
  return lines.join("\n");
}
