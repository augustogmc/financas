// Testes da conversa do bot (v1.7) — saudações, perguntas de
// consulta e fallback. Tudo puro e determinístico: nenhum teste
// chama IA, Telegram ou rede. Roda com: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { formatBRL } from "../src/parse.js";
import { isEssentialCategory } from "../src/categories.js";
import {
  detectExportCsv,
  detectMonthlyReport,
  detectQuery,
  detectSimulation,
  detectSmallTalk,
  detectSplitRequest,
  exportCsvCaption,
  formatQueryAnswer,
  formatShortDate,
  greetingText,
  humanFallbackText,
  missingValueText,
  monthNamePt,
  normalizeText,
  pluggyAccountLabel,
  smallTalkText,
  splitRequestText,
  type MonthTotals,
} from "../src/conversation.js";
import { simulatePurchase } from "../src/simulation.js";
import { computeGoalProgress } from "../src/goalProgress.js";

const TOTALS: MonthTotals = {
  totalReceitas: 4800,
  totalDespesas: 1234.56,
  byCategory: [
    { category: "Alimentação", total: 500 },
    { category: "Transporte", total: 300 },
    { category: "Moradia", total: 200 },
    { category: "Lazer e entretenimento", total: 234.56 },
  ],
};
const EMPTY: MonthTotals = { totalReceitas: 0, totalDespesas: 0, byCategory: [] };

test("normaliza texto: minúsculas, sem acento, sem pontuação", () => {
  assert.equal(normalizeText("  Oi, tudo bem?  "), "oi tudo bem");
  assert.equal(normalizeText("QUANTO GASTEI COM SAÚDE?"), "quanto gastei com saude");
});

test("saudações comuns (caso do teste real: 'oi, tudo bem?')", () => {
  assert.equal(detectSmallTalk("oi, tudo bem?"), "greeting");
  assert.equal(detectSmallTalk("Oi"), "greeting");
  assert.equal(detectSmallTalk("olá"), "greeting");
  assert.equal(detectSmallTalk("bom dia"), "greeting");
  assert.equal(detectSmallTalk("boa tarde"), "greeting");
  assert.equal(detectSmallTalk("boa noite"), "greeting");
  assert.equal(detectSmallTalk("e aí"), "greeting");
  assert.equal(detectSmallTalk("tudo bem?"), "greeting");
  assert.equal(detectSmallTalk("como vai?"), "greeting");
});

test("agradecimento responde como papo, não como gasto", () => {
  assert.equal(detectSmallTalk("obrigado"), "thanks");
  assert.equal(detectSmallTalk("muito obrigado!"), "thanks");
  assert.equal(detectSmallTalk("valeu"), "thanks");
});

test("saudação não rouba gasto nem pergunta", () => {
  assert.equal(detectSmallTalk("oi, gastei 45 no mercado"), null);
  assert.equal(detectSmallTalk("bom dia, qual meu saldo?"), null);
  assert.equal(detectSmallTalk("gastei 45 no mercado"), null);
  assert.equal(detectSmallTalk("quanto gastei esse mês?"), null);
});

test("saudação menciona o que o bot faz e varia com o período do dia", () => {
  assert.match(greetingText(9), /Bom dia!/);
  assert.match(greetingText(15), /Boa tarde!/);
  assert.match(greetingText(21), /Boa noite!/);
  assert.match(greetingText(9), /quanto você gastou no mês/);
  assert.equal(smallTalkText("thanks"), "Por nada! Se precisar de mais alguma coisa, é só falar.");
});

test("pergunta de gasto do mês (caso do teste real: 'quanto gastei esse mês?')", () => {
  assert.deepEqual(detectQuery("quanto gastei esse mês?"), { kind: "month_spent" });
  assert.deepEqual(detectQuery("Quando já gastei esse mês?"), { kind: "month_spent" });
  assert.deepEqual(detectQuery("quanto eu gastei?"), { kind: "month_spent" });
  assert.deepEqual(detectQuery("meus gastos esse mês"), { kind: "month_spent" });
  // v1.8.2: gíria "torrei" também é consulta, não gasto ("Quanto torrei esse mês?")
  assert.deepEqual(detectQuery("quanto torrei esse mês?"), { kind: "month_spent" });
  assert.deepEqual(detectQuery("quanto torrei com mercado esse mês?"), { kind: "category_spent", category: "Alimentação" });
  // v1.9.0: apelidos casam com a categoria nova ("mercado" -> Alimentação,
  // "aluguel" -> Moradia, "streaming" -> Lazer e entretenimento)
  assert.deepEqual(detectQuery("quanto gastei com aluguel esse mês?"), { kind: "category_spent", category: "Moradia" });
  assert.deepEqual(detectQuery("quanto gastei com streaming esse mês?"), { kind: "category_spent", category: "Lazer e entretenimento" });
  assert.deepEqual(detectQuery("quanto gastei com a fatura do cartão esse mês?"), { kind: "category_spent", category: "Dívidas e financiamentos" });
});

