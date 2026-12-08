// Contas fixas com lembrete (v1.12.0): lógica pura e testável — não
// depende de Telegram, Gemini, rede ou banco (tests/fixedBills.test.ts).
//
// Uma conta fixa tem nome, valor, dia do vencimento (1–31) e categoria de
// despesa. O vencimento do mês é o dia, travado no último dia do mês
// (dia 31 em fevereiro vira 28/29). A conta é "paga" no mês quando
// last_paid_month é o mês corrente.
//
// O lembrete avisa contas ativas, não pagas no mês, que vencem nos
// próximos REMINDER_DAYS_AHEAD dias ou já venceram. Determinístico, sem
// IA e sem custo do limite diário.
import { formatBRL } from "./parse.js";

export interface FixedBill {
  id: string;
  name: string;
  amount: number;
  due_day: number;
  category: string;
  is_active: boolean;
  last_paid_month: string | null;
}

/** Contas que entram no lembrete: vencem em até 3 dias ou já venceram. */
export const REMINDER_DAYS_AHEAD = 3;

export function daysInMonthOf(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Data de vencimento da conta num mês (YYYY-MM), travada no fim do mês. */
export function dueDateIso(bill: FixedBill, month: string): string {
  const [y, m] = month.split("-").map(Number);
  const day = Math.min(bill.due_day, daysInMonthOf(y, m));
  return `${y}-${String(m).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export type BillStatus =
  | { status: "paga"; dueIso: string; days: 0 }
  | { status: "vence_hoje"; dueIso: string; days: 0 }
  | { status: "vence_em"; dueIso: string; days: number }
  | { status: "vencida"; dueIso: string; days: number };

function daysBetween(aIso: string, bIso: string): number {
  const ms = Date.parse(`${bIso}T00:00:00Z`) - Date.parse(`${aIso}T00:00:00Z`);
  return Math.round(ms / 86_400_000);
}

/** Status da conta hoje (todayIso = YYYY-MM-DD, Brasília). */
export function billStatus(bill: FixedBill, todayIso: string): BillStatus {
  const month = todayIso.slice(0, 7);
  const dueIso = dueDateIso(bill, month);
  if (bill.last_paid_month === month) return { status: "paga", dueIso, days: 0 };
  const diff = daysBetween(todayIso, dueIso);
  if (diff === 0) return { status: "vence_hoje", dueIso, days: 0 };
  if (diff > 0) return { status: "vence_em", dueIso, days: diff };
  return { status: "vencida", dueIso, days: -diff };
}

/** Contas que entram no lembrete de hoje: ativas, não pagas no mês, com
 * vencimento em até REMINDER_DAYS_AHEAD dias ou já vencidas. */
export function billsToRemind(bills: FixedBill[], todayIso: string, daysAhead: number = REMINDER_DAYS_AHEAD): FixedBill[] {
  return bills
    .filter((b) => b.is_active)
    .filter((b) => {
      const s = billStatus(b, todayIso);
      return s.status === "vence_hoje" || s.status === "vencida" || (s.status === "vence_em" && s.days <= daysAhead);
    })
    .sort((a, b) => a.due_day - b.due_day);
}

function statusLine(bill: FixedBill, todayIso: string): string {
  const s = billStatus(bill, todayIso);
  const base = `• ${bill.name} — ${formatBRL(Number(bill.amount))} · ${bill.category} · dia ${bill.due_day}`;
  switch (s.status) {
    case "paga":
      return `${base} — paga em ${todayIso.slice(0, 7)} ✓`;
    case "vence_hoje":
      return `${base} — vence hoje`;
    case "vence_em":
      return `${base} — vence em ${s.days} dia${s.days === 1 ? "" : "s"} (${s.dueIso.slice(8, 10)}/${s.dueIso.slice(5, 7)})`;
    case "vencida":
      return `${base} — vencida há ${s.days} dia${s.days === 1 ? "" : "s"} (${s.dueIso.slice(8, 10)}/${s.dueIso.slice(5, 7)})`;
  }
}

/** Texto do /contas: todas as contas ativas, ordenadas pelo dia. */
export function formatBillsList(bills: FixedBill[], todayIso: string): string {
  const active = bills.filter((b) => b.is_active).sort((a, b) => a.due_day - b.due_day);
  if (active.length === 0) return "Você ainda não tem contas fixas. Cadastre no app, na aba Contas fixas.";
  return `Contas fixas:\n${active.map((b) => statusLine(b, todayIso)).join("\n")}`;
}

/** Texto do lembrete diário (só contas que vencem ou venceram). */
export function formatReminderMessage(bills: FixedBill[], todayIso: string): string | null {
  const due = billsToRemind(bills, todayIso);
  if (due.length === 0) return null;
  const lines = due.map((b) => statusLine(b, todayIso));
  return `🔔 Contas fixas vencendo:\n${lines.join("\n")}\n\nToque em Pagar para registrar o pagamento.`;
}
