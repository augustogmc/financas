// Testes do onboarding (v1.5) — máquina de estados pura + parseAmount.
// Sem Telegram, sem Gemini, sem rede. Roda com: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { formatBRL, parseAmount } from "../src/parse.js";
import {
  FINISHED_MSG,
  VIEWER_MSG,
  alreadyConfiguredText,
  applyOnboardingCallback,
  applyOnboardingText,
  buildSavePayload,
  deadlineDate,
  isFullyConfigured,
  parseOnboardingRow,
  renderOnboardingStep,
  startOnboardingState,
  summaryText,
  type OnboardingContext,
} from "../src/onboarding.js";

const EMPTY_CTX: OnboardingContext = { income: null, budgets: [], goals: [] };
const TODAY = "2026-12-07";

/** Avança o fluxo até o resumo com renda 3500, Moradia 1200 e meta de 10000 em 6 meses. */
function flowToSummary() {
  let s = startOnboardingState();
  let r = applyOnboardingText(s, "3.500");
  assert.equal(r.effect.kind, "send_step");
  s = r.state;
  assert.equal(s.step, "fixed_costs");
  assert.equal(s.data.income, 3500);
  let c = applyOnboardingCallback(s, "ob:cat:Moradia", { canWrite: true, ctx: null });
  assert.equal(c.effect.kind, "send_step");
  s = c.state!;
  assert.equal(s.step, "fixed_cost_value");
  r = applyOnboardingText(s, "1200");
  s = r.state;
  assert.equal(s.step, "fixed_costs");
  assert.equal(s.data.fixedCosts.Moradia, 1200);
  c = applyOnboardingCallback(s, "ob:costs_done", { canWrite: true, ctx: null });
  s = c.state!;
  assert.equal(s.step, "goal_kind");
  c = applyOnboardingCallback(s, "ob:goal:emergencia", { canWrite: true, ctx: null });
  s = c.state!;
  assert.equal(s.step, "goal_amount");
  assert.equal(s.data.goal?.title, "Reserva de emergência");
  r = applyOnboardingText(s, "10000");
  s = r.state;
  assert.equal(s.step, "goal_deadline");
  c = applyOnboardingCallback(s, "ob:deadline:6", { canWrite: true, ctx: null });
  s = c.state!;
  assert.equal(s.step, "summary");
  return s;
}

// --- parseAmount ------------------------------------------------------------
test("parseAmount: número simples", () => {
  assert.equal(parseAmount("3500"), 3500);
  assert.equal(parseAmount(" 3500 "), 3500);
});

test("parseAmount: formatos brasileiros", () => {
  assert.equal(parseAmount("3.500"), 3500);
  assert.equal(parseAmount("3.500,00"), 3500);
  assert.equal(parseAmount("R$ 3.500,50"), 3500.5);
  assert.equal(parseAmount("3500,50"), 3500.5);
  assert.equal(parseAmount("R$ 45,90"), 45.9);
  assert.equal(parseAmount("1.250.000"), 1250000);
});

test("parseAmount: ponto decimal com 1 ou 2 dígitos", () => {
  assert.equal(parseAmount("45.5"), 45.5);
  assert.equal(parseAmount("45.50"), 45.5);
  assert.equal(parseAmount("3,500"), 3.5);
});

test("parseAmount: inválidos devolvem null", () => {
  assert.equal(parseAmount(""), null);
  assert.equal(parseAmount("abc"), null);
  assert.equal(parseAmount("0"), null);
  assert.equal(parseAmount("0,00"), null);
  assert.equal(parseAmount("-50"), null);
  assert.equal(parseAmount("3500 reais"), null);
});

test("formatBRL formata em reais", () => {
  assert.equal(formatBRL(3500), "R$ 3.500,00");
  assert.equal(formatBRL(45.5), "R$ 45,50");
});

test("deadlineDate soma meses sem estourar o fim do mês", () => {
  assert.equal(deadlineDate("2026-12-07", 6), "2027-06-07");
  assert.equal(deadlineDate("2026-01-31", 1), "2026-02-28");
  assert.equal(deadlineDate("2026-12-07", 12), "2027-12-07");
});

// --- Fluxo completo ---------------------------------------------------------
test("fluxo completo até o resumo", () => {
  const s = flowToSummary();
  const text = summaryText(s, TODAY);
  assert.match(text, /Renda mensal: R\$ 3\.500,00/);
  assert.match(text, /Moradia: R\$ 1\.200,00/);
  assert.match(text, /Total dos custos: R\$ 1\.200,00/);
  assert.match(text, /Sobra por mês: R\$ 2\.300,00/);
  assert.match(text, /Reserva de emergência — R\$ 10\.000,00 até 07\/06\/2027/);
});

