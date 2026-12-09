import assert from "node:assert/strict";
import { test } from "node:test";
import {
  detectRecurrences,
  findRecurrenceForExpense,
  isRecurrenceLike,
  recurrenceCreatedText,
  recurrenceQuestionLine,
  type Recurrence,
  type RecurrenceTx,
} from "../src/recurrence.js";

const CURRENT = "2026-12";

function tx(partial: Partial<RecurrenceTx> & { date: string }): RecurrenceTx {
  return {
    type: "despesa",
    amount: 100,
    description: "Internet",
    category: "Moradia",
    installment_plan_id: null,
    ...partial,
  };
}

test("(a) grupo em 2 meses com valores próximos é recorrência", () => {
  const recs = detectRecurrences(
    [
      tx({ date: "2026-11-10", amount: 80, description: "Academia", category: "Cuidados pessoais e vestuário" }),
      tx({ date: "2026-12-10", amount: 80, description: "Academia", category: "Cuidados pessoais e vestuário" }),
    ],
    new Set(),
    CURRENT
  );
  assert.equal(recs.length, 1);
  assert.equal(recs[0].name, "Academia");
  assert.equal(recs[0].amount, 80);
  assert.equal(recs[0].day, 10);
  assert.equal(recs[0].months, 2);
  assert.equal(recs[0].category, "Cuidados pessoais e vestuário");
});

test("(a) grupo em 3 meses, mesmo valor — nome, valor e dia da maioria", () => {
  const recs = detectRecurrences(
    [
      tx({ date: "2026-10-15", amount: 99.9, description: "Internet teste" }),
      tx({ date: "2026-11-15", amount: 99.9, description: "Internet teste" }),
      tx({ date: "2026-12-08", amount: 99.9, description: "Internet teste" }),
    ],
    new Set(),
    CURRENT
  );
  assert.equal(recs.length, 1);
  assert.equal(recs[0].name, "Internet teste");
  assert.equal(recs[0].amount, 99.9);
  assert.equal(recs[0].day, 15);
  assert.equal(recs[0].months, 3);
});

test("(b) valores fora da tolerância (±10% da mediana) não contam", () => {
  const recs = detectRecurrences(
    [
      tx({ date: "2026-10-10", amount: 100 }),
      tx({ date: "2026-11-10", amount: 100 }),
      tx({ date: "2026-12-10", amount: 130 }),
    ],
    new Set(),
    CURRENT
  );
  assert.equal(recs.length, 0);
});

test("(b) valores dentro da tolerância contam — mediana de 3 valores", () => {
  const recs = detectRecurrences(
    [
      tx({ date: "2026-10-10", amount: 90 }),
      tx({ date: "2026-11-10", amount: 100 }),
      tx({ date: "2026-12-10", amount: 110 }),
    ],
    new Set(),
    CURRENT
  );
  assert.equal(recs.length, 1);
  assert.equal(recs[0].amount, 100);
});

test("(c) 1 mês só não é recorrência", () => {
  const recs = detectRecurrences(
    [tx({ date: "2026-12-10", amount: 80 }), tx({ date: "2026-12-20", amount: 80 })],
    new Set(),
    CURRENT
  );
  assert.equal(recs.length, 0);
});

test("(d) pagamento de conta fixa e parcela são excluídos", () => {
  const recs = detectRecurrences(
    [
      tx({ date: "2026-11-09", amount: 120, description: "Aluguel" }),
      tx({ date: "2026-12-09", amount: 120, description: "Aluguel" }),
      tx({ date: "2026-11-08", amount: 30, description: "Geladeira (1/3)", installment_plan_id: "plan-1" }),
      tx({ date: "2026-12-08", amount: 30, description: "Geladeira (2/3)", installment_plan_id: "plan-1" }),
    ],
    new Set(["aluguel"]),
    CURRENT
  );
  assert.equal(recs.length, 0);
});

