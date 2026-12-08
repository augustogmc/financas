// Testes do parse do bot — sem Telegram, sem Gemini, sem rede.
// Roda com: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { formatExpense, parseExpenseJson } from "../src/parse.js";

test("parse de JSON válido de despesa", () => {
  const r = parseExpenseJson({
    type: "despesa",
    description: "Mercado semanal",
    amount: 45.5,
    category: "Alimentação",
    date: "2026-12-05",
  });
  assert.ok("expense" in r);
  assert.equal(r.expense.type, "despesa");
  assert.equal(r.expense.amount, 45.5);
  assert.equal(r.expense.category, "Alimentação");
  assert.equal(r.expense.date, "2026-12-05");
});

test("string com JSON embutido em texto", () => {
  const r = parseExpenseJson('Claro! {"type":"despesa","description":"Uber","amount":22,"category":"Transporte","date":"2026-12-05"}');
  assert.ok("expense" in r);
  assert.equal(r.expense.description, "Uber");
});

test("categoria de despesa fora da lista vira Diversos", () => {
  const r = parseExpenseJson({ type: "despesa", description: "X", amount: 10, category: "Balada", date: "2026-12-05" });
  assert.ok("expense" in r);
  assert.equal(r.expense.category, "Diversos");
});

test("categoria de receita fora da lista vira Outros", () => {
  const r = parseExpenseJson({ type: "receita", description: "Pix", amount: 100, category: "Alimentação", date: "2026-12-05" });
  assert.ok("expense" in r);
  assert.equal(r.expense.category, "Outros");
});

test("sem valor, erro com código no_value (o bot pergunta o valor)", () => {
  const r = parseExpenseJson({ type: "despesa", description: "Mercado", amount: 0, category: "Alimentação", date: "2026-12-05" });
  assert.ok("error" in r);
  assert.match(r.error, /valor/);
  assert.equal(r.code, "no_value");
});

test("data ausente vira hoje", () => {
  const r = parseExpenseJson({ type: "despesa", description: "Lanche", amount: 15, category: "Alimentação" });
  assert.ok("expense" in r);
  assert.match(r.expense.date, /^\d{4}-\d{2}-\d{2}$/);
});

test("texto sem JSON dá erro legível", () => {
  const r = parseExpenseJson("não entendi nada");
  assert.ok("error" in r);
});

test("formatação em R$ para confirmação", () => {
  const text = formatExpense({ type: "despesa", description: "Mercado", amount: 45.5, category: "Alimentação", date: "2026-12-05" });
  assert.match(text, /R\$\s45,50/);
  assert.match(text, /Alimentação/);
});