test("buildSavePayload monta renda, custos e meta com deadline", () => {
  const payload = buildSavePayload(flowToSummary(), TODAY);
  assert.equal(payload.income, 3500);
  assert.deepEqual(payload.fixed_costs, [{ category: "Moradia", monthly_limit: 1200 }]);
  assert.deepEqual(payload.goal, { title: "Reserva de emergência", target_amount: 10000, deadline: "2027-06-07" });
});

test("renda inválida pede de novo sem reiniciar o fluxo", () => {
  const s = startOnboardingState();
  const r = applyOnboardingText(s, "abc");
  assert.equal(r.state.step, "income");
  assert.equal(r.effect.kind, "send_text");
  assert.match(r.effect.text, /só o número/);
});

test("pular a renda omite a sobra no resumo", () => {
  let s = startOnboardingState();
  const c = applyOnboardingCallback(s, "ob:skip_income", { canWrite: true, ctx: null });
  s = c.state!;
  assert.equal(s.step, "fixed_costs");
  assert.equal(s.data.incomeSkipped, true);
  const c2 = applyOnboardingCallback(s, "ob:no_costs", { canWrite: true, ctx: null });
  s = c2.state!;
  assert.equal(s.step, "goal_kind");
  const c3 = applyOnboardingCallback(s, "ob:goal_skip", { canWrite: true, ctx: null });
  s = c3.state!;
  assert.equal(s.step, "summary");
  const text = summaryText(s, TODAY);
  assert.match(text, /não informada/);
  assert.match(text, /nenhum informado/);
  assert.match(text, /nenhuma por enquanto/);
  assert.doesNotMatch(text, /Sobra/);
});

test("texto em passo de botões não vira gasto", () => {
  const s = flowToSummary();
  const r = applyOnboardingText({ ...s, step: "fixed_costs" }, "gastei 45 no mercado");
  assert.equal(r.effect.kind, "send_text");
  assert.match(r.effect.text, /cancelar/);
});

test("categorias com limite na casa não aparecem no teclado", () => {
  const s = startOnboardingState();
  const ctx: OnboardingContext = { income: null, budgets: [{ category: "Alimentação", monthly_limit: 800 }], goals: [] };
  const rendered = renderOnboardingStep({ ...s, step: "fixed_costs" }, ctx, TODAY);
  assert.match(rendered.text, /Alimentação R\$ 800,00/);
  const labels = (rendered.keyboard ?? []).flat().map((b) => b.text);
  assert.ok(!labels.some((t) => t.includes("Alimentação")));
  assert.ok(labels.some((t) => t.includes("Moradia")));
});

test("todas as categorias com limite avançam sozinhas para a meta", () => {
  const s = startOnboardingState();
  const cats = ["Moradia", "Alimentação", "Transporte", "Saúde", "Educação", "Tecnologia e assinaturas", "Lazer e entretenimento", "Impostos e taxas", "Dívidas e financiamentos", "Diversos"];
  const ctx: OnboardingContext = { income: null, budgets: cats.map((category) => ({ category, monthly_limit: 100 })), goals: [] };
  const rendered = renderOnboardingStep({ ...s, step: "fixed_costs" }, ctx, TODAY);
  assert.equal(rendered.state.step, "goal_kind");
  assert.match(rendered.text, /meta de economia/);
});

test("categoria marcada mostra ✓ e o valor pode ser alterado", () => {
  let s = startOnboardingState();
  let r = applyOnboardingText(s, "5000");
  s = r.state;
  let c = applyOnboardingCallback(s, "ob:cat:Moradia", { canWrite: true, ctx: null });
  s = c.state!;
  r = applyOnboardingText(s, "150");
  s = r.state;
  assert.equal(s.data.fixedCosts.Moradia, 150);
  const rendered = renderOnboardingStep(s, EMPTY_CTX, TODAY);
  const labels = (rendered.keyboard ?? []).flat().map((b) => b.text);
  assert.ok(labels.some((t) => t === "✓ Moradia"));
});

// --- Meta -------------------------------------------------------------------
test("meta Outro pede o nome antes do valor", () => {
  let s = startOnboardingState();
  let r = applyOnboardingText(s, "5000");
  s = r.state;
  let c = applyOnboardingCallback(s, "ob:no_costs", { canWrite: true, ctx: null });
  s = c.state!;
  c = applyOnboardingCallback(s, "ob:goal:outro", { canWrite: true, ctx: null });
  s = c.state!;
  assert.equal(s.step, "goal_title");
  r = applyOnboardingText(s, "Viagem para a praia");
  s = r.state;
  assert.equal(s.step, "goal_amount");
  assert.equal(s.data.goal?.title, "Viagem para a praia");
});

