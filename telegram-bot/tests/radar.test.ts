// Testes do radar proativo (v1.11a) — duplicada, orçamento e ritmo.
// Tudo puro e determinístico: nenhuma chamada de IA, Telegram ou rede.
import test from "node:test";
import assert from "node:assert/strict";
import {
  RADAR_DUPLICATE_WINDOW_DAYS,
  appendRadarLines,
  budgetThresholdCrossed,
  essentialsPaceLine,
  findDuplicate,
  radarSaveAlerts,
  type RadarTransaction,
} from "../src/radar.js";

const EXPENSE = {
  type: "despesa" as const,
  description: "Mercado",
  amount: 45,
  category: "Alimentação",
  date: "2026-12-08",
};

function tx(over: Partial<RadarTransaction> & { id: string }): RadarTransaction {
  return {
    type: "despesa",
    description: "Mercado",
    amount: 45,
    category: "Alimentação",
    date: "2026-12-05",
    ...over,
  };
}

test("duplicada: mesmo valor + mesma descrição em 7 dias", () => {
  assert.equal(RADAR_DUPLICATE_WINDOW_DAYS, 7);
  const found = findDuplicate(EXPENSE, [tx({ id: "a" })], "novo");
  assert.equal(found?.id, "a");
});

test("duplicada: ignora valor diferente, descrição diferente e tipo diferente", () => {
  assert.equal(findDuplicate(EXPENSE, [tx({ id: "a", amount: 46 })], "novo"), null);
  assert.equal(findDuplicate(EXPENSE, [tx({ id: "a", description: "Padaria" })], "novo"), null);
  assert.equal(findDuplicate(EXPENSE, [tx({ id: "a", type: "receita" })], "novo"), null);
});

test("duplicada: ignora fora da janela e o próprio lançamento", () => {
  assert.equal(findDuplicate(EXPENSE, [tx({ id: "a", date: "2026-11-30" })], "novo"), null);
  assert.equal(findDuplicate(EXPENSE, [tx({ id: "a", date: "2026-12-01" })], "novo")?.id, "a");
  assert.equal(findDuplicate(EXPENSE, [tx({ id: "a" })], "a"), null);
  // Data futura em relação ao gasto não conta como duplicada.
  assert.equal(findDuplicate(EXPENSE, [tx({ id: "a", date: "2026-12-09" })], "novo"), null);
});

test("duplicada: descrição normalizada (acentos e caixa não importam)", () => {
  assert.equal(findDuplicate(EXPENSE, [tx({ id: "a", description: "MERCADO!" })], "novo")?.id, "a");
});

test("orçamento: cruza 50% / 75% / 100% só pelo gasto de agora", () => {
  const budgets = [{ category: "Alimentação", monthly_limit: 100, spent: 60 }];
  assert.equal(budgetThresholdCrossed({ ...EXPENSE, amount: 20 }, budgets), 50);
  assert.equal(budgetThresholdCrossed({ ...EXPENSE, amount: 5 }, budgets), 0);
  const budgets75 = [{ category: "Alimentação", monthly_limit: 100, spent: 80 }];
  assert.equal(budgetThresholdCrossed({ ...EXPENSE, amount: 10 }, budgets75), 75);
  const budgets100 = [{ category: "Alimentação", monthly_limit: 100, spent: 105 }];
  assert.equal(budgetThresholdCrossed({ ...EXPENSE, amount: 10 }, budgets100), 100);
  // Já estava acima antes: não dispara de novo.
  const budgetsOver = [{ category: "Alimentação", monthly_limit: 100, spent: 110 }];
  assert.equal(budgetThresholdCrossed({ ...EXPENSE, amount: 5 }, budgetsOver), 0);
  // Sem orçamento, outra categoria ou receita: nada.
  assert.equal(budgetThresholdCrossed(EXPENSE, []), 0);
  assert.equal(budgetThresholdCrossed(EXPENSE, [{ category: "Saúde", monthly_limit: 100, spent: 90 }]), 0);
  assert.equal(budgetThresholdCrossed({ ...EXPENSE, type: "receita" }, budgets), 0);
});

test("ritmo de essenciais: acima do esperado avisa, dentro não, sem orçamento não", () => {
  const byCategory = [
    { category: "Alimentação", total: 1000 },
    { category: "Lazer e entretenimento", total: 500 },
  ];
  const budgets = [
    { category: "Alimentação", monthly_limit: 600, spent: 1000 },
    { category: "Moradia", monthly_limit: 800, spent: 0 },
  ];
  // Dia 08/31 de um teto de 1400: esperado ~361 — 1000 está acima.
  const line = essentialsPaceLine(byCategory, budgets, "2026-12-08");
  assert.match(line ?? "", /R\$\s1\.000,00/);
  assert.match(line ?? "", /acima do esperado para hoje/);
  // Gasto dentro do esperado: sem linha.
  assert.equal(
    essentialsPaceLine([{ category: "Alimentação", total: 20 }], budgets, "2026-12-08"),
    null
  );
  // Sem orçamento de essenciais: sem linha.
  assert.equal(essentialsPaceLine(byCategory, [], "2026-12-08"), null);
  assert.equal(
    essentialsPaceLine(byCategory, [{ category: "Lazer e entretenimento", monthly_limit: 500, spent: 500 }], "2026-12-08"),
    null
  );
});

test("radarSaveAlerts: compõe duplicada + orçamento + ritmo, sem nada quando limpo", () => {
  const month = {
    transactions: [tx({ id: "a" })],
    byCategory: [{ category: "Alimentação", total: 1045 }],
    budgets: [{ category: "Alimentação", monthly_limit: 1100, spent: 1105 }],
  };
  const alerts = radarSaveAlerts(EXPENSE, month, "novo", "2026-12-08");
  assert.equal(alerts.duplicate, true);
  assert.equal(alerts.lines.length, 3);
  assert.match(alerts.lines[0], /Pode ser duplicado/);
  assert.match(alerts.lines[1], /estourou o orçamento/);
  assert.match(alerts.lines[2], /Ritmo: essenciais/);
  const clean = radarSaveAlerts(
    { ...EXPENSE, description: "Farmácia", category: "Saúde" },
    { transactions: [], byCategory: [], budgets: [] },
    "novo",
    "2026-12-08"
  );
  assert.deepEqual(clean, { lines: [], duplicate: false });
  assert.equal(appendRadarLines("Salvei ✅", []), "Salvei ✅");
  assert.equal(
    appendRadarLines("Salvei ✅", ["⚠️ Aviso"]),
    "Salvei ✅\n\n⚠️ Aviso"
  );
});
