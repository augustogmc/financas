import assert from "node:assert/strict";
import { test } from "node:test";
import { formatBRL } from "../src/parse.js";
import {
  computeGoalProgress,
  findGoalByName,
  formatDateBr,
  goalProgressDetail,
  goalProgressLine,
  monthlyNeeded,
  monthsBetweenMonths,
  monthsToGoal,
  type GoalInput,
  type GoalProgress,
} from "../src/goalProgress.js";

function goal(partial: Partial<GoalInput> = {}): GoalInput {
  return { title: "Viagem", target_amount: 10000, saved_amount: 0, deadline: null, ...partial };
}

test("(a) mesesParaChegar arredonda para cima", () => {
  // 10000 / 4380 = 2,28… -> 3 meses.
  assert.equal(monthsToGoal(10000, 4380), 3);
  // Divisão exata não arredonda para cima: 9000 / 3000 = 3.
  assert.equal(monthsToGoal(9000, 3000), 3);
  // 9001 / 3000 = 3,0003… -> 4 meses.
  assert.equal(monthsToGoal(9001, 3000), 4);
  // Singular: 1000 / 1000 = 1 mês.
  assert.equal(monthsToGoal(1000, 1000), 1);
  // Sem restante ou sem sobra: null.
  assert.equal(monthsToGoal(0, 4380), null);
  assert.equal(monthsToGoal(10000, 0), null);
  assert.equal(monthsToGoal(10000, -100), null);
  assert.equal(monthsToGoal(10000, null), null);
});

test("(b) mensalNecessario com deadline", () => {
  // Dez/2026 -> Jun/2027 = 6 meses: 10000 / 6 = 1666,67.
  const v = monthlyNeeded(10000, "2027-06-30", "2026-12");
  assert.ok(v !== null && Math.abs(v - 10000 / 6) < 0.01);
  assert.equal(monthsBetweenMonths("2026-12", "2027-06"), 6);
  assert.equal(monthsBetweenMonths("2026-12", "2026-12"), 0);
  assert.equal(monthsBetweenMonths("2026-12", "2027-12"), 12);
  assert.equal(monthsBetweenMonths("2026-12", "2026-11"), -1);
});

test("(c) sem deadline: só mesesParaChegar, sem mensalNecessario", () => {
  const p = computeGoalProgress(goal({ deadline: null }), 4380, "2026-12-09");
  assert.equal(p.monthsToGoal, 3);
  assert.equal(p.monthlyNeeded, null);
  assert.equal(p.deadline, null);
  assert.equal(
    goalProgressLine(p),
    `Viagem: faltam ${formatBRL(10000)} · guardando ${formatBRL(4380)}/mês você chega em 3 meses.`
  );
});

test("(d) meta batida", () => {
  const p = computeGoalProgress(goal({ saved_amount: 10000 }), 4380, "2026-12-09");
  assert.equal(p.remaining, 0);
  assert.equal(p.reached, true);
  assert.equal(p.monthsToGoal, null);
  assert.equal(p.monthlyNeeded, null);
  assert.equal(goalProgressLine(p), "Viagem: Meta batida 🎉");
  // Guardou mais do que o alvo: também batida, sem restante negativo.
  const over = computeGoalProgress(goal({ saved_amount: 12000 }), 4380, "2026-12-09");
  assert.equal(over.remaining, 0);
  assert.equal(over.reached, true);
});

test("(e) netMensal <= 0: sem sobra para guardar", () => {
  for (const net of [0, -500]) {
    const p = computeGoalProgress(goal({ deadline: "2027-06-30" }), net, "2026-12-09");
    assert.equal(p.monthsToGoal, null);
    assert.equal(
      goalProgressLine(p),
      `Viagem: faltam ${formatBRL(10000)} · Seu mês está no vermelho — sem sobra para guardar nesta meta.`
    );
  }
});

test("(f) prazo neste mês: mensalNecessario é o restante inteiro", () => {
  const p = computeGoalProgress(goal({ deadline: "2026-12-31" }), 4380, "2026-12-09");
  assert.equal(p.monthlyNeeded, 10000);
  assert.equal(
    goalProgressLine(p),
    `Viagem: faltam ${formatBRL(10000)} · guardando ${formatBRL(4380)}/mês você chega em 3 meses · para chegar até 31/12/2026, guarde ${formatBRL(10000)}/mês.`
  );
  // Prazo já passado: também tudo neste mês.
  const past = computeGoalProgress(goal({ deadline: "2026-11-30" }), 4380, "2026-12-09");
  assert.equal(past.monthlyNeeded, 10000);
});

test("exemplo da spec: Viagem R$ 10.000, prazo 30/06/2027, sobra R$ 4.380", () => {
  const p = computeGoalProgress(goal({ deadline: "2027-06-30" }), 4380, "2026-12-09");
  assert.equal(p.remaining, 10000);
  assert.equal(p.reached, false);
  assert.equal(p.monthsToGoal, 3);
  assert.ok(p.monthlyNeeded !== null && Math.abs(p.monthlyNeeded - 10000 / 6) < 0.01);
  assert.equal(
    goalProgressLine(p),
    `Viagem: faltam ${formatBRL(10000)} · guardando ${formatBRL(4380)}/mês você chega em 3 meses · para chegar até 30/06/2027, guarde ${formatBRL(10000 / 6)}/mês.`
  );
  // O detalhe (sem título) é o que o app mostra no card.
  assert.equal(
    goalProgressDetail(p),
    `faltam ${formatBRL(10000)} · guardando ${formatBRL(4380)}/mês você chega em 3 meses · para chegar até 30/06/2027, guarde ${formatBRL(10000 / 6)}/mês.`
  );
});

test("formato de data brasileiro", () => {
  assert.equal(formatDateBr("2027-06-30"), "30/06/2027");
  assert.equal(formatDateBr("2026-12-31"), "31/12/2026");
  assert.equal(formatDateBr("sem-data"), "sem-data");
});

test("findGoalByName: igualdade, contém e sem acento", () => {
  const goals: GoalProgress[] = [
    computeGoalProgress(goal({ title: "Viagem teste" }), 4380, "2026-12-09"),
    computeGoalProgress(goal({ title: "Reserva de emergência", target_amount: 5000 }), 4380, "2026-12-09"),
  ];
  assert.equal(findGoalByName(goals, "viagem teste")?.title, "Viagem teste");
  assert.equal(findGoalByName(goals, "viagem")?.title, "Viagem teste");
  assert.equal(findGoalByName(goals, "reserva de emergencia")?.title, "Reserva de emergência");
  assert.equal(findGoalByName(goals, "carro"), null);
  assert.equal(findGoalByName(goals, null), null);
  assert.equal(findGoalByName(goals, ""), null);
});