test("casa com meta oferece criar outra ou pular", () => {
  const s = startOnboardingState();
  const ctx: OnboardingContext = { income: 5000, budgets: [], goals: [{ title: "Reserva de emergência", target_amount: 10000 }] };
  const rendered = renderOnboardingStep({ ...s, step: "goal_kind" }, ctx, TODAY);
  assert.match(rendered.text, /já tem meta/);
  assert.match(rendered.text, /Reserva de emergência — R\$ 10\.000,00/);
  const c = applyOnboardingCallback({ ...s, step: "goal_kind" }, "ob:goal_new", { canWrite: true, ctx: null });
  assert.equal(c.state!.data.goalNew, true);
  const rendered2 = renderOnboardingStep(c.state!, ctx, TODAY);
  assert.match(rendered2.text, /meta de economia\? Toque/);
});

test("prazo 'Sem prazo' salva a meta sem deadline", () => {
  let s = startOnboardingState();
  let r = applyOnboardingText(s, "5000");
  s = r.state;
  let c = applyOnboardingCallback(s, "ob:no_costs", { canWrite: true, ctx: null });
  s = c.state!;
  c = applyOnboardingCallback(s, "ob:goal:viagem", { canWrite: true, ctx: null });
  s = c.state!;
  r = applyOnboardingText(s, "8000");
  s = r.state;
  c = applyOnboardingCallback(s, "ob:deadline:none", { canWrite: true, ctx: null });
  s = c.state!;
  assert.equal(s.step, "summary");
  assert.equal(s.data.goal?.months, null);
  const payload = buildSavePayload(s, TODAY);
  assert.deepEqual(payload.goal, { title: "Viagem", target_amount: 8000 });
  assert.match(summaryText(s, TODAY), /\(sem prazo\)/);
});

// --- Cancelar, refazer, permissão, já configurado ---------------------------
test("cancelar apaga o estado e nada é salvo", () => {
  const s = flowToSummary();
  const c = applyOnboardingCallback(s, "ob:cancel", { canWrite: true, ctx: null });
  assert.equal(c.state, null);
  assert.equal(c.effect.kind, "delete_and_send");
  assert.match(c.effect.text, /nada foi salvo/);
});

test("refazer recomeça do zero na renda", () => {
  const s = flowToSummary();
  const c = applyOnboardingCallback(s, "ob:redo", { canWrite: true, ctx: null });
  assert.equal(c.state!.step, "income");
  assert.deepEqual(c.state!.data.fixedCosts, {});
  assert.equal(c.state!.data.income, undefined);
});

test("quem só consulta não faz onboarding", () => {
  const s = startOnboardingState();
  const c = applyOnboardingCallback(s, "ob:start", { canWrite: false, ctx: null });
  assert.equal(c.state, null);
  assert.equal(c.effect.kind, "delete_and_send");
  assert.equal(c.effect.text, VIEWER_MSG);
});

test("já configurado: Começar oferece refazer ou sair", () => {
  const ctx: OnboardingContext = {
    income: 5000,
    budgets: [{ category: "Alimentação", monthly_limit: 800 }],
    goals: [{ title: "Reserva de emergência", target_amount: 10000 }],
  };
  assert.equal(isFullyConfigured(ctx), true);
  assert.equal(isFullyConfigured({ income: null, budgets: [], goals: [] }), false);
  assert.equal(isFullyConfigured({ income: 5000, budgets: [], goals: [{ title: "X", target_amount: 1 }] }), false);
  const c = applyOnboardingCallback(null, "ob:start", { canWrite: true, ctx });
  assert.equal(c.effect.kind, "send_text");
  assert.match(c.effect.text, /já está configurada/);
  assert.match(c.effect.text, /R\$ 5\.000,00/);
  assert.ok((c.effect.kind === "send_text" ? c.effect.keyboard : undefined)?.flat().some((b) => b.callback_data === "ob:redo"));
  assert.match(alreadyConfiguredText(ctx), /1 categoria com limite/);
});

test("botão antigo sem estado avisa que o fluxo terminou", () => {
  const c = applyOnboardingCallback(null, "ob:costs_done", { canWrite: true, ctx: null });
  assert.equal(c.effect.kind, "send_text");
  assert.equal(c.effect.text, FINISHED_MSG);
});

test("parseOnboardingRow rejeita passo inválido e aceita linha válida", () => {
  assert.equal(parseOnboardingRow("nao_existe", {}), null);
  assert.equal(parseOnboardingRow("income", null), null);
  const row = parseOnboardingRow("fixed_costs", { income: 3500, fixedCosts: { Moradia: 1200, Contas: "xx" } });
  assert.ok(row);
  assert.equal(row.step, "fixed_costs");
  assert.equal(row.data.income, 3500);
  assert.deepEqual(row.data.fixedCosts, { Moradia: 1200 });
});
