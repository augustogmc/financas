// Testes de salvar na hora + corrigir/desfazer (v1.8.0) — puro, sem IA/rede.
// Roda com: npm test (no telegram-bot)
import test from "node:test";
import assert from "node:assert/strict";
import {
  SAVE_FIX_EXPIRY_MINUTES,
  applyFixPatch,
  buildFixCategoryKeyboard,
  buildFixFieldKeyboard,
  buildSavedKeyboard,
  fieldPrompt,
  isCategoryForExpense,
  isSaveStateExpired,
  normalizeSaveState,
  parseFixValue,
  savedMessageText,
  savedOneLiner,
  type ExpenseSaveState,
} from "../src/saveFix.js";
import type { ParsedExpense } from "../src/parse.js";
import { formatBRL } from "../src/parse.js";

const expense: ParsedExpense = {
  type: "despesa",
  description: "Carro",
  amount: 100000,
  category: "Transporte",
  date: "2026-12-07",
};

const saved: ExpenseSaveState = { kind: "saved", transactionId: "11111111-1111-1111-1111-111111111111", expense, createdAtMs: 1_000_000 };

test("savedOneLiner e savedMessageText mostram o gasto salvo", () => {
  assert.equal(savedOneLiner(expense), `− ${formatBRL(100000)} · Carro · Transporte · 2026-12-07`);
  const text = savedMessageText(expense);
  assert.ok(text.startsWith(`Salvei ✅ — − ${formatBRL(100000)} · Carro · Transporte · 2026-12-07`));
  assert.ok(text.includes("Corrigir"));
  assert.ok(text.includes("Desfazer"));
  assert.ok(!text.includes("Confirma pra mim"));
});

test("buildSavedKeyboard e buildFixFieldKeyboard usam o prefixo sv:", () => {
  const flat = buildSavedKeyboard().flat();
  assert.deepEqual(
    flat.map((b) => b.callback_data),
    ["sv:fix", "sv:undo"]
  );
  const fields = buildFixFieldKeyboard().flat().map((b) => b.callback_data);
  assert.ok(fields.includes("sv:field:amount"));
  assert.ok(fields.includes("sv:field:description"));
  assert.ok(fields.includes("sv:field:category"));
  assert.ok(fields.includes("sv:field:date"));
  assert.ok(fields.includes("sv:back"));
  const cats = buildFixCategoryKeyboard("despesa").flat();
  assert.ok(cats.some((b) => b.callback_data === "sv:setcat:Alimentação"));
  assert.ok(cats.some((b) => b.callback_data === "sv:fix"));
  assert.ok(!buildFixCategoryKeyboard("receita").flat().some((b) => b.callback_data === "sv:setcat:Alimentação"));
});

test("normalizeSaveState aceita saved/fixing e rejeita o formato antigo", () => {
  assert.deepEqual(normalizeSaveState(saved), saved);
  const fixing = { ...saved, kind: "fixing", field: "amount" } as const;
  assert.deepEqual(normalizeSaveState(fixing), fixing);
  // Rascunho do fluxo antigo (gasto sem kind, aguardando confirmação): inválido.
  assert.equal(normalizeSaveState(expense), null);
  assert.equal(normalizeSaveState({ ...saved, kind: "saved", transactionId: "" }), null);
  assert.equal(normalizeSaveState({ ...saved, kind: "fixing", field: "tipo" }), null);
  assert.equal(normalizeSaveState({ ...saved, expense: { ...expense, amount: -5 } }), null);
  assert.equal(normalizeSaveState(null), null);
});

test("isSaveStateExpired: dentro da janela e depois dela", () => {
  assert.equal(SAVE_FIX_EXPIRY_MINUTES, 30);
  assert.equal(isSaveStateExpired(saved, 1_000_000 + 29 * 60_000), false);
  assert.equal(isSaveStateExpired(saved, 1_000_000 + 30 * 60_000 + 1), true);
});

test("parseFixValue: valor nos formatos do app", () => {
  assert.deepEqual(parseFixValue("amount", "3500", expense), { patch: { amount: 3500 } });
  assert.deepEqual(parseFixValue("amount", "R$ 3.500,50", expense), { patch: { amount: 3500.5 } });
  assert.deepEqual(parseFixValue("amount", "45.5", expense), { patch: { amount: 45.5 } });
  assert.ok("error" in parseFixValue("amount", "abc", expense));
  assert.ok("error" in parseFixValue("amount", "0", expense));
  assert.ok("error" in parseFixValue("amount", "-10", expense));
});

test("parseFixValue: descrição e data", () => {
  assert.deepEqual(parseFixValue("description", "  Uber  ", expense), { patch: { description: "Uber" } });
  assert.ok("error" in parseFixValue("description", "   ", expense));
  assert.deepEqual(parseFixValue("date", "2026-12-01", expense), { patch: { date: "2026-12-01" } });
  assert.ok("error" in parseFixValue("date", "01/12/2026", expense));
  assert.ok("error" in parseFixValue("date", "2026-13-01", expense));
  assert.ok("error" in parseFixValue("date", "2026-12-32", expense));
  const hoje = parseFixValue("date", "hoje", expense);
  assert.ok("patch" in hoje && typeof hoje.patch.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(hoje.patch.date));
  assert.ok("error" in parseFixValue("category", "Mercado", expense));
});

test("applyFixPatch devolve novo objeto sem mutar o original", () => {
  const next = applyFixPatch(expense, { amount: 45, category: "Alimentação" });
  assert.equal(next.amount, 45);
  assert.equal(next.category, "Alimentação");
  assert.equal(next.description, "Carro");
  assert.equal(expense.amount, 100000);
  assert.notEqual(next, expense);
});

test("isCategoryForExpense valida a categoria para o tipo", () => {
  assert.equal(isCategoryForExpense(expense, "Alimentação"), true);
  assert.equal(isCategoryForExpense(expense, "Salário"), false);
  assert.equal(isCategoryForExpense({ ...expense, type: "receita" }, "Salário"), true);
});

test("fieldPrompt pede o novo valor e cita o /cancelar", () => {
  assert.ok(fieldPrompt("amount").includes("3.500,50"));
  assert.ok(fieldPrompt("description").includes("Mercado"));
  assert.ok(fieldPrompt("date").includes("AAAA-MM-DD"));
  assert.ok(fieldPrompt("amount").includes("/cancelar"));
  assert.equal(fieldPrompt("category"), "Escolha a nova categoria:");
});
