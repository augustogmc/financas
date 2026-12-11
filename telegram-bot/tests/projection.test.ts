import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addMonthsToKey,
  classifyVariableExpense,
  computeProjection,
  futureInstallmentsTotal,
  isFixedBillPayment,
  isInstallmentExpense,
  isPluggyBillPayment,
  previousMonths,
  selectFutureInstallments,
  variableAverage,
  type ProjectionTx,
} from "../src/projection.js";

const NAMES = new Set(["aluguel teste", "internet"]);

function tx(partial: Partial<ProjectionTx> & { date: string }): ProjectionTx {
  return {
    type: "despesa",
    amount: 0,
    description: "",
    installment_plan_id: null,
    ...partial,
  };
}

test("(a) projeção com renda, fixas, média variável e parcelas futuras", () => {
  // Saldo atual 1000; renda 4800; fixas 120/mês; média variável 900/mês.
  // Líquido mensal: 4800 − 120 − 900 = 3780.
  // Parcelas futuras: 30 em 2026-12-20, 30 em 2027-01-08, 30 em 2027-02-08.
  const future = [
    { date: "2026-12-20", amount: 30 },
    { date: "2027-01-08", amount: 30 },
    { date: "2027-02-08", amount: 30 },
  ];
  const r = computeProjection(
    {
      currentBalance: 1000,
      monthlyIncome: 4800,
      fixedBillsMonthly: 120,
      variableMonthlyAverage: 900,
      monthsWithHistory: 3,
      futureInstallments: future,
    },
    "2026-12-08",
    "2026-12"
  );
  assert.equal(r.hasIncome, true);
  assert.equal(r.hasHistory, true);
  assert.equal(r.futureInstallments12, 90);
  // 3 meses: 1000 + 3×3780 − 90 (dez+jan+fev) = 12250
  assert.equal(r.projected3, 12250);
  // 6 meses: 1000 + 6×3780 − 90 = 23590
  assert.equal(r.projected6, 23590);
  // 12 meses: 1000 + 12×3780 − 90 = 46270
  assert.equal(r.projected12, 46270);
});

test("(b) sem renda não há projeção", () => {
  const r = computeProjection(
    {
      currentBalance: 1000,
      monthlyIncome: null,
      fixedBillsMonthly: 120,
      variableMonthlyAverage: 900,
      monthsWithHistory: 3,
      futureInstallments: [],
    },
    "2026-12-08",
    "2026-12"
  );
  assert.equal(r.hasIncome, false);
  assert.equal(r.projected3, 0);
  assert.equal(r.projected6, 0);
  assert.equal(r.projected12, 0);
});

test("(c) sem histórico a média é zero e o aviso cabe ao card/bot", () => {
  const { average, monthsWithHistory } = variableAverage([], NAMES, "2026-12");
  assert.equal(average, 0);
  assert.equal(monthsWithHistory, 0);
  const r = computeProjection(
    {
      currentBalance: 500,
      monthlyIncome: 4800,
      fixedBillsMonthly: 120,
      variableMonthlyAverage: average,
      monthsWithHistory,
      futureInstallments: [],
    },
    "2026-12-08",
    "2026-12"
  );
  assert.equal(r.hasHistory, false);
  // Líquido mensal sem média: 4800 − 120 = 4680; 3 meses: 500 + 3×4680.
  assert.equal(r.projected3, 14540);
});

test("média variável usa os últimos 3 meses completos, só os meses com dados", () => {
  const list: ProjectionTx[] = [
    tx({ date: "2026-09-10", amount: 600, description: "Mercado" }),
    tx({ date: "2026-10-05", amount: 900, description: "Mercado" }),
    // Novembro sem gasto variável: não entra na média.
    // Dezembro é o mês atual: não entra (não é mês completo).
    tx({ date: "2026-12-02", amount: 10000, description: "Mercado" }),
    // Conta fixa paga e parcela não são variáveis.
    tx({ date: "2026-09-09", amount: 120, description: "Aluguel teste" }),
    tx({ date: "2026-10-09", amount: 120, description: "Aluguel teste" }),
    tx({ date: "2026-09-15", amount: 30, description: "Geladeira (1/3)", installment_plan_id: "plan-1" }),
    tx({ date: "2026-10-15", amount: 30, description: "Geladeira (2/3)", installment_plan_id: "plan-1" }),
  ];
  const { average, monthsWithHistory } = variableAverage(list, NAMES, "2026-12");
  assert.equal(monthsWithHistory, 2);
  assert.equal(average, 750); // (600 + 900) / 2
});

test("(d) classificação variável × fixa × parcela", () => {
  // Variável: despesa comum, sem plano e sem nome de conta fixa.
  assert.equal(classifyVariableExpense(tx({ date: "2026-11-10", amount: 45, description: "Mercado" }), NAMES), true);
  // Conta fixa: descrição igual ao nome da conta (insensível a caixa/espaço).
  const fixed = tx({ date: "2026-11-09", amount: 120, description: "  ALUGUEL Teste " });
  assert.equal(isFixedBillPayment(fixed, NAMES), true);
  assert.equal(classifyVariableExpense(fixed, NAMES), false);
  // Parcela: installment_plan_id não nulo, mesmo com descrição comum.
  const inst = tx({ date: "2026-11-08", amount: 30, description: "Geladeira (1/3)", installment_plan_id: "plan-1" });
  assert.equal(isInstallmentExpense(inst), true);
  assert.equal(classifyVariableExpense(inst, NAMES), false);
  // Receita nunca é variável.
  assert.equal(classifyVariableExpense(tx({ type: "receita", date: "2026-11-01", amount: 4800, description: "Salário" }), NAMES), false);
});

