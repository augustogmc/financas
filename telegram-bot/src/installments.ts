// Parcelas manuais com plano de parcelamento (v1.13.0).
// Lógica pura e testável (tests/installments.test.ts) — não depende de
// Telegram, Gemini, rede ou banco. O servidor (backend.ts) importa este
// módulo, como radar e fixedBills.
import { formatBRL } from "./parse.js";

export interface InstallmentPlanLike {
  id: string;
  description: string;
  category: string;
  total_amount: number;
  installments_total: number;
  installment_amount: number;
  start_date: string; // YYYY-MM-DD (data da 1ª parcela)
  is_active: boolean;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** "Geladeira (3/12)". */
export function formatInstallmentDescription(description: string, n: number, total: number): string {
  return `${description} (${n}/${total})`;
}

function daysInMonth(year: number, month0: number): number {
  return new Date(Date.UTC(year, month0 + 1, 0)).getUTCDate();
}

/**
 * Soma a meses com clamp do dia (31 de jan -> 28/29 de fev). Devolve
 * YYYY-MM-DD. startDate tem que ser uma data válida.
 */
export function addMonthsClamped(startDate: string, months: number): string {
  const [y, m, d] = startDate.split("-").map(Number);
  const targetMonth = m - 1 + months;
  const year = y + Math.floor(targetMonth / 12);
  const month0 = ((targetMonth % 12) + 12) % 12;
  const day = Math.min(d, daysInMonth(year, month0));
  return `${year}-${String(month0 + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Datas das N parcelas a partir da data da 1ª parcela. */
export function installmentDates(startDate: string, total: number): string[] {
  const dates: string[] = [];
  for (let i = 0; i < total; i++) dates.push(addMonthsClamped(startDate, i));
  return dates;
}

/**
 * Divide o total em N parcelas em centavos: as N-1 primeiras recebem o
 * valor base (total/N arredondado para baixo) e a última absorve o
 * resto, para a soma fechar exata. Ex.: R$ 100 em 3x ->
 * [33.33, 33.33, 33.34]. Devolve valores em reais com 2 casas.
 */
export function splitAmount(total: number, n: number): number[] {
  const totalCents = Math.round(total * 100);
  const base = Math.floor(totalCents / n);
  const amounts: number[] = [];
  for (let i = 0; i < n; i++) {
    amounts.push(i === n - 1 ? (base + (totalCents - base * n)) / 100 : base / 100);
  }
  return amounts;
}

/**
 * Progresso do plano numa data: quantas parcelas já venceram (data <=
 * hoje, incluindo hoje), qual é a próxima e quando vence. Planos
 * inativos devolvem o progresso até a data mesmo assim (a lista do app
 * mostra "encerrado" pelo is_active).
 */
export function planProgress(
  plan: InstallmentPlanLike,
  today: string
): { current: number; total: number; nextDate: string | null; nextAmount: number | null } {
  const dates = installmentDates(plan.start_date, plan.installments_total);
  const amounts = splitAmount(plan.total_amount, plan.installments_total);
  let current = 0;
  for (const d of dates) if (d <= today) current++;
  const nextIdx = current < dates.length ? current : -1;
  return {
    current,
    total: plan.installments_total,
    nextDate: nextIdx >= 0 ? dates[nextIdx] : null,
    nextAmount: nextIdx >= 0 ? amounts[nextIdx] : null,
  };
}

/** Uma linha com o plano: "Geladeira · 12x de R$ 100,00 · parcela 3 de 12 · próxima R$ 100,00 em 08/01". */
export function formatPlanLine(plan: InstallmentPlanLike, today: string): string {
  const p = planProgress(plan, today);
  const base = `${plan.description} · ${plan.installments_total}x de ${formatBRL(plan.installment_amount)} · parcela ${p.current} de ${p.total}`;
  if (p.nextDate) {
    const [y, m, d] = p.nextDate.split("-");
    return `${base} · próxima ${formatBRL(p.nextAmount ?? 0)} em ${d}/${m}`;
  }
  return `${base} · concluído`;
}

/**
 * Detecta menção a parcelamento no texto mascarado do usuário:
 * "em 12x", "12x", "em 12 vezes", "em 12 parcelas", "parcelado em 12".
 * Devolve o nº de parcelas (2–48) ou null. O valor total vem do gasto
 * extraído pelo Gemini; a contagem é determinística (sem IA).
 */
export function parseInstallmentMention(text: string): number | null {
  if (typeof text !== "string") return null;
  const patterns = [
    /parcelad[oa]\s+em\s+(\d{1,2})\b/i,
    /em\s+(\d{1,2})\s*x\b/i,
    /em\s+(\d{1,2})\s+vezes\b/i,
    /em\s+(\d{1,2})\s+parcelas?\b/i,
    /(\d{1,2})\s*x\b/i,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n >= 2 && n <= 48) return n;
    }
  }
  return null;
}
