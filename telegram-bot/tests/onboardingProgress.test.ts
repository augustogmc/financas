import assert from "node:assert/strict";
import { test } from "node:test";
import {
  computeProgress,
  formatProgress,
  type OnboardingProgressInput,
} from "../src/onboardingProgress.js";

const NONE: OnboardingProgressInput = {
  hasIncome: false,
  hasTelegramLink: false,
  fixedBills: 0,
  budgets: 0,
  goals: 0,
};

const ALL: OnboardingProgressInput = {
  hasIncome: true,
  hasTelegramLink: true,
  fixedBills: 2,
  budgets: 3,
  goals: 1,
};

test("nada feito: 0 de 5 e próximo passo é a renda", () => {
  const p = computeProgress(NONE);
  assert.equal(p.done, 0);
  assert.equal(p.total, 5);
  assert.equal(p.steps.length, 5);
  assert.ok(p.steps.every((s) => !s.done));
  assert.equal(p.nextStep?.key, "income");
  assert.equal(
    formatProgress(p),
    "○ Renda mensal · ○ Telegram vinculado · ○ Conta fixa · ○ Orçamento · ○ Meta — 0 de 5. Próximo passo: cadastrar sua renda mensal na aba Conta."
  );
});

test("tudo feito: 5 de 5, sem próximo passo", () => {
  const p = computeProgress(ALL);
  assert.equal(p.done, 5);
  assert.equal(p.total, 5);
  assert.ok(p.steps.every((s) => s.done));
  assert.equal(p.nextStep, null);
  assert.equal(
    formatProgress(p),
    "✅ Renda mensal · ✅ Telegram vinculado · ✅ Conta fixa · ✅ Orçamento · ✅ Meta — 5 de 5. Tudo configurado ✅"
  );
});

test("cada passo individualmente marca só ele", () => {
  const cases: [OnboardingProgressInput, string][] = [
    [{ ...NONE, hasIncome: true }, "income"],
    [{ ...NONE, hasTelegramLink: true }, "telegram"],
    [{ ...NONE, fixedBills: 1 }, "fixedBill"],
    [{ ...NONE, budgets: 1 }, "budget"],
    [{ ...NONE, goals: 1 }, "goal"],
  ];
  for (const [input, key] of cases) {
    const p = computeProgress(input);
    assert.equal(p.done, 1);
    assert.equal(p.steps.filter((s) => s.done).length, 1);
    assert.equal(p.steps.find((s) => s.done)?.key, key);
  }
});

test("próximo passo correto em cada estado", () => {
  // Só falta a meta.
  assert.equal(computeProgress({ ...ALL, goals: 0 }).nextStep?.key, "goal");
  // Renda e Telegram feitos, resto não: próximo é a conta fixa.
  const p = computeProgress({ ...NONE, hasIncome: true, hasTelegramLink: true });
  assert.equal(p.done, 2);
  assert.equal(p.nextStep?.key, "fixedBill");
  assert.equal(
    formatProgress(p),
    "✅ Renda mensal · ✅ Telegram vinculado · ○ Conta fixa · ○ Orçamento · ○ Meta — 2 de 5. Próximo passo: criar uma conta fixa no app, na aba Contas fixas."
  );
  // Só falta o orçamento.
  assert.equal(
    computeProgress({ ...ALL, budgets: 0 }).nextStep?.key,
    "budget"
  );
  // Só falta o Telegram.
  assert.equal(
    computeProgress({ ...ALL, hasTelegramLink: false }).nextStep?.key,
    "telegram"
  );
});

test("ordem dos passos é a da spec", () => {
  const p = computeProgress(NONE);
  assert.deepEqual(
    p.steps.map((s) => s.key),
    ["income", "telegram", "fixedBill", "budget", "goal"]
  );
  assert.deepEqual(
    p.steps.map((s) => s.tab),
    ["conta", "conta", "contas-fixas", "orcamentos", "metas"]
  );
});
