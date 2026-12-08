import assert from "node:assert/strict";
import { test } from "node:test";
import { computeSafeToSpend, daysLeftInMonth } from "../src/safeToSpend.js";

test("dias restantes incluem hoje", () => {
  assert.equal(daysLeftInMonth("2026-12-08"), 24); // dezembro tem 31 dias
  assert.equal(daysLeftInMonth("2026-12-31"), 1);
  assert.equal(daysLeftInMonth("2026-02-28"), 1); // 2026 não é bissexto
  assert.equal(daysLeftInMonth("2028-02-28"), 2); // 2028 é bissexto
  assert.equal(daysLeftInMonth("invalida"), 1);
});

test("conta básica: renda menos gastos menos contas a pagar", () => {
  const r = computeSafeToSpend({ income: 5000, spentMonth: 1000, unpaidFixed: 500 }, "2026-12-08");
  assert.equal(r.daysLeft, 24);
  assert.equal(r.safeMonth, 3500);
  assert.equal(r.hasIncome, true);
  assert.ok(Math.abs(r.safeDay - 3500 / 24) < 0.001);
});

test("sem renda não há cálculo", () => {
  const r = computeSafeToSpend({ income: null, spentMonth: 100, unpaidFixed: 50 }, "2026-12-08");
  assert.equal(r.hasIncome, false);
  assert.equal(r.safeMonth, 0);
  assert.equal(r.safeDay, 0);
});

test("mês comprometido dá valor negativo", () => {
  const r = computeSafeToSpend({ income: 1000, spentMonth: 900, unpaidFixed: 300 }, "2026-12-08");
  assert.equal(r.safeMonth, -200);
  assert.ok(r.safeDay < 0);
});

test("tudo zerado com renda dá o dia cheio", () => {
  const r = computeSafeToSpend({ income: 3100, spentMonth: 0, unpaidFixed: 0 }, "2026-12-01");
  assert.equal(r.daysLeft, 31);
  assert.equal(r.safeDay, 100);
});