test("(d) receita não entra no grupo", () => {
  const recs = detectRecurrences(
    [
      tx({ date: "2026-11-05", amount: 4800, description: "Salário", type: "receita" }),
      tx({ date: "2026-12-05", amount: 4800, description: "Salário", type: "receita" }),
    ],
    new Set(),
    CURRENT
  );
  assert.equal(recs.length, 0);
});

test("(e) mediana e dia mais comum — valores pares e dias variados", () => {
  const recs = detectRecurrences(
    [
      tx({ date: "2026-09-08", amount: 90, description: "Internet" }),
      tx({ date: "2026-10-15", amount: 100, description: "Internet" }),
      tx({ date: "2026-11-15", amount: 100, description: "Internet" }),
      tx({ date: "2026-12-15", amount: 110, description: "Internet" }),
    ],
    new Set(),
    CURRENT
  );
  assert.equal(recs.length, 1);
  // Mediana de [90, 100, 100, 110] = 100; dia mais comum = 15.
  assert.equal(recs[0].amount, 100);
  assert.equal(recs[0].day, 15);
  assert.equal(recs[0].months, 4);
});

test("janela: mês atual + 3 meses — fora da janela não conta", () => {
  const recs = detectRecurrences(
    [
      tx({ date: "2026-08-10", amount: 80, description: "Academia" }),
      tx({ date: "2026-12-10", amount: 80, description: "Academia" }),
    ],
    new Set(),
    CURRENT
  );
  assert.equal(recs.length, 0);
});

test("ordenadas por valor (maior primeiro), no máximo 10", () => {
  const list: RecurrenceTx[] = [];
  for (let i = 1; i <= 12; i++) {
    list.push(tx({ date: "2026-11-10", amount: i * 10, description: `Gasto ${i}` }));
    list.push(tx({ date: "2026-12-10", amount: i * 10, description: `Gasto ${i}` }));
  }
  const recs = detectRecurrences(list, new Set(), CURRENT);
  assert.equal(recs.length, 10);
  assert.equal(recs[0].amount, 120);
  assert.equal(recs[9].amount, 30);
});

test("findRecurrenceForExpense casa por descrição normalizada (acento/maiúscula)", () => {
  const recs: Recurrence[] = [
    { name: "Internet", amount: 99.9, day: 15, months: 3, category: "Moradia" },
  ];
  const found = findRecurrenceForExpense(recs, { type: "despesa", description: "INTERNET" });
  assert.ok(found);
  assert.equal(found.name, "Internet");
  assert.equal(findRecurrenceForExpense(recs, { type: "despesa", description: "Academia" }), null);
  assert.equal(findRecurrenceForExpense(recs, { type: "receita", description: "Internet" }), null);
});

test("isRecurrenceLike valida o formato guardado no estado", () => {
  assert.equal(isRecurrenceLike({ name: "Internet", amount: 99.9, day: 15, months: 3, category: "Moradia" }), true);
  assert.equal(isRecurrenceLike({ name: "Internet", amount: 99.9, day: 15, months: 1, category: "Moradia" }), false);
  assert.equal(isRecurrenceLike({ name: "Internet", amount: 99.9, day: 32, months: 3, category: "Moradia" }), false);
  assert.equal(isRecurrenceLike({ name: "", amount: 99.9, day: 15, months: 3, category: "Moradia" }), false);
  assert.equal(isRecurrenceLike(null), false);
  assert.equal(isRecurrenceLike("Internet"), false);
});

test("textos da pergunta e da confirmação", () => {
  assert.match(recurrenceQuestionLine(), /todo mês/);
  assert.match(recurrenceQuestionLine(), /conta fixa/);
  // formatBRL usa espaço não separável entre R$ e o valor (\u00A0).
  assert.equal(
    recurrenceCreatedText({ name: "Internet", amount: 99.9, day: 15, months: 3, category: "Moradia" }),
    "Pronto, criei a conta fixa Internet de R$ 99,90, todo dia 15."
  );
});
