import assert from "node:assert/strict";
import { test } from "node:test";
import { formatBRL } from "../src/parse.js";
import {
  buildMonthlyReport,
  formatMonthlyReport,
  monthNameLong,
  monthNameShort,
  type MonthlyReportTx,
} from "../src/monthlyReport.js";

function tx(partial: Partial<MonthlyReportTx> = {}): MonthlyReportTx {
  return {
    type: "despesa",
    amount: 100,
    category: "Alimentação",
    description: "Mercado",
    date: "2026-12-09",
    installment_plan_id: null,
    ...partial,
  };
}

const BILLS = new Set(["aluguel", "internet"]);

test("(a) mês com receitas/despesas por categoria e saldo", () => {
  const r = buildMonthlyReport({
    month: "2026-12",
    transactions: [
      tx({ type: "receita", amount: 4800, category: "Salário", description: "Salário", date: "2026-12-05" }),
      tx({ amount: 300, category: "Alimentação", description: "Mercado teste", date: "2026-12-08" }),
      tx({ amount: 80, category: "Lazer e entretenimento", description: "Cinema teste", date: "2026-12-09" }),
    ],
    fixedBillNames: BILLS,
  });
  assert.equal(r.month, "2026-12");
  assert.equal(r.totalReceitas, 4800);
  assert.equal(r.totalDespesas, 380);
  assert.deepEqual(r.incomeByCategory, [{ category: "Salário", total: 4800 }]);
  assert.deepEqual(r.expenseByCategory, [
    { category: "Alimentação", total: 300 },
    { category: "Lazer e entretenimento", total: 80 },
  ]);
  assert.equal(r.balance, 4420);
  assert.equal(r.fixedBillsPaid.count, 0);
  assert.equal(r.installments.count, 0);
});

test("(a) lançamentos de outro mês ficam fora do recibo", () => {
  const r = buildMonthlyReport({
    month: "2026-12",
    transactions: [
      tx({ amount: 300, date: "2026-12-08" }),
      tx({ amount: 999, date: "2026-11-15" }),
      tx({ type: "receita", amount: 500, category: "Freelance", description: "Freela", date: "2027-01-02" }),
    ],
    fixedBillNames: BILLS,
  });
  assert.equal(r.totalDespesas, 300);
  assert.equal(r.totalReceitas, 0);
  assert.deepEqual(r.incomeByCategory, []);
});

test("(b) mês vazio: zeros e mensagem de nenhum lançamento", () => {
  const r = buildMonthlyReport({ month: "2026-12", transactions: [], fixedBillNames: BILLS });
  assert.equal(r.totalReceitas, 0);
  assert.equal(r.totalDespesas, 0);
  assert.equal(r.balance, 0);
  assert.deepEqual(r.incomeByCategory, []);
  assert.deepEqual(r.expenseByCategory, []);
  const text = formatMonthlyReport(r, "2026-12-09");
  assert.match(text, /RECIBO — dezembro 2026/);
  assert.match(text, /Nenhum lançamento em dezembro\./);
  assert.match(text, new RegExp(`SALDO DO MÊS — ${formatBRL(0).replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&")}`));
  assert.match(text, /Gerado em 09\/12\/2026/);
  assert.doesNotMatch(text, /RECEITAS/);
});

test("(c) essenciais x não essenciais", () => {
  const r = buildMonthlyReport({
    month: "2026-12",
    transactions: [
      tx({ amount: 300, category: "Alimentação", description: "Mercado", date: "2026-12-08" }),
      tx({ amount: 80, category: "Lazer e entretenimento", description: "Cinema", date: "2026-12-09" }),
      tx({ amount: 50, category: "Diversos", description: "Presente", date: "2026-12-10" }),
    ],
    fixedBillNames: BILLS,
  });
  assert.equal(r.essentials, 300);
  assert.equal(r.nonEssentials, 130);
  const text = formatMonthlyReport(r, "2026-12-09");
  assert.match(
    text,
    new RegExp(
      `Essenciais ${formatBRL(300).replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&")} · Não essenciais ${formatBRL(130)
        .replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&")}`
    )
  );
});

test("(d) contas fixas pagas e parcelas contadas", () => {
  const r = buildMonthlyReport({
    month: "2026-12",
    transactions: [
      tx({ amount: 120, category: "Moradia", description: "Aluguel", date: "2026-12-09" }),
      tx({ amount: 99.9, category: "Tecnologia e assinaturas", description: "Internet", date: "2026-12-10" }),
      tx({ amount: 30, category: "Diversos", description: "Geladeira (1/3)", date: "2026-12-08", installment_plan_id: "plan-1" }),
      tx({ amount: 300, category: "Alimentação", description: "Mercado", date: "2026-12-08" }),
    ],
    fixedBillNames: BILLS,
  });
  assert.deepEqual(r.fixedBillsPaid, { count: 2, total: 219.9 });
  assert.deepEqual(r.installments, { count: 1, total: 30 });
  assert.equal(r.totalDespesas, 549.9);
  const text = formatMonthlyReport(r, "2026-12-09");
  assert.match(text, /Contas fixas pagas: 2 \(/);
  assert.match(text, /Parcelas do mês: 1 \(/);
});

test("(d) parcela com descrição de conta fixa conta só como parcela", () => {
  const r = buildMonthlyReport({
    month: "2026-12",
    transactions: [
      tx({ amount: 50, category: "Moradia", description: "Aluguel", date: "2026-12-08", installment_plan_id: "plan-9" }),
    ],
    fixedBillNames: BILLS,
  });
  assert.deepEqual(r.fixedBillsPaid, { count: 0, total: 0 });
  assert.deepEqual(r.installments, { count: 1, total: 50 });
});

test("texto do recibo: caso da spec (dezembro com salário, mercado e cinema)", () => {
  const r = buildMonthlyReport({
    month: "2026-12",
    transactions: [
      tx({ type: "receita", amount: 4800, category: "Salário", description: "Salário teste", date: "2026-12-05" }),
      tx({ amount: 300, category: "Alimentação", description: "Mercado teste", date: "2026-12-08" }),
      tx({ amount: 80, category: "Lazer e entretenimento", description: "Cinema teste", date: "2026-12-09" }),
    ],
    fixedBillNames: BILLS,
  });
  const text = formatMonthlyReport(r, "2026-12-09");
  assert.equal(
    text,
    [
      "------------------------------",
      "RECIBO — dezembro 2026",
      "------------------------------",
      `RECEITAS — ${formatBRL(4800)}`,
      `  Salário — ${formatBRL(4800)}`,
      `DESPESAS — ${formatBRL(380)}`,
      `  Alimentação — ${formatBRL(300)}`,
      `  Lazer e entretenimento — ${formatBRL(80)}`,
      `Essenciais ${formatBRL(300)} · Não essenciais ${formatBRL(80)}`,
      `Contas fixas pagas: 0 (${formatBRL(0)})`,
      `Parcelas do mês: 0 (${formatBRL(0)})`,
      "------------------------------",
      `SALDO DO MÊS — ${formatBRL(4420)}`,
      "------------------------------",
      "Gerado em 09/12/2026",
    ].join("\n")
  );
});

test("nomes de mês em português", () => {
  assert.equal(monthNameLong("2026-12"), "dezembro 2026");
  assert.equal(monthNameLong("2026-01"), "janeiro 2026");
  assert.equal(monthNameShort("2026-11"), "novembro");
  assert.equal(monthNameLong("dezembro"), "dezembro");
});
