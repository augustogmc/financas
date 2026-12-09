// Testes da simulação "posso comprar isso?" (v1.18.0). Tudo puro e
// determinístico: nenhum teste chama IA, Telegram ou rede.
// Roda com: npm test
import assert from "node:assert/strict";
import { test } from "node:test";
import { hypotheticalBurden12, simulatePurchase, type SimulationInput } from "../src/simulation.js";

// Base: saldo atual 1000; renda 4800; fixas 120/mês; média variável
// 900/mês. Líquido mensal: 4800 − 120 − 900 = 3780.
// Projeção em 12 meses sem a compra: 1000 + 12×3780 − 90 = 46270.
// safeMonth: 4800 − 0 − 0 = 4800; dias restantes em 08/12: 24.
function baseInput(overrides: Partial<SimulationInput> = {}): SimulationInput {
  return {
    currentBalance: 1000,
    monthlyIncome: 4800,
    fixedBillsMonthly: 120,
    variableMonthlyAverage: 900,
    monthsWithHistory: 3,
    futureInstallments: [
      { date: "2026-12-20", amount: 30 },
      { date: "2027-01-08", amount: 30 },
      { date: "2027-02-08", amount: 30 },
    ],
    spentMonth: 0,
    unpaidFixed: 0,
    amount: 2000,
    installments: 1,
    ...overrides,
  };
}

const TODAY = "2026-12-08";
const MONTH = "2026-12";

test("(a) à vista cabe: sobra no mês e por dia", () => {
  const r = simulatePurchase(baseInput({ amount: 2000, installments: 1 }), TODAY, MONTH);
  assert.equal(r.hasIncome, true);
  assert.equal(r.fits, true);
  assert.equal(r.installmentAmount, 2000);
  assert.equal(r.safeMonth, 4800);
  assert.equal(r.remainingMonth, 2800);
  assert.equal(r.remainingDay, 116.67);
  assert.equal(r.daysLeft, 24);
  assert.equal(r.projected12, 46270);
  assert.equal(r.projected12WithPlan, 44270);
  assert.equal(r.suggestedInstallments, null);
});

test("(a2) à vista no limite exato do safeMonth cabe", () => {
  const r = simulatePurchase(baseInput({ amount: 4800, installments: 1 }), TODAY, MONTH);
  assert.equal(r.fits, true);
  assert.equal(r.remainingMonth, 0);
  assert.equal(r.remainingDay, 0);
});

test("(b) à vista não cabe: faltam R$ 200 e sugere 2x", () => {
  const r = simulatePurchase(baseInput({ amount: 5000, installments: 1 }), TODAY, MONTH);
  assert.equal(r.fits, false);
  assert.equal(r.remainingMonth, -200);
  assert.equal(r.projected12WithPlan, 41270);
  assert.equal(r.suggestedInstallments, 2);
  assert.equal(r.suggestedInstallmentAmount, 2500);
});

test("(c) parcelado cabe: só as parcelas do ano pesam na projeção", () => {
  const r = simulatePurchase(baseInput({ amount: 20000, installments: 12 }), TODAY, MONTH);
  assert.equal(r.fits, true);
  assert.equal(r.installmentAmount, 1666.66);
  assert.equal(r.projected12WithPlan, 26270);
  assert.equal(r.suggestedInstallments, null);
});

test("(d) parcelado não cabe + sugestão de N (projeção 6000, compra 20000)", () => {
  const r = simulatePurchase(
    baseInput({
      currentBalance: 0,
      monthlyIncome: 1000,
      fixedBillsMonthly: 100,
      variableMonthlyAverage: 400,
      futureInstallments: [],
      amount: 20000,
      installments: 12,
    }),
    TODAY,
    MONTH
  );
  assert.equal(r.projected12, 6000);
  assert.equal(r.fits, false);
  assert.equal(r.projected12WithPlan, -14000);
  // Em 39x o peso em 12 meses é 6153,84 (não cabe); em 40x é 6000,00 (cabe no zero).
  assert.equal(r.suggestedInstallments, 40);
  assert.equal(r.suggestedInstallmentAmount, 500);
  assert.equal(r.projected12At48, null);
});

test("(e) nem em 48x cabe: projeção 670, compra 50000", () => {
  const r = simulatePurchase(
    baseInput({
      variableMonthlyAverage: 4700,
      amount: 50000,
      installments: 12,
    }),
    TODAY,
    MONTH
  );
  assert.equal(r.projected12, 670);
  assert.equal(r.fits, false);
  assert.equal(r.suggestedInstallments, null);
  // 48x: 12 parcelas de R$ 1041,66 = R$ 12499,92; 670 − 12499,92.
  assert.equal(r.projected12At48, -11829.92);
});

test("(f) sem renda não há simulação", () => {
  const r = simulatePurchase(baseInput({ monthlyIncome: null }), TODAY, MONTH);
  assert.equal(r.hasIncome, false);
  assert.equal(r.fits, false);
  assert.equal(r.suggestedInstallments, null);
});

test("peso hipotético em 12 meses: N <= 12 pesa o total, N > 12 só as 12 primeiras", () => {
  assert.equal(hypotheticalBurden12(20000, 12), 20000);
  assert.equal(hypotheticalBurden12(20000, 6), 20000);
  // 48x de 20000: 12 parcelas de R$ 416,66 = R$ 4999,92.
  assert.equal(hypotheticalBurden12(20000, 48), 4999.92);
  // 24x de 1200: 12 parcelas de R$ 50,00.
  assert.equal(hypotheticalBurden12(1200, 24), 600);
});
