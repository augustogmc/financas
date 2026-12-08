// Testes das parcelas (v1.13.0): divisão, datas, progresso e detecção.
import test from "node:test";
import assert from "node:assert/strict";
import {
  addMonthsClamped,
  formatInstallmentDescription,
  formatPlanLine,
  installmentDates,
  parseInstallmentMention,
  planProgress,
  splitAmount,
  type InstallmentPlanLike,
} from "../src/installments.js";

function plan(partial: Partial<InstallmentPlanLike> = {}): InstallmentPlanLike {
  return {
    id: "p1",
    description: "Geladeira",
    category: "Moradia",
    total_amount: 1200,
    installments_total: 12,
    installment_amount: 100,
    start_date: "2026-12-08",
    is_active: true,
    ...partial,
  };
}

test("divisão: soma fecha exata; última parcela absorve o resto", () => {
  assert.deepEqual(splitAmount(100, 3), [33.33, 33.33, 33.34]);
  assert.deepEqual(splitAmount(1200, 12), Array(12).fill(100));
  assert.deepEqual(splitAmount(90, 3), [30, 30, 30]);
  const parts = splitAmount(100, 3);
  assert.equal(Math.round(parts.reduce((a, b) => a + b, 0) * 100), 10000);
});

test("datas: soma meses com clamp do dia (31 de jan -> 28 de fev)", () => {
  assert.deepEqual(installmentDates("2026-01-31", 3), ["2026-01-31", "2026-02-28", "2026-03-31"]);
  assert.deepEqual(installmentDates("2026-12-08", 3), ["2026-12-08", "2027-01-08", "2027-02-08"]);
  assert.equal(addMonthsClamped("2026-12-31", 1), "2027-01-31");
});

test("descrição da parcela: 'Geladeira (3/12)'", () => {
  assert.equal(formatInstallmentDescription("Geladeira", 3, 12), "Geladeira (3/12)");
});

test("progresso: vencidas até hoje, próxima data e valor", () => {
  const p = planProgress(plan(), "2026-12-08");
  assert.equal(p.current, 1);
  assert.equal(p.total, 12);
  assert.equal(p.nextDate, "2027-01-08");
  assert.equal(p.nextAmount, 100);
  // Antes da 1ª parcela, nada vencido.
  assert.equal(planProgress(plan(), "2026-12-07").current, 0);
  // Depois da última, sem próxima.
  const done = planProgress(plan(), "2027-12-01");
  assert.equal(done.current, 12);
  assert.equal(done.nextDate, null);
  assert.equal(done.nextAmount, null);
});

test("linha do plano: parcela atual, próxima e concluído", () => {
  const line = formatPlanLine(plan(), "2026-12-08");
  assert.match(line, /Geladeira · 12x de R\$\s100,00 · parcela 1 de 12 · próxima R\$\s100,00 em 08\/01/);
  assert.match(formatPlanLine(plan(), "2027-12-01"), /concluído/);
});

test("detecção de parcelamento no texto: 'em 12x', '12x', 'vezes', 'parcelas'", () => {
  assert.equal(parseInstallmentMention("comprei geladeira 1200 em 12x"), 12);
  assert.equal(parseInstallmentMention("geladeira 1200 12x"), 12);
  assert.equal(parseInstallmentMention("comprei em 3 vezes"), 3);
  assert.equal(parseInstallmentMention("em 10 parcelas de 100"), 10);
  assert.equal(parseInstallmentMention("parcelado em 6"), 6);
  assert.equal(parseInstallmentMention("gastei 45 no mercado"), null);
  assert.equal(parseInstallmentMention("comprei em 1x"), null); // 1x não é parcela
  assert.equal(parseInstallmentMention("comprei em 60x"), null); // acima de 48
  assert.equal(parseInstallmentMention("gastei 45"), null);
});