test("(e) mês com saldo negativo projeta negativo", () => {
  const r = computeProjection(
    {
      currentBalance: -200,
      monthlyIncome: 2000,
      fixedBillsMonthly: 500,
      variableMonthlyAverage: 1800,
      monthsWithHistory: 2,
      futureInstallments: [{ date: "2027-01-10", amount: 100 }],
    },
    "2026-12-08",
    "2026-12"
  );
  // Líquido mensal: 2000 − 500 − 1800 = −300.
  // 3 meses: −200 + 3×(−300) − 100 (parcela de jan) = −1200.
  assert.equal(r.projected3, -1200);
  assert.ok(r.projected6 < 0);
  assert.ok(r.projected12 < 0);
});

test("parcelas futuras: só as que vencem dentro do horizonte e depois de hoje", () => {
  const future = [
    { date: "2026-12-08", amount: 30 }, // hoje: já está no saldo atual
    { date: "2026-12-20", amount: 30 },
    { date: "2027-03-08", amount: 30 }, // fora dos 3 meses
  ];
  assert.equal(futureInstallmentsTotal(future, "2026-12-08", "2026-12", 3), 30);
  assert.equal(futureInstallmentsTotal(future, "2026-12-08", "2026-12", 12), 60);
});

test("meses anteriores atravessam o ano", () => {
  assert.deepEqual(previousMonths("2027-01", 3), ["2026-12", "2026-11", "2026-10"]);
  assert.equal(addMonthsToKey("2026-12", 2), "2027-02");
  assert.equal(addMonthsToKey("2026-12", -1), "2026-11");
});

// --- Parcelas futuras importadas do banco (v1.33.2) --------------------------

test("isPluggyBillPayment: só pagamento de fatura do banco", () => {
  const base = {
    type: "despesa",
    amount: 100,
    date: "2027-01-10",
    description: "",
    installment_plan_id: null,
    source: "pluggy",
  };
  assert.equal(isPluggyBillPayment({ ...base, description: "Pagamento de Fatura" }), true);
  assert.equal(isPluggyBillPayment({ ...base, description: "PGTO FATURA NUBANK" }), true);
  assert.equal(isPluggyBillPayment({ ...base, description: "pagto fatura cartao" }), true);
  assert.equal(isPluggyBillPayment({ ...base, description: "Fatura" }), false);
  assert.equal(isPluggyBillPayment({ ...base, description: "Pagamento de boleto" }), false);
  assert.equal(isPluggyBillPayment({ ...base, description: "Pagamento de Fatura", source: "manual" }), false);
  assert.equal(isPluggyBillPayment({ ...base, description: "Pagamento de Fatura", type: "receita" }), false);
});

test("selectFutureInstallments: futuras do banco entram; fatura e resto ficam fora", () => {
  const rows = [
    tx({ date: "2027-01-08", amount: 30, description: "Airbnb 3/12", source: "pluggy" }),
    tx({ date: "2027-02-08", amount: 30, description: "Pagamento de Fatura", source: "pluggy" }),
    tx({ date: "2027-01-10", amount: 100, description: "Geladeira", installment_plan_id: "plan-1" }),
    tx({ date: "2026-12-01", amount: 50, description: "Compra passada", source: "pluggy" }),
    tx({ date: "2027-03-08", amount: 40, description: "Reembolso", type: "receita", source: "pluggy" }),
  ];
  assert.deepEqual(selectFutureInstallments(rows, "2026-12-08"), [
    { date: "2027-01-08", amount: 30 },
    { date: "2027-01-10", amount: 100 },
  ]);
});

test("projeção: parcelas futuras do banco reduzem o saldo projetado (v1.33.2)", () => {
  // Mesmos números do teste (a): líquido mensal 4800 − 120 − 900 = 3780.
  const future = selectFutureInstallments(
    [
      tx({ date: "2026-12-20", amount: 30, description: "Airbnb 2/12", source: "pluggy" }),
      tx({ date: "2027-01-08", amount: 30, description: "Airbnb 3/12", source: "pluggy" }),
      tx({ date: "2027-02-08", amount: 30, description: "Airbnb 4/12", source: "pluggy" }),
    ],
    "2026-12-08"
  );
  const r = computeProjection(
    {
      currentBalance: 1000,
      monthlyIncome: 4800,
      fixedBillsMonthly: 120,
      variableMonthlyAverage: 900,
      monthsWithHistory: 3,
      futureInstallments: future,
    },
    "2026-12-08",
    "2026-12"
  );
  assert.equal(r.futureInstallments12, 90);
  // 12 meses: 1000 + 12×3780 − 90 = 46270
  assert.equal(r.projected12, 46270);
});
