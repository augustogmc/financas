// Testes das contas fixas (v1.12.0): vencimento, status e lembrete.
import test from "node:test";
import assert from "node:assert/strict";
import {
  billStatus,
  billsToRemind,
  dueDateIso,
  formatBillsList,
  formatReminderMessage,
  type FixedBill,
} from "../src/fixedBills.js";

function bill(partial: Partial<FixedBill> = {}): FixedBill {
  return {
    id: "b1",
    name: "Aluguel",
    amount: 1200,
    due_day: 10,
    category: "Moradia",
    is_active: true,
    last_paid_month: null,
    ...partial,
  };
}

test("vencimento trava no último dia do mês (dia 31 em fevereiro)", () => {
  assert.equal(dueDateIso(bill({ due_day: 31 }), "2026-02"), "2026-02-28");
  assert.equal(dueDateIso(bill({ due_day: 31 }), "2026-12"), "2026-12-31");
  assert.equal(dueDateIso(bill({ due_day: 10 }), "2026-12"), "2026-12-10");
});

test("status: paga / vence hoje / vence em X / vencida", () => {
  assert.equal(billStatus(bill({ last_paid_month: "2026-12" }), "2026-12-08").status, "paga");
  assert.equal(billStatus(bill({ due_day: 8 }), "2026-12-08").status, "vence_hoje");
  const em = billStatus(bill({ due_day: 10 }), "2026-12-08");
  assert.equal(em.status, "vence_em");
  assert.equal(em.status === "vence_em" ? em.days : -1, 2);
  const vencida = billStatus(bill({ due_day: 5 }), "2026-12-08");
  assert.equal(vencida.status, "vencida");
  assert.equal(vencida.status === "vencida" ? vencida.days : -1, 3);
  // Conta paga no mês passado volta a vencer neste mês.
  assert.equal(billStatus(bill({ due_day: 10, last_paid_month: "2026-11" }), "2026-12-08").status, "vence_em");
});

test("lembrete: vence em até 3 dias ou vencida; fora da janela e inativa ficam fora", () => {
  const bills = [
    bill({ id: "a", name: "A", due_day: 8 }), // hoje
    bill({ id: "b", name: "B", due_day: 11 }), // em 3 dias
    bill({ id: "c", name: "C", due_day: 12 }), // em 4 dias — fora
    bill({ id: "d", name: "D", due_day: 5 }), // vencida há 3 dias
    bill({ id: "e", name: "E", due_day: 9, last_paid_month: "2026-12" }), // paga
    bill({ id: "f", name: "F", due_day: 9, is_active: false }), // inativa
  ];
  assert.deepEqual(
    billsToRemind(bills, "2026-12-08").map((b) => b.id),
    ["d", "a", "b"]
  );
  const reminder = formatReminderMessage(bills, "2026-12-08") ?? "";
  assert.match(reminder, /Contas fixas vencendo/);
  assert.match(reminder, /• A —/);
  assert.match(reminder, /• B —/);
  assert.match(reminder, /• D —/);
  assert.doesNotMatch(reminder, /• C —/);
  assert.doesNotMatch(reminder, /• E —/);
  assert.doesNotMatch(reminder, /• F —/);
  assert.equal(formatReminderMessage([bill({ due_day: 20 })], "2026-12-08"), null);
});

test("lista do /contas: ordenada pelo dia, com selo de paga", () => {
  const text = formatBillsList(
    [
      bill({ id: "x", name: "Internet", due_day: 20 }),
      bill({ id: "y", name: "Aluguel", due_day: 10, last_paid_month: "2026-12" }),
    ],
    "2026-12-08"
  );
  assert.match(text, /Contas fixas:/);
  assert.ok(text.indexOf("Aluguel") < text.indexOf("Internet"));
  assert.match(text, /paga em 2026-12 ✓/);
  assert.equal(formatBillsList([], "2026-12-08"), "Você ainda não tem contas fixas. Cadastre no app, na aba Contas fixas.");
});
