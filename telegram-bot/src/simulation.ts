// Simulação "posso comprar isso?" (v1.18.0, inspiração Visor): conta
// determinística, sem IA. Puro e testável — não depende de Telegram,
// Gemini ou rede. Reusa computeProjection (v1.17.0), computeSafeToSpend
// (v1.15.0) e splitAmount (v1.13.0).
//
//   À vista (N = 1): cabe se preço <= safeMonth ("quanto posso gastar
//   no mês"); sobraDepois = safeMonth − preço.
//   Parcelado (N = 2..48): cabe se o saldo projetado em 12 meses COM
//   as N parcelas novas >= 0. As parcelas entram nos meses 0..N-1 a
//   partir do mês atual; só as que caem nos próximos 12 meses pesam na
//   projeção (N <= 12 pesa o total; N > 12 pesa só as 12 primeiras).
//   Se não cabe: sugere o menor N (até 48) em que caberia, ou diz que
//   nem em 48x cabe.
//
// O plano hipotético nunca é salvo: a simulação só calcula.
import { computeProjection, type FutureInstallment, type ProjectionInput } from "./projection.js";
import { computeSafeToSpend } from "./safeToSpend.js";
import { splitAmount } from "./installments.js";

export interface SimulationInput extends ProjectionInput {
  /** Despesas do mês atual (para o safeMonth). */
  spentMonth: number;
  /** Contas fixas ativas não pagas no mês (para o safeMonth). */
  unpaidFixed: number;
  /** Preço da compra (> 0). */
  amount: number;
  /** Parcelas 1..48 (1 = à vista). */
  installments: number;
}

export interface SimulationResult {
  hasIncome: boolean;
  amount: number;
  installments: number;
  /** Valor da 1ª parcela (o preço, quando à vista). */
  installmentAmount: number;
  fits: boolean;
  /** À vista: quanto sobra no mês depois da compra (pode ser negativo). */
  remainingMonth: number;
  /** À vista: quanto dá por dia depois da compra. */
  remainingDay: number;
  daysLeft: number;
  safeMonth: number;
  /** Saldo projetado em 12 meses sem a compra. */
  projected12: number;
  /** Saldo projetado em 12 meses com a compra. */
  projected12WithPlan: number;
  /** Menor N (2..48) em que caberia, quando não cabe; null se nem 48x. */
  suggestedInstallments: number | null;
  /** Parcela do N sugerido. */
  suggestedInstallmentAmount: number | null;
  /** Saldo em 12 meses com 48x, quando nem 48x cabe. */
  projected12At48: number | null;
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

/**
 * Soma das parcelas do plano hipotético que caem nos próximos 12 meses
 * (meses 0..11 a partir do mês atual). N <= 12 pesa o total; N > 12
 * pesa só as 12 primeiras — por isso o peso não cresce com N e a
 * busca pela sugestão é monótona.
 */
export function hypotheticalBurden12(amount: number, n: number): number {
  const total = splitAmount(amount, n)
    .slice(0, 12)
    .reduce((s, v) => s + v, 0);
  // Soma em centavos para não vazar erro de ponto flutuante (ex.:
  // 11×1666,66 + 1666,74 tem que dar exatamente 20000,00).
  return Math.round(total * 100) / 100;
}

export function simulatePurchase(input: SimulationInput, todayIso: string, currentMonth: string): SimulationResult {
  const base = computeProjection(
    {
      currentBalance: input.currentBalance,
      monthlyIncome: input.monthlyIncome,
      fixedBillsMonthly: input.fixedBillsMonthly,
      variableMonthlyAverage: input.variableMonthlyAverage,
      monthsWithHistory: input.monthsWithHistory,
      futureInstallments: input.futureInstallments,
    },
    todayIso,
    currentMonth
  );
  const safe = computeSafeToSpend(
    { income: input.monthlyIncome, spentMonth: input.spentMonth, unpaidFixed: input.unpaidFixed },
    todayIso
  );
  const installmentAmount =
    input.installments === 1 ? input.amount : splitAmount(input.amount, input.installments)[0];
  const out: SimulationResult = {
    hasIncome: base.hasIncome,
    amount: input.amount,
    installments: input.installments,
    installmentAmount,
    fits: false,
    remainingMonth: 0,
    remainingDay: 0,
    daysLeft: safe.daysLeft,
    safeMonth: 0,
    projected12: round2(base.projected12),
    projected12WithPlan: round2(base.projected12),
    suggestedInstallments: null,
    suggestedInstallmentAmount: null,
    projected12At48: null,
  };
  if (!base.hasIncome) return out;
  const projected12 = round2(base.projected12);
  const safeMonth = round2(safe.safeMonth);
  const burden = round2(hypotheticalBurden12(input.amount, input.installments));
  const projected12WithPlan = round2(projected12 - burden);
  const fits = input.installments === 1 ? input.amount <= safeMonth : projected12WithPlan >= 0;
  let suggestedInstallments: number | null = null;
  let suggestedInstallmentAmount: number | null = null;
  let projected12At48: number | null = null;
  if (!fits) {
    for (let n = 2; n <= 48; n++) {
      if (round2(projected12 - hypotheticalBurden12(input.amount, n)) >= 0) {
        suggestedInstallments = n;
        suggestedInstallmentAmount = splitAmount(input.amount, n)[0];
        break;
      }
    }
    if (suggestedInstallments === null) {
      projected12At48 = round2(projected12 - hypotheticalBurden12(input.amount, 48));
    }
  }
  return {
    ...out,
    hasIncome: true,
    fits,
    remainingMonth: round2(safeMonth - input.amount),
    remainingDay: round2((safeMonth - input.amount) / safe.daysLeft),
    safeMonth,
    projected12,
    projected12WithPlan,
    suggestedInstallments,
    suggestedInstallmentAmount,
    projected12At48,
  };
}
