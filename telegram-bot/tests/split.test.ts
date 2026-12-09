// Testes da divisão de transação (v1.21.0): soma exata, limites,
// categorias e centavos.
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildSplitParts,
  splitRemaining,
  toCents,
  validateSplit,
  type SplitPartInput,
} from "../src/split.js";

function parts(list: [string, number][]): SplitPartInput[] {
  return list.map(([category, amount]) => ({ category, amount }));
}

// (a) soma exata
test("soma exata: 200 + 100 fecha R$ 300,00", () => {
  assert.deepEqual(validateSplit(parts([["Alimentação", 200], ["Cuidados pessoais e vestuário", 100]]), 300), { ok: true });
});

test("soma exata com 10 partes", () => {
  const ten = Array.from({ length: 10 }, () => ["Diversos", 10] as [string, number]);
  assert.deepEqual(validateSplit(parts(ten), 100), { ok: true });
});

// (b) soma maior / menor
test("soma maior que o original é recusada", () => {
  const r = validateSplit(parts([["Alimentação", 200], ["Diversos", 110]]), 300);
  assert.equal(r.ok, false);
  assert.match((r as { error: string }).error, /maior/);
});

test("soma menor que o original é recusada", () => {
  const r = validateSplit(parts([["Alimentação", 200], ["Diversos", 90]]), 300);
  assert.equal(r.ok, false);
  assert.match((r as { error: string }).error, /menor/);
});

// (c) parte zerada (e negativa)
test("parte zerada é recusada", () => {
  const r = validateSplit(parts([["Alimentação", 300], ["Diversos", 0]]), 300);
  assert.equal(r.ok, false);
  assert.match((r as { error: string }).error, /maior que zero/);
});

test("parte negativa é recusada", () => {
  const r = validateSplit(parts([["Alimentação", 310], ["Diversos", -10]]), 300);
  assert.equal(r.ok, false);
});

// (d) 1 parte só
test("1 parte só é recusada", () => {
  const r = validateSplit(parts([["Alimentação", 300]]), 300);
  assert.equal(r.ok, false);
  assert.match((r as { error: string }).error, /pelo menos 2/);
});

// (e) mais de 10 partes
test("11 partes são recusadas", () => {
  const eleven = Array.from({ length: 11 }, () => ["Diversos", 10] as [string, number]);
  const r = validateSplit(parts(eleven), 110);
  assert.equal(r.ok, false);
  assert.match((r as { error: string }).error, /no máximo 10/);
});

// (f) categoria inválida
test("categoria fora da lista de despesa é recusada", () => {
  const r = validateSplit(parts([["Alimentação", 200], ["Pet", 100]]), 300);
  assert.equal(r.ok, false);
  assert.match((r as { error: string }).error, /Categoria inválida/);
});

test("categoria de receita não vale como despesa", () => {
  const r = validateSplit(parts([["Alimentação", 200], ["Salário", 100]]), 300);
  assert.equal(r.ok, false);
});

// (g) centavos
test("centavos: 33,33 + 33,33 + 33,34 fecha R$ 100,00", () => {
  assert.deepEqual(
    validateSplit(parts([["Moradia", 33.33], ["Alimentação", 33.33], ["Diversos", 33.34]]), 100),
    { ok: true }
  );
});

test("centavos: 1 centavo a menos é recusado", () => {
  const r = validateSplit(parts([["Moradia", 50], ["Alimentação", 50.01]]), 100.02);
  assert.equal(r.ok, false);
  assert.match((r as { error: string }).error, /menor/);
});

test("centavos: 0,1 + 0,2 não vira 0,30000000000000004", () => {
  assert.equal(toCents(0.1) + toCents(0.2), 30);
  assert.deepEqual(validateSplit(parts([["Moradia", 0.1], ["Alimentação", 0.2]]), 0.3), { ok: true });
});

test("buildSplitParts: descrição herda o original com sufixo (parte i/N)", () => {
  assert.deepEqual(buildSplitParts("Mercado teste", parts([["Alimentação", 200], ["Cuidados pessoais e vestuário", 100]])), [
    { description: "Mercado teste (parte 1/2)", category: "Alimentação", amount: 200 },
    { description: "Mercado teste (parte 2/2)", category: "Cuidados pessoais e vestuário", amount: 100 },
  ]);
});

test("splitRemaining: quanto falta para fechar a soma", () => {
  assert.equal(splitRemaining(parts([["Alimentação", 200]]), 300), 100);
  assert.equal(splitRemaining(parts([["Alimentação", 200], ["Diversos", 100]]), 300), 0);
  assert.equal(splitRemaining(parts([["Alimentação", 200], ["Diversos", 110]]), 300), -10);
});