test("pergunta de receita do mês", () => {
  assert.deepEqual(detectQuery("quanto ganhei esse mês?"), { kind: "month_income" });
  assert.deepEqual(detectQuery("quanto entrou esse mês?"), { kind: "month_income" });
  assert.deepEqual(detectQuery("quanto recebi esse mês?"), { kind: "month_income" });
});

test("pergunta de saldo", () => {
  assert.deepEqual(detectQuery("qual meu saldo?"), { kind: "month_balance" });
  assert.deepEqual(detectQuery("quanto tenho?"), { kind: "month_balance" });
  assert.deepEqual(detectQuery("quanto sobrou esse mês?"), { kind: "month_balance" });
  assert.deepEqual(detectQuery("meu saldo"), { kind: "month_balance" });
});

test("projeção de saldo vira consulta de projeção (v1.17.0)", () => {
  assert.deepEqual(detectQuery("projeção de saldo"), { kind: "projection" });
  assert.deepEqual(detectQuery("qual a projeção do meu saldo?"), { kind: "projection" });
  assert.deepEqual(detectQuery("projetar meu saldo"), { kind: "projection" });
  assert.deepEqual(detectQuery("quanto vou ter em 3 meses?"), { kind: "projection" });
  assert.deepEqual(detectQuery("quanto vou ter em 6 meses?"), { kind: "projection" });
  assert.deepEqual(detectQuery("quanto vou ter em 12 meses?"), { kind: "projection" });
  assert.deepEqual(detectQuery("quanto terei em 6 meses?"), { kind: "projection" });
  assert.deepEqual(detectQuery("quanto vou ter?"), { kind: "projection" });
  // "quanto tenho?" continua sendo saldo do mês, não projeção.
  assert.deepEqual(detectQuery("quanto tenho?"), { kind: "month_balance" });
});

test("resposta da projeção com os três valores e as premissas", () => {
  const totals: MonthTotals = {
    ...TOTALS,
    projection: {
      hasIncome: true,
      hasHistory: true,
      currentBalance: 1000,
      monthlyIncome: 4800,
      fixedBillsMonthly: 120,
      variableMonthlyAverage: 900,
      monthsWithHistory: 3,
      futureInstallments12: 90,
      projected3: 12250,
      projected6: 23590,
      projected12: 46270,
    },
  };
  const answer = formatQueryAnswer({ kind: "projection" }, "2026-12", totals, "2026-12-08");
  assert.match(answer, new RegExp(`Em 3 meses: ${formatBRL(12250).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(answer, /em 6 meses: /);
  assert.match(answer, /em 12 meses: /);
  assert.match(answer, /Considerando renda /);
  assert.match(answer, /contas fixas /);
  assert.match(answer, /média de gastos variáveis /);
});

test("projeção sem renda pede para configurar", () => {
  const answer = formatQueryAnswer({ kind: "projection" }, "2026-12", TOTALS, "2026-12-08");
  assert.match(answer, /ainda não me disse sua renda mensal/);
  assert.match(answer, /\/configurar/);
});

// --- Simulação "posso comprar isso?" (v1.18.0) ------------------------------

test("simulação vira consulta com valor, parcelas e descrição", () => {
  assert.deepEqual(detectSimulation("posso comprar um celular de 2000?"), {
    amount: 2000,
    installments: 1,
    description: "celular",
  });
  assert.deepEqual(detectSimulation("cabe uma geladeira de 1500 em 10x?"), {
    amount: 1500,
    installments: 10,
    description: "geladeira",
  });
  assert.deepEqual(detectSimulation("posso comprar um carro de 50000 em 12x?"), {
    amount: 50000,
    installments: 12,
    description: "carro",
  });
  assert.deepEqual(detectSimulation("simular compra de R$ 2.500,00 em 6x"), {
    amount: 2500,
    installments: 6,
    description: null,
  });
  assert.deepEqual(detectSimulation("posso comprar um celular?"), {
    amount: null,
    installments: 1,
    description: "celular",
  });
  // "cabeça" não é "cabe"; gasto normal não é simulação.
  assert.equal(detectSimulation("dor de cabeça"), null);
  assert.equal(detectSimulation("gastei 45 no mercado"), null);
});

test("detectQuery roteia a simulação antes do fluxo de gasto", () => {
  assert.deepEqual(detectQuery("posso comprar um celular de 2000?"), {
    kind: "simulate_purchase",
    amount: 2000,
    installments: 1,
    description: "celular",
  });
  assert.deepEqual(detectQuery("cabe uma geladeira de 1500 em 10x?"), {
    kind: "simulate_purchase",
    amount: 1500,
    installments: 10,
    description: "geladeira",
  });
});

function simulationTotals(sim: MonthTotals["simulation"]): MonthTotals {
  return { ...TOTALS, simulation: sim };
}

test("resposta da simulação à vista que cabe", () => {
  const totals = simulationTotals(
    simulatePurchase(
      {
        currentBalance: 1000,
        monthlyIncome: 4800,
        fixedBillsMonthly: 120,
        variableMonthlyAverage: 900,
        monthsWithHistory: 3,
        futureInstallments: [],
        spentMonth: 0,
        unpaidFixed: 0,
        amount: 2000,
        installments: 1,
      },
      "2026-12-08",
      "2026-12"
    )
  );
  const answer = formatQueryAnswer(
    { kind: "simulate_purchase", amount: 2000, installments: 1, description: "celular" },
    "2026-12",
    totals,
    "2026-12-08"
  );
  assert.match(answer, /Celular \(R\$\s2\.000,00 à vista\) — Cabe ✅/);
  assert.match(answer, /Sobram R\$\s2\.800,00 no mês \(R\$\s116,67 por dia\) depois da compra\./);
});

test("resposta da simulação à vista que não cabe sugere parcelar", () => {
  const totals = simulationTotals(
    simulatePurchase(
      {
        currentBalance: 1000,
        monthlyIncome: 4800,
        fixedBillsMonthly: 120,
        variableMonthlyAverage: 900,
        monthsWithHistory: 3,
        futureInstallments: [],
        spentMonth: 0,
        unpaidFixed: 0,
        amount: 5000,
        installments: 1,
      },
      "2026-12-08",
      "2026-12"
    )
  );
  const answer = formatQueryAnswer(
    { kind: "simulate_purchase", amount: 5000, installments: 1, description: null },
    "2026-12",
    totals,
    "2026-12-08"
  );
  assert.match(answer, /Não cabe ❌/);
  assert.match(answer, /Faltam R\$\s200,00 no mês para comprar à vista\./);
  assert.match(answer, /Em 2x a parcela seria R\$\s2\.500,00 e caberia\./);
});

test("resposta da simulação parcelada que cabe e que não cabe", () => {
  const fits = simulationTotals(
    simulatePurchase(
      {
        currentBalance: 1000,
        monthlyIncome: 4800,
        fixedBillsMonthly: 120,
        variableMonthlyAverage: 900,
        monthsWithHistory: 3,
        futureInstallments: [],
        spentMonth: 0,
        unpaidFixed: 0,
        amount: 20000,
        installments: 12,
      },
      "2026-12-08",
      "2026-12"
    )
  );
  const fitsAnswer = formatQueryAnswer(
    { kind: "simulate_purchase", amount: 20000, installments: 12, description: "geladeira" },
    "2026-12",
    fits,
    "2026-12-08"
  );
  assert.match(fitsAnswer, /Geladeira \(R\$\s20\.000,00 em 12x\) — Cabe ✅/);
  assert.match(fitsAnswer, /Parcela de R\$\s1\.666,66\/mês · saldo em 12 meses ficaria R\$\s26\.360,00\./);

  const noFit = simulationTotals(
    simulatePurchase(
      {
        currentBalance: 0,
        monthlyIncome: 1000,
        fixedBillsMonthly: 100,
        variableMonthlyAverage: 400,
        monthsWithHistory: 3,
        futureInstallments: [],
        spentMonth: 0,
        unpaidFixed: 0,
        amount: 20000,
        installments: 12,
      },
      "2026-12-08",
      "2026-12"
    )
  );
  const noFitAnswer = formatQueryAnswer(
    { kind: "simulate_purchase", amount: 20000, installments: 12, description: null },
    "2026-12",
    noFit,
    "2026-12-08"
  );
  assert.match(noFitAnswer, /Não cabe ❌/);
  assert.match(noFitAnswer, /Em 12x o saldo em 12 meses ficaria -R\$\s14\.000,00 \(negativo\)\./);
  assert.match(noFitAnswer, /Em 40x a parcela seria R\$\s500,00 e caberia\./);
});

test("simulação sem valor pergunta quanto custa; sem renda pede para configurar", () => {
  const ask = formatQueryAnswer(
    { kind: "simulate_purchase", amount: null, installments: 1, description: "celular" },
    "2026-12",
    TOTALS,
    "2026-12-08"
  );
  assert.match(ask, /Quanto custa Celular\? Me diz o valor que eu simulo pra você\./);
  const noIncome = formatQueryAnswer(
    { kind: "simulate_purchase", amount: 2000, installments: 1, description: null },
    "2026-12",
    TOTALS,
    "2026-12-08"
  );
  assert.match(noIncome, /ainda não me disse sua renda mensal/);
  assert.match(noIncome, /\/configurar/);
});

test("projeção sem histórico avisa que é só renda e fixas", () => {
  const totals: MonthTotals = {
    ...TOTALS,
    projection: {
      hasIncome: true,
      hasHistory: false,
      currentBalance: 500,
      monthlyIncome: 4800,
      fixedBillsMonthly: 120,
      variableMonthlyAverage: 0,
      monthsWithHistory: 0,
      futureInstallments12: 0,
      projected3: 14540,
      projected6: 28580,
      projected12: 56660,
    },
  };
  const answer = formatQueryAnswer({ kind: "projection" }, "2026-12", totals, "2026-12-08");
  assert.match(answer, /Sem histórico de gastos/);
});

test("projeção negativa marca saldo negativo", () => {
  const totals: MonthTotals = {
    ...TOTALS,
    projection: {
      hasIncome: true,
      hasHistory: true,
      currentBalance: -200,
      monthlyIncome: 2000,
      fixedBillsMonthly: 500,
      variableMonthlyAverage: 1800,
      monthsWithHistory: 2,
      futureInstallments12: 100,
      projected3: -1200,
      projected6: -2100,
      projected12: -3900,
    },
  };
  const answer = formatQueryAnswer({ kind: "projection" }, "2026-12", totals, "2026-12-08");
  assert.match(answer, /saldo negativo/);
});

test("quanto posso gastar vira consulta de safe-to-spend (v1.15.0)", () => {
  assert.deepEqual(detectQuery("quanto posso gastar?"), { kind: "safe_to_spend" });
  assert.deepEqual(detectQuery("quanto posso gastar hoje?"), { kind: "safe_to_spend" });
  assert.deepEqual(detectQuery("quanto posso gastar esse mês?"), { kind: "safe_to_spend" });
  assert.deepEqual(detectQuery("posso gastar?"), { kind: "safe_to_spend" });
  // Com valor vira gasto, não pergunta.
  assert.equal(detectQuery("posso gastar 50?"), null);
});

test("resposta do quanto posso gastar com renda e contas a pagar", () => {
  const totals: MonthTotals = { ...TOTALS, monthlyIncome: 5000, unpaidFixed: 500 };
  const answer = formatQueryAnswer({ kind: "safe_to_spend" }, "2026-12", totals, "2026-12-08");
  // 5000 − 1234,56 − 500 = 3265,44 no mês; 24 dias restantes.
  assert.match(answer, /Você pode gastar /);
  assert.match(answer, /No mês ainda sobram /);
  assert.match(answer, /Renda /);
  assert.match(answer, /contas a pagar /);
});

test("quanto posso gastar sem renda pede para configurar", () => {
  const answer = formatQueryAnswer({ kind: "safe_to_spend" }, "2026-12", TOTALS, "2026-12-08");
  assert.match(answer, /ainda não me disse sua renda mensal/);
  assert.match(answer, /\/configurar/);
});

test("quanto posso gastar com mês comprometido mostra o estouro", () => {
  const totals: MonthTotals = { totalReceitas: 0, totalDespesas: 2000, byCategory: [], monthlyIncome: 1000, unpaidFixed: 500 };
  const answer = formatQueryAnswer({ kind: "safe_to_spend" }, "2026-12", totals, "2026-12-08");
  assert.match(answer, /mês já está comprometido em /);
});

test("pergunta de gasto por categoria", () => {
  assert.deepEqual(detectQuery("quanto gastei com mercado esse mês?"), {
    kind: "category_spent",
    category: "Alimentação",
  });
  assert.deepEqual(detectQuery("quanto gastei de alimentação esse mês?"), {
    kind: "category_spent",
    category: "Alimentação",
  });
  assert.deepEqual(detectQuery("quanto gastei com saúde?"), { kind: "category_spent", category: "Saúde" });
  assert.deepEqual(detectQuery("gastei com mercado esse mês"), {
    kind: "category_spent",
    category: "Alimentação",
  });
});

test("pergunta com valor não é pergunta — é lançamento", () => {
  assert.equal(detectQuery("gastei 45 no mercado"), null);
  assert.equal(detectQuery("quanto gastei com mercado 45?"), null);
  assert.equal(detectQuery("recebi 200 de freelance"), null);
});

test("gasto sem valor não vira pergunta de categoria", () => {
  // "gastei com mercado" (sem quanto/total/mês) é um gasto ao qual
  // falta o valor — o bot pergunta o valor, não o total da categoria.
  assert.equal(detectQuery("gastei com mercado"), null);
});

test("texto qualquer não é pergunta", () => {
  assert.equal(detectQuery("Ok falta identificar algo?"), null);
  assert.equal(detectQuery("não entendi nada"), null);
  assert.equal(detectQuery(""), null);
});

test("resposta de gasto do mês com as 3 maiores categorias", () => {
  const a = formatQueryAnswer({ kind: "month_spent" }, "2026-12", TOTALS);
  // formatBRL usa espaço inquebrável após "R$" — o \s casa com ele.
  assert.match(a, /Em dezembro você gastou R\$\s1\.234,56/);
  assert.match(a, /Alimentação — R\$\s500,00/);
  assert.match(a, /Transporte — R\$\s300,00/);
  assert.match(a, /Lazer e entretenimento — R\$\s234,56/);
  assert.doesNotMatch(a, /Contas/);
  // v1.10.0: divisão essencial / não essencial (essenciais: Alimentação 500 + Transporte 300 + Moradia 200).
  assert.match(a, /Essenciais R\$\s1\.000,00 · Não essenciais R\$\s234,56/);
});

test("resposta de gasto do mês inclui o ritmo de essenciais quando há orçamento (v1.11a)", () => {
  // Essenciais gastos: 500 + 300 + 200 = 1000; teto de essenciais: 600 + 800 = 1400.
  // Dia 08/31: esperado ~361 — 1000 está acima, então a linha aparece.
  const withBudgets: MonthTotals = {
    ...TOTALS,
    budgets: [
      { category: "Alimentação", monthly_limit: 600, spent: 500 },
      { category: "Moradia", monthly_limit: 800, spent: 200 },
    ],
  };
  const a = formatQueryAnswer({ kind: "month_spent" }, "2026-12", withBudgets, "2026-12-08");
  assert.match(a, /Ritmo: essenciais já somam R\$\s1\.000,00/);
  // Sem orçamentos, ou dentro do ritmo, não há linha de ritmo.
  assert.doesNotMatch(formatQueryAnswer({ kind: "month_spent" }, "2026-12", TOTALS, "2026-12-08"), /Ritmo:/);
  const within: MonthTotals = {
    totalReceitas: 0,
    totalDespesas: 20,
    byCategory: [{ category: "Alimentação", total: 20 }],
    budgets: [{ category: "Alimentação", monthly_limit: 600, spent: 20 }],
  };
  assert.doesNotMatch(formatQueryAnswer({ kind: "month_spent" }, "2026-12", within, "2026-12-08"), /Ritmo:/);
});

test("essencial / não essencial por categoria (v1.10.0)", () => {
  for (const c of ["Moradia", "Alimentação", "Saúde", "Transporte", "Educação", "Impostos e taxas", "Dívidas e financiamentos"]) {
    assert.equal(isEssentialCategory(c), true, c);
  }
  for (const c of ["Cuidados pessoais e vestuário", "Tecnologia e assinaturas", "Lazer e entretenimento", "Diversos"]) {
    assert.equal(isEssentialCategory(c), false, c);
  }
});

test("resposta de gasto do mês sem lançamentos", () => {
  assert.equal(
    formatQueryAnswer({ kind: "month_spent" }, "2026-12", EMPTY),
    "Ainda não registrei nenhum gasto em dezembro."
  );
  assert.equal(
    formatQueryAnswer({ kind: "month_income" }, "2026-12", EMPTY),
    "Ainda não registrei nenhuma receita em dezembro."
  );
  assert.equal(
    formatQueryAnswer({ kind: "month_balance" }, "2026-12", EMPTY),
    "Ainda não registrei nenhum lançamento em dezembro."
  );
});

test("resposta de receita e de saldo (com a ressalva do saldo do mês)", () => {
  assert.match(formatQueryAnswer({ kind: "month_income" }, "2026-12", TOTALS), /Em dezembro entraram R\$\s4\.800,00/);
  const b = formatQueryAnswer({ kind: "month_balance" }, "2026-12", TOTALS);
  assert.match(b, /entraram R\$\s4\.800,00 e saíram R\$\s1\.234,56/);
  assert.match(b, /Sobraram R\$\s3\.565,44/);
  assert.match(b, /saldo do mês, não o saldo da sua conta/);
  const neg = formatQueryAnswer(
    { kind: "month_balance" },
    "2026-12",
    { totalReceitas: 100, totalDespesas: 250, byCategory: [] }
  );
  assert.match(neg, /Você gastou R\$\s150,00 a mais do que ganhou/);
});

test("resposta de gasto por categoria, com e sem lançamentos", () => {
  // Compara com o próprio formatBRL para não depender do espaço
  // inquebrável que o Intl usa após "R$".
  assert.equal(
    formatQueryAnswer({ kind: "category_spent", category: "Alimentação" }, "2026-12", TOTALS),
    `Em dezembro você gastou ${formatBRL(500)} com Alimentação.`
  );
  assert.equal(
    formatQueryAnswer({ kind: "category_spent", category: "Lazer e entretenimento" }, "2026-12", EMPTY),
    "Você ainda não gastou nada com Lazer e entretenimento em dezembro."
  );
});

// --- Progresso das metas (v1.22.0) -----------------------------------------

test("progresso da meta vira consulta com o nome citado", () => {
  assert.deepEqual(detectQuery("quanto falta para minha meta?"), { kind: "goal_progress", goalName: null });
  assert.deepEqual(detectQuery("quanto falta para a meta viagem teste?"), { kind: "goal_progress", goalName: "viagem teste" });
  assert.deepEqual(detectQuery("quando chego na minha meta?"), { kind: "goal_progress", goalName: null });
  assert.deepEqual(detectQuery("quando vou conseguir juntar para viagem?"), { kind: "goal_progress", goalName: "viagem" });
  assert.deepEqual(detectQuery("quanto preciso guardar por mês para viagem?"), { kind: "goal_progress", goalName: "viagem" });
  assert.deepEqual(detectQuery("quanto preciso guardar por mês?"), { kind: "goal_progress", goalName: null });
  // Com dígito também casa (a detecção roda antes do guarda de dígitos).
  assert.deepEqual(detectQuery("quanto preciso guardar por mês para a viagem de 10000?"), { kind: "goal_progress", goalName: "viagem" });
  // Não rouba as outras consultas.
  assert.deepEqual(detectQuery("quanto gastei esse mês?"), { kind: "month_spent" });
  assert.deepEqual(detectQuery("quanto posso gastar?"), { kind: "safe_to_spend" });
  assert.deepEqual(detectQuery("qual a projeção do meu saldo?"), { kind: "projection" });
});

test("resposta do progresso: uma linha por meta, só a citada quando há nome", () => {
  const goals = [
    computeGoalProgress({ title: "Viagem", target_amount: 10000, saved_amount: 0, deadline: "2027-06-30" }, 4380, "2026-12-09"),
    computeGoalProgress({ title: "Reserva", target_amount: 5000, saved_amount: 5000, deadline: null }, 4380, "2026-12-09"),
  ];
  const totals: MonthTotals = { ...TOTALS, goalProgress: { hasIncome: true, monthlyNet: 4380, goals } };
  const all = formatQueryAnswer({ kind: "goal_progress", goalName: null }, "2026-12", totals, "2026-12-09");
  assert.equal(
    all,
    `Viagem: faltam ${formatBRL(10000)} · guardando ${formatBRL(4380)}/mês você chega em 3 meses · para chegar até 30/06/2027, guarde ${formatBRL(10000 / 6)}/mês.\nReserva: Meta batida 🎉`
  );
  const one = formatQueryAnswer({ kind: "goal_progress", goalName: "viagem" }, "2026-12", totals, "2026-12-09");
  assert.match(one, /^Viagem: faltam /);
  assert.doesNotMatch(one, /Reserva/);
  const missing = formatQueryAnswer({ kind: "goal_progress", goalName: "carro" }, "2026-12", totals, "2026-12-09");
  assert.match(missing, /Não achei nenhuma meta chamada "carro"/);
  assert.match(missing, /Viagem: faltam /);
});

test("progresso sem metas e sem renda", () => {
  const empty: MonthTotals = { ...TOTALS, goalProgress: { hasIncome: true, monthlyNet: 4380, goals: [] } };
  assert.match(
    formatQueryAnswer({ kind: "goal_progress", goalName: null }, "2026-12", empty, "2026-12-09"),
    /ainda não tem nenhuma meta/
  );
  const noIncome = formatQueryAnswer({ kind: "goal_progress", goalName: null }, "2026-12", TOTALS, "2026-12-09");
  assert.match(noIncome, /ainda não me disse sua renda mensal/);
});

test("nome do mês em português", () => {
  assert.equal(monthNamePt("2026-12"), "dezembro");
  assert.equal(monthNamePt("2026-01"), "janeiro");
  assert.equal(monthNamePt("2026-07"), "julho");
  assert.equal(monthNamePt("dezembro"), "dezembro");
});

test("fallback novo pergunta o que a pessoa queria (não pede valor)", () => {
  const f = humanFallbackText();
  assert.match(f, /Não entendi direito/);
  assert.match(f, /lançar um gasto ou consultar alguma coisa/);
  assert.match(f, /quanto gastei esse mês/);
  assert.doesNotMatch(f, /Não consegui extrair o valor/);
});

test("falta de valor pede o valor de forma direta", () => {
  assert.match(missingValueText(), /Faltou o valor/);
});

test("dividir lançamento no bot: detecta o pedido e orienta para o app (v1.21.0)", () => {
  assert.equal(detectSplitRequest("divide esse gasto em duas categorias"), true);
  assert.equal(detectSplitRequest("quero dividir o mercado"), true);
  assert.equal(detectSplitRequest("como faço a divisão dessa despesa?"), true);
  assert.equal(detectSplitRequest("dividir essa compra"), true);
  assert.equal(detectSplitRequest("gastei 45 no mercado"), false);
  assert.equal(detectSplitRequest("quanto gastei esse mês?"), false);
  assert.match(splitRequestText(), /no app, na aba Lançamentos/);
});

test("relatório mensal: detecção e mês nomeado (v1.23.0)", () => {
  // Sem mês: mês atual (null).
  assert.deepEqual(detectMonthlyReport("relatório do mês"), { kind: "monthly_report", month: null });
  assert.deepEqual(detectMonthlyReport("meu relatório mensal"), { kind: "monthly_report", month: null });
  assert.deepEqual(detectMonthlyReport("quanto foi o mês?"), { kind: "monthly_report", month: null });
  assert.deepEqual(detectMonthlyReport("resumo do mês em recibo"), { kind: "monthly_report", month: null });
  // Mês nomeado: aquele mês do ano atual (o ano vem de todayBrasilia()).
  const year = new Date().getFullYear();
  assert.deepEqual(detectMonthlyReport("relatório de dezembro"), {
    kind: "monthly_report",
    month: `${year}-12`,
  });
  assert.deepEqual(detectMonthlyReport("relatório de novembro"), {
    kind: "monthly_report",
    month: `${year}-11`,
  });
  // Não é relatório: perguntas de gasto e lançamentos passam longe.
  assert.equal(detectMonthlyReport("quanto gastei esse mês?"), null);
  assert.equal(detectMonthlyReport("gastei 45 no mercado"), null);
  assert.equal(detectMonthlyReport("qual meu saldo?"), null);
});

test("relatório mensal: detectQuery roteia antes do fluxo de gasto (v1.23.0)", () => {
  assert.deepEqual(detectQuery("relatório de dezembro"), {
    kind: "monthly_report",
    month: `${new Date().getFullYear()}-12`,
  });
  assert.deepEqual(detectQuery("relatório do mês"), { kind: "monthly_report", month: null });
});

test("relatório mensal: resposta é o recibo formatado (v1.23.0)", () => {
  const report: MonthTotals["monthlyReport"] = {
    month: "2026-12",
    totalReceitas: 4800,
    totalDespesas: 380,
    incomeByCategory: [{ category: "Salário", total: 4800 }],
    expenseByCategory: [
      { category: "Alimentação", total: 300 },
      { category: "Lazer e entretenimento", total: 80 },
    ],
    essentials: 300,
    nonEssentials: 80,
    fixedBillsPaid: { count: 0, total: 0 },
    installments: { count: 0, total: 0 },
    balance: 4420,
  };
  const totals: MonthTotals = { ...TOTALS, monthlyReport: report };
  const answer = formatQueryAnswer({ kind: "monthly_report", month: "2026-12" }, "2026-12", totals, "2026-12-09");
  assert.match(answer, /RECIBO — dezembro 2026/);
  assert.match(answer, new RegExp(`RECEITAS — ${formatBRL(4800).replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&")}`));
  assert.match(answer, new RegExp(`SALDO DO MÊS — ${formatBRL(4420).replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&")}`));
  // Sem relatório carregado: pede para tentar de novo, sem quebrar.
  assert.match(
    formatQueryAnswer({ kind: "monthly_report", month: null }, "2026-12", TOTALS, "2026-12-09"),
    /Não consegui montar o relatório/
  );
});

test("exportação CSV: detecção e mês nomeado (v1.24.0)", () => {
  // Sem mês: mês atual (null).
  assert.deepEqual(detectExportCsv("exportar csv"), { kind: "export_csv", month: null });
  assert.deepEqual(detectExportCsv("exportar o mês"), { kind: "export_csv", month: null });
  assert.deepEqual(detectExportCsv("baixar csv"), { kind: "export_csv", month: null });
  // Mês nomeado: aquele mês do ano atual (o ano vem de todayBrasilia()).
  const year = new Date().getFullYear();
  assert.deepEqual(detectExportCsv("exportar dezembro"), {
    kind: "export_csv",
    month: `${year}-12`,
  });
  assert.deepEqual(detectExportCsv("me manda o csv de dezembro"), {
    kind: "export_csv",
    month: `${year}-12`,
  });
  // "março" casa mesmo com o acento perdido na normalização.
  assert.deepEqual(detectExportCsv("exportar março"), {
    kind: "export_csv",
    month: `${year}-03`,
  });
  // Não é exportação: perguntas de gasto e lançamentos passam longe.
  assert.equal(detectExportCsv("quanto gastei esse mês?"), null);
  assert.equal(detectExportCsv("gastei 45 no mercado"), null);
  assert.equal(detectExportCsv("qual meu saldo?"), null);
  assert.equal(detectExportCsv("relatório de dezembro"), null);
});

test("exportação CSV: detectQuery roteia antes do fluxo de gasto (v1.24.0)", () => {
  assert.deepEqual(detectQuery("exportar dezembro"), {
    kind: "export_csv",
    month: `${new Date().getFullYear()}-12`,
  });
  assert.deepEqual(detectQuery("exportar csv"), { kind: "export_csv", month: null });
});

test("exportação CSV: legenda com a contagem (v1.24.0)", () => {
  assert.equal(exportCsvCaption("2026-12", 2), "Aqui está o CSV de dezembro — 2 lançamentos.");
  assert.equal(exportCsvCaption("2026-12", 1), "Aqui está o CSV de dezembro — 1 lançamento.");
  assert.equal(exportCsvCaption("2026-12", 0), "Aqui está o CSV de dezembro — o mês não tem lançamentos.");
  const totals: MonthTotals = { ...TOTALS, exportCsv: { month: "2026-12", count: 2 } };
  assert.equal(
    formatQueryAnswer({ kind: "export_csv", month: "2026-12" }, "2026-12", totals, "2026-12-09"),
    "Aqui está o CSV de dezembro — 2 lançamentos."
  );
  // Sem dados carregados: pede para tentar de novo, sem quebrar.
  assert.match(
    formatQueryAnswer({ kind: "export_csv", month: null }, "2026-12", TOTALS, "2026-12-09"),
    /Não consegui exportar o CSV/
  );
});

// --- Saldos do banco (v1.33.2) ----------------------------------------------

test("saldos do banco viram consulta própria, sem roubar o saldo do app", () => {
  assert.deepEqual(detectQuery("qual o saldo do meu banco?"), { kind: "pluggy_balances" });
  assert.deepEqual(detectQuery("saldo da conta corrente?"), { kind: "pluggy_balances" });
  assert.deepEqual(detectQuery("quanto tenho no nubank?"), { kind: "pluggy_balances" });
  assert.deepEqual(detectQuery("qual o saldo do meu cartão?"), { kind: "pluggy_balances" });
  // Saldo do app não muda.
  assert.deepEqual(detectQuery("qual meu saldo?"), { kind: "month_balance" });
  assert.deepEqual(detectQuery("quanto tenho?"), { kind: "month_balance" });
  assert.deepEqual(detectQuery("qual o saldo da conta?"), { kind: "month_balance" });
  // Pergunta de gasto no cartão continua sendo pergunta de gasto (a
  // categoria "Dívidas e financiamentos" tem "cartão" como apelido),
  // nunca saldos do banco.
  assert.deepEqual(detectQuery("quanto gastei no cartão esse mês?"), { kind: "category_spent", category: "Dívidas e financiamentos" });
});

test("resposta dos saldos do banco com contas, vencimento e o aviso do saldo do app", () => {
  const totals: MonthTotals = {
    ...TOTALS,
    pluggyBalances: {
      accounts: [
        { name: "Nu Pagamentos S.A.", type: "BANK", subtype: "CHECKING_ACCOUNT", balance: 249.14, updated_at: "2026-12-11T19:00:00.000Z" },
        { name: "platinum", type: "CREDIT", subtype: "CREDIT_CARD", balance: 3936.77, updated_at: "2026-12-11T19:00:00.000Z" },
      ],
      consentExpiresAt: "2027-12-11",
      institutionName: "MeuPluggy",
    },
  };
  const answer = formatQueryAnswer({ kind: "pluggy_balances" }, "2026-12", totals, "2026-12-11");
  assert.ok(answer.includes("Nu Pagamentos S.A. — Conta corrente: "));
  assert.ok(answer.includes(formatBRL(249.14)));
  assert.ok(answer.includes("platinum — Cartão de crédito: "));
  assert.ok(answer.includes(formatBRL(3936.77)));
  assert.match(answer, /atualizado em 11\/12\/2026/);
  assert.match(answer, /válida até 11\/12\/2027/);
  assert.match(answer, /saldo do app/);
  assert.match(answer, /qual meu saldo\?/);
});

test("resposta dos saldos do banco sem banco conectado", () => {
  const totals: MonthTotals = {
    ...TOTALS,
    pluggyBalances: { accounts: [], consentExpiresAt: null, institutionName: null },
  };
  const answer = formatQueryAnswer({ kind: "pluggy_balances" }, "2026-12", totals, "2026-12-11");
  assert.match(answer, /ainda não tem nenhum banco conectado/);
  assert.match(answer, /aba Conta/);
});

test("rótulo da conta e data curta (v1.33.2)", () => {
  assert.equal(pluggyAccountLabel({ type: "BANK", subtype: "CHECKING_ACCOUNT" }), "Conta corrente");
  assert.equal(pluggyAccountLabel({ type: "CREDIT", subtype: "CREDIT_CARD" }), "Cartão de crédito");
  assert.equal(pluggyAccountLabel({ type: "BANK", subtype: "SAVINGS_ACCOUNT" }), "Poupança");
  assert.equal(pluggyAccountLabel({ type: "CREDIT", subtype: null }), "Crédito");
  assert.equal(pluggyAccountLabel({ type: "BANK", subtype: null }), "Conta");
  assert.equal(formatShortDate("2026-12-11T19:00:00.000Z"), "11/12/2026");
  assert.equal(formatShortDate("2027-12-11"), "11/12/2027");
});
