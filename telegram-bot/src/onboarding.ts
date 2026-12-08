// Onboarding guiado do bot do Telegram (v1.5).
//
// Máquina de estados PURA e testável (telegram-bot/tests/onboarding.test.ts):
// nenhuma chamada de rede, Telegram ou banco aqui. O webhook
// (src/lib/server/telegramBot.ts) orquestra: carrega o estado da tabela
// telegram_onboarding, chama as transições daqui, persiste o novo estado
// e envia as mensagens. O estado vive no banco porque o webhook
// serverless não tem memória entre invocações.
//
// Fluxo (uma pergunta por vez, mínimo de digitação):
//   welcome -> income -> fixed_costs -> fixed_cost_value (por categoria)
//   -> goal_kind -> goal_title (só para "Outro") -> goal_amount
//   -> goal_deadline -> summary -> (salvar | refazer | cancelar)
// Nada é salvo em profiles/budgets/goals antes do "Salvar tudo" do resumo.
// Quem só consulta (can_add=false) não faz onboarding: o orquestrador
// passa canWrite=false e as transições recusam com mensagem amigável.
import { formatBRL, parseAmount } from "./parse.js";

export type OnboardingStep =
  | "welcome"
  | "income"
  | "fixed_costs"
  | "fixed_cost_value"
  | "goal_kind"
  | "goal_title"
  | "goal_amount"
  | "goal_deadline"
  | "summary";

export interface OnboardingGoalData {
  kind: string;
  title: string;
  amount?: number;
  /** Prazo em meses; null = sem prazo; undefined = ainda não escolhido. */
  months?: number | null;
}

export interface OnboardingData {
  income?: number;
  incomeSkipped?: boolean;
  fixedCosts: Record<string, number>;
  fixedCostsSkipped?: boolean;
  goal?: OnboardingGoalData;
  goalSkipped?: boolean;
  /** Usuário escolheu criar outra meta mesmo com meta(s) na casa. */
  goalNew?: boolean;
  /** Categoria aguardando o valor (passo fixed_cost_value). */
  pendingCategory?: string;
}

export interface OnboardingState {
  step: OnboardingStep;
  data: OnboardingData;
}

/** O que o orquestrador já sabe da casa (para pular o que já existe). */
export interface OnboardingContext {
  income: number | null;
  budgets: { category: string; monthly_limit: number }[];
  goals: { title: string; target_amount: number }[];
}

export interface InlineButton {
  text: string;
  callback_data: string;
}

export interface SavePayload {
  income?: number;
  fixed_costs: { category: string; monthly_limit: number }[];
  goal?: { title: string; target_amount: number; deadline?: string };
}

/** Categorias de custo fixo oferecidas no onboarding (lista do briefing). */
export const FIXED_COST_CATEGORIES = [
  "Moradia",
  "Alimentação",
  "Transporte",
  "Saúde",
  "Educação",
  "Tecnologia e assinaturas",
  "Lazer e entretenimento",
  "Impostos e taxas",
  "Dívidas e financiamentos",
  "Diversos",
] as const;

export const GOAL_KINDS = [
  { key: "emergencia", title: "Reserva de emergência", emoji: "🛟" },
  { key: "viagem", title: "Viagem", emoji: "✈️" },
  { key: "carro", title: "Carro", emoji: "🚗" },
  { key: "casa", title: "Casa própria", emoji: "🏠" },
  { key: "outro", title: "Outro", emoji: "✏️" },
] as const;

const GOAL_TITLES: Record<string, string> = {
  emergencia: "Reserva de emergência",
  viagem: "Viagem",
  carro: "Carro",
  casa: "Casa própria",
  outro: "Outro",
};

export const VIEWER_MSG =
  "Você só pode consultar esta casa — a configuração é feita por quem pode adicionar lançamentos. Peça ao dono da casa para liberar a adição para você.";

export const INVALID_AMOUNT_TEXT =
  "Não entendi o valor. Digite só o número, por exemplo: 3500.\n\nSe isso era um gasto, conclua a configuração ou envie /cancelar primeiro.";

export const MID_ONBOARDING_TEXT =
  "Você está no meio da configuração — use os botões acima para continuar.\n\nPara voltar a registrar gastos, conclua a configuração ou envie /cancelar.";

export const FINISHED_MSG = "Essa configuração já terminou. Envie /configurar para começar de novo.";

export function welcomeOfferText(): string {
  return "Vamos configurar sua conta? Leva 1 minuto — só 3 perguntas: sua renda, seus custos fixos e uma meta de economia.";
}

export function emptyOnboardingData(): OnboardingData {
  return { fixedCosts: {} };
}

export function startOnboardingState(): OnboardingState {
  return { step: "income", data: emptyOnboardingData() };
}

/** Conta configurada = renda + ao menos um limite no mês + ao menos uma meta. */
export function isFullyConfigured(ctx: OnboardingContext): boolean {
  return ctx.income !== null && ctx.budgets.length > 0 && ctx.goals.length > 0;
}

const STEPS: OnboardingStep[] = [
  "welcome",
  "income",
  "fixed_costs",
  "fixed_cost_value",
  "goal_kind",
  "goal_title",
  "goal_amount",
  "goal_deadline",
  "summary",
];

/**
 * Valida uma linha de telegram_onboarding lida do banco. Devolve null se
 * o passo ou os dados estiverem fora do formato esperado (linha legada
 * ou corrompida) — o orquestrador trata como "sem onboarding".
 */
export function parseOnboardingRow(step: unknown, data: unknown): OnboardingState | null {
  if (typeof step !== "string" || !STEPS.includes(step as OnboardingStep)) return null;
  if (!data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  const fixedCosts: Record<string, number> = {};
  if (d.fixedCosts && typeof d.fixedCosts === "object") {
    for (const [k, v] of Object.entries(d.fixedCosts as Record<string, unknown>)) {
      if (typeof v === "number" && Number.isFinite(v) && v > 0) fixedCosts[k] = v;
    }
  }
  const goalRaw = d.goal && typeof d.goal === "object" ? (d.goal as Record<string, unknown>) : null;
  const goal =
    goalRaw && typeof goalRaw.title === "string"
      ? {
          kind: typeof goalRaw.kind === "string" ? goalRaw.kind : "outro",
          title: goalRaw.title.slice(0, 60),
          amount: typeof goalRaw.amount === "number" && goalRaw.amount > 0 ? goalRaw.amount : undefined,
          months:
            typeof goalRaw.months === "number" ? goalRaw.months : goalRaw.months === null ? null : undefined,
        }
      : undefined;
  return {
    step: step as OnboardingStep,
    data: {
      income: typeof d.income === "number" && d.income > 0 ? d.income : undefined,
      incomeSkipped: d.incomeSkipped === true,
      fixedCosts,
      fixedCostsSkipped: d.fixedCostsSkipped === true,
      goal,
      goalSkipped: d.goalSkipped === true,
      goalNew: d.goalNew === true,
      pendingCategory: typeof d.pendingCategory === "string" ? d.pendingCategory : undefined,
    },
  };
}

export function formatDateBR(iso: string): string {
  const [y, m, d] = iso.split("-");
  return `${d}/${m}/${y}`;
}

/** Soma `months` meses a uma data ISO, sem estourar o fim do mês. */
export function deadlineDate(todayISO: string, months: number): string {
  const [y, m, day] = todayISO.split("-").map(Number);
  const target = new Date(Date.UTC(y, m - 1 + months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, lastDay));
  return target.toISOString().slice(0, 10);
}

export function alreadyConfiguredText(ctx: OnboardingContext): string {
  const goals = ctx.goals.map((g) => `${g.title} — ${formatBRL(Number(g.target_amount))}`).join("; ");
  return (
    "Sua conta já está configurada! 🎉\n\n" +
    `• Renda: ${ctx.income !== null ? formatBRL(Number(ctx.income)) : "não informada"}\n` +
    `• Custos fixos: ${ctx.budgets.length} ${ctx.budgets.length === 1 ? "categoria com limite" : "categorias com limite"} neste mês\n` +
    `• Meta(s): ${goals}\n\n` +
    "Quer refazer a configuração do zero?"
  );
}

/** Resumo final: renda, custos, total, sobra e meta (ou o que foi pulado). */
export function summaryText(state: OnboardingState, todayISO: string): string {
  const d = state.data;
  const lines = ["📋 Resumo da configuração", ""];
  lines.push(d.income !== undefined ? `💰 Renda mensal: ${formatBRL(d.income)}` : "💰 Renda mensal: não informada");
  const entries = Object.entries(d.fixedCosts);
  if (entries.length > 0) {
    lines.push("🏠 Custos fixos:");
    for (const [cat, v] of entries) lines.push(`• ${cat}: ${formatBRL(v)}`);
    const total = entries.reduce((s, [, v]) => s + v, 0);
    lines.push(`Total dos custos: ${formatBRL(total)}`);
    if (d.income !== undefined) {
      const sobra = Math.round((d.income - total) * 100) / 100;
      lines.push(
        `💸 Sobra por mês: ${formatBRL(sobra)}${sobra < 0 ? " — atenção: os custos passam a renda." : ""}`
      );
    }
  } else {
    lines.push("🏠 Custos fixos: nenhum informado");
  }
  if (d.goal?.amount !== undefined) {
    const deadline = d.goal.months ? deadlineDate(todayISO, d.goal.months) : null;
    lines.push(
      `🎯 Meta: ${d.goal.title} — ${formatBRL(d.goal.amount)}${deadline ? ` até ${formatDateBR(deadline)}` : " (sem prazo)"}`
    );
  } else {
    lines.push("🎯 Meta: nenhuma por enquanto");
  }
  return lines.join("\n");
}

/** Monta o payload do salvamento (só chamado no "Salvar tudo" do resumo). */
export function buildSavePayload(state: OnboardingState, todayISO: string): SavePayload {
  const d = state.data;
  const payload: SavePayload = {
    fixed_costs: Object.entries(d.fixedCosts).map(([category, monthly_limit]) => ({ category, monthly_limit })),
  };
  if (d.income !== undefined) payload.income = d.income;
  if (d.goal?.amount !== undefined) {
    payload.goal = { title: d.goal.title, target_amount: d.goal.amount };
    if (d.goal.months) payload.goal.deadline = deadlineDate(todayISO, d.goal.months);
  }
  return payload;
}

// --- Respostas de texto -----------------------------------------------------
export type TextEffect = { kind: "send_step" } | { kind: "send_text"; text: string };

/**
 * Aplica uma mensagem de texto ao estado atual. Passos que esperam valor
 * (renda, valor do custo, valor da meta) tentam ler o número; texto em
 * passo de botões não é resposta — explica como sair do meio do fluxo.
 * Nunca interpreta a mensagem como gasto.
 */
export function applyOnboardingText(state: OnboardingState, text: string): { state: OnboardingState; effect: TextEffect } {
  const data = state.data;
  switch (state.step) {
    case "income": {
      const amount = parseAmount(text);
      if (amount === null) return { state, effect: { kind: "send_text", text: INVALID_AMOUNT_TEXT } };
      return { state: { step: "fixed_costs", data: { ...data, income: amount } }, effect: { kind: "send_step" } };
    }
    case "fixed_cost_value": {
      const cat = data.pendingCategory;
      if (!cat) return { state: { ...state, step: "fixed_costs" }, effect: { kind: "send_step" } };
      const amount = parseAmount(text);
      if (amount === null) return { state, effect: { kind: "send_text", text: INVALID_AMOUNT_TEXT } };
      const { pendingCategory: _drop, ...rest } = data;
      return {
        state: { step: "fixed_costs", data: { ...rest, fixedCosts: { ...data.fixedCosts, [cat]: amount } } },
        effect: { kind: "send_step" },
      };
    }
    case "goal_title": {
      const title = text.trim().slice(0, 60);
      if (!title) {
        return { state, effect: { kind: "send_text", text: "Digite um nome curto para a meta (ex.: Viagem para a praia)." } };
      }
      return {
        state: { step: "goal_amount", data: { ...data, goal: { ...(data.goal ?? { kind: "outro", title }), title } } },
        effect: { kind: "send_step" },
      };
    }
    case "goal_amount": {
      if (!data.goal) return { state: { ...state, step: "goal_kind" }, effect: { kind: "send_step" } };
      const amount = parseAmount(text);
      if (amount === null) return { state, effect: { kind: "send_text", text: INVALID_AMOUNT_TEXT } };
      return {
        state: { step: "goal_deadline", data: { ...data, goal: { ...data.goal, amount } } },
        effect: { kind: "send_step" },
      };
    }
    default:
      return { state, effect: { kind: "send_text", text: MID_ONBOARDING_TEXT } };
  }
}

// --- Botões inline (callback_data "ob:...") ---------------------------------
export type CallbackEffect =
  | { kind: "send_step" }
  | { kind: "send_text"; text: string; keyboard?: InlineButton[][] }
  | { kind: "save" }
  | { kind: "delete_and_send"; text: string };

function reRender(state: OnboardingState): { state: OnboardingState; effect: CallbackEffect } {
  return { state, effect: { kind: "send_step" } };
}

/**
 * Aplica um botão inline ao estado. `ctx` só é usado pelo Começar
 * (verificar se já está tudo configurado); passe null quando não houver
 * contexto carregado. Botão fora do passo esperado (mensagem antiga)
 * apenas redesenha o passo atual — nunca quebra o fluxo.
 */
export function applyOnboardingCallback(
  state: OnboardingState | null,
  callbackData: string,
  opts: { canWrite: boolean; ctx: OnboardingContext | null }
): { state: OnboardingState | null; effect: CallbackEffect } {
  const data = callbackData;

  // Quem só consulta não configura: qualquer botão (exceto sair) recusa
  // e apaga o estado, para não deixar o fluxo preso.
  if (!opts.canWrite && data !== "ob:cancel" && data !== "ob:later") {
    return { state: null, effect: { kind: "delete_and_send", text: VIEWER_MSG } };
  }

  if (data === "ob:later") {
    return { state: null, effect: { kind: "delete_and_send", text: "Sem pressa! Quando quiser configurar, envie /configurar." } };
  }
  if (data === "ob:cancel") {
    return { state: null, effect: { kind: "delete_and_send", text: "Configuração cancelada, nada foi salvo. Envie /configurar quando quiser recomeçar." } };
  }
  if (data === "ob:redo") {
    return { state: startOnboardingState(), effect: { kind: "send_step" } };
  }
  if (data === "ob:start") {
    // Botão antigo com fluxo no meio: retoma de onde parou.
    if (state && state.step !== "welcome") return reRender(state);
    if (opts.ctx && isFullyConfigured(opts.ctx)) {
      return {
        state,
        effect: {
          kind: "send_text",
          text: alreadyConfiguredText(opts.ctx),
          keyboard: [
            [
              { text: "🔄 Refazer tudo", callback_data: "ob:redo" },
              { text: "Sair", callback_data: "ob:cancel" },
            ],
          ],
        },
      };
    }
    return { state: startOnboardingState(), effect: { kind: "send_step" } };
  }

  // A partir daqui, precisa de estado ativo; sem ele, o fluxo já acabou.
  if (!state) {
    return { state: null, effect: { kind: "send_text", text: FINISHED_MSG } };
  }
  const d = state.data;

  if (data === "ob:skip_income") {
    if (state.step !== "income") return reRender(state);
    return { state: { step: "fixed_costs", data: { ...d, incomeSkipped: true } }, effect: { kind: "send_step" } };
  }
  if (data.startsWith("ob:cat:")) {
    const cat = data.slice("ob:cat:".length);
    if (state.step !== "fixed_costs" || !FIXED_COST_CATEGORIES.includes(cat as (typeof FIXED_COST_CATEGORIES)[number])) {
      return reRender(state);
    }
    return { state: { step: "fixed_cost_value", data: { ...d, pendingCategory: cat } }, effect: { kind: "send_step" } };
  }
  if (data === "ob:costs_back") {
    if (state.step !== "fixed_cost_value") return reRender(state);
    const { pendingCategory: _drop, ...rest } = d;
    return { state: { step: "fixed_costs", data: rest }, effect: { kind: "send_step" } };
  }
  if (data === "ob:costs_done") {
    if (state.step !== "fixed_costs") return reRender(state);
    return { state: { step: "goal_kind", data: d }, effect: { kind: "send_step" } };
  }
  if (data === "ob:no_costs") {
    if (state.step !== "fixed_costs") return reRender(state);
    return { state: { step: "goal_kind", data: { ...d, fixedCosts: {}, fixedCostsSkipped: true } }, effect: { kind: "send_step" } };
  }
  if (data === "ob:goal_new") {
    if (state.step !== "goal_kind") return reRender(state);
    return { state: { ...state, data: { ...d, goalNew: true } }, effect: { kind: "send_step" } };
  }
  if (data === "ob:goal_skip") {
    if (state.step !== "goal_kind" && state.step !== "goal_title" && state.step !== "goal_amount") return reRender(state);
    const { goal: _drop, ...rest } = d;
    return { state: { step: "summary", data: { ...rest, goalSkipped: true } }, effect: { kind: "send_step" } };
  }
  if (data.startsWith("ob:goal:")) {
    const kind = data.slice("ob:goal:".length);
    if (state.step !== "goal_kind" || !(kind in GOAL_TITLES)) return reRender(state);
    return {
      state: {
        step: kind === "outro" ? "goal_title" : "goal_amount",
        data: { ...d, goal: { kind, title: GOAL_TITLES[kind] } },
      },
      effect: { kind: "send_step" },
    };
  }
  if (data.startsWith("ob:deadline:")) {
    const raw = data.slice("ob:deadline:".length);
    if (state.step !== "goal_deadline" || !d.goal || !["3", "6", "12", "none"].includes(raw)) return reRender(state);
    return {
      state: { step: "summary", data: { ...d, goal: { ...d.goal, months: raw === "none" ? null : Number(raw) } } },
      effect: { kind: "send_step" },
    };
  }
  if (data === "ob:save") {
    if (state.step !== "summary") return reRender(state);
    return { state, effect: { kind: "save" } };
  }
  return reRender(state);
}

// --- Renderização dos passos -------------------------------------------------
function fixedCostsKeyboard(data: OnboardingData, available: string[]): InlineButton[][] {
  const rows: InlineButton[][] = [];
  for (let i = 0; i < available.length; i += 2) {
    rows.push(
      available.slice(i, i + 2).map((cat) => ({
        text: `${data.fixedCosts[cat] !== undefined ? "✓ " : ""}${cat}`,
        callback_data: `ob:cat:${cat}`,
      }))
    );
  }
  rows.push([{ text: "✅ Pronto", callback_data: "ob:costs_done" }]);
  if (Object.keys(data.fixedCosts).length === 0) {
    rows.push([{ text: "Não tenho custos fixos", callback_data: "ob:no_costs" }]);
  }
  return rows;
}

/**
 * Devolve o texto e o teclado do passo atual. Se o passo de custos fixos
 * não tiver nenhuma categoria disponível (a casa já tem limite em todas),
 * avança sozinho para o passo de meta e devolve o estado avançado — o
 * orquestrador persiste o estado devolvido.
 */
export function renderOnboardingStep(
  state: OnboardingState,
  ctx: OnboardingContext,
  todayISO: string
): { state: OnboardingState; text: string; keyboard?: InlineButton[][] } {
  const d = state.data;
  switch (state.step) {
    case "welcome":
      return {
        state,
        text: welcomeOfferText(),
        keyboard: [
          [
            { text: "🚀 Começar", callback_data: "ob:start" },
            { text: "Depois", callback_data: "ob:later" },
          ],
        ],
      };
    case "income":
      return {
        state,
        text: "1 de 3 — Renda 💰\n\nQuanto você recebe por mês?\nDigite só o número (ex.: 3500).",
        keyboard: [[{ text: "Pular", callback_data: "ob:skip_income" }]],
      };
    case "fixed_costs": {
      const skipped = ctx.budgets.filter((b) => FIXED_COST_CATEGORIES.includes(b.category as (typeof FIXED_COST_CATEGORIES)[number]));
      const available = FIXED_COST_CATEGORIES.filter((c) => !skipped.some((b) => b.category === c));
      if (available.length === 0) {
        const advanced: OnboardingState = { step: "goal_kind", data: { ...d, fixedCostsSkipped: true } };
        return renderOnboardingStep(advanced, ctx, todayISO);
      }
      let text = "2 de 3 — Custos fixos 🏠\n\nQuais custos fixos você tem todo mês? Toque em cada um e me diga o valor.";
      if (skipped.length > 0) {
        const list = skipped.map((b) => `${b.category} ${formatBRL(Number(b.monthly_limit))}`).join(", ");
        text += `\n\nJá achei na sua casa: ${list}. Esses já têm limite — não aparecem abaixo.`;
      }
      return { state, text, keyboard: fixedCostsKeyboard(d, available) };
    }
    case "fixed_cost_value": {
      const cat = d.pendingCategory;
      if (!cat) return renderOnboardingStep({ ...state, step: "fixed_costs" }, ctx, todayISO);
      return {
        state,
        text: `Quanto é ${cat} por mês?\nDigite só o número (ex.: 1200).`,
        keyboard: [[{ text: "← Voltar", callback_data: "ob:costs_back" }]],
      };
    }
    case "goal_kind": {
      if (ctx.goals.length > 0 && !d.goalNew) {
        const list = ctx.goals.map((g) => `• ${g.title} — ${formatBRL(Number(g.target_amount))}`).join("\n");
        return {
          state,
          text: `Sua casa já tem meta(s):\n${list}\n\nQuer criar outra?`,
          keyboard: [
            [{ text: "➕ Criar outra meta", callback_data: "ob:goal_new" }],
            [{ text: "Pular meta", callback_data: "ob:goal_skip" }],
          ],
        };
      }
      return {
        state,
        text: "3 de 3 — Meta 🎯\n\nVocê tem uma meta de economia? Toque em uma opção:",
        keyboard: [
          ...GOAL_KINDS.map((g) => [{ text: `${g.emoji} ${g.title}`, callback_data: `ob:goal:${g.key}` }]),
          [{ text: "Sem meta por enquanto", callback_data: "ob:goal_skip" }],
        ],
      };
    }
    case "goal_title":
      return {
        state,
        text: "Qual é o nome da meta?\nDigite um nome curto (ex.: Viagem para a praia).",
        keyboard: [[{ text: "Pular meta", callback_data: "ob:goal_skip" }]],
      };
    case "goal_amount":
      return {
        state,
        text: `Quanto você quer guardar para ${d.goal?.title ?? "a meta"}?\nDigite só o número (ex.: 5000).`,
        keyboard: [[{ text: "Pular meta", callback_data: "ob:goal_skip" }]],
      };
    case "goal_deadline":
      return {
        state,
        text: `Para quando você quer alcançar “${d.goal?.title ?? "a meta"}”?`,
        keyboard: [
          [
            { text: "3 meses", callback_data: "ob:deadline:3" },
            { text: "6 meses", callback_data: "ob:deadline:6" },
          ],
          [
            { text: "12 meses", callback_data: "ob:deadline:12" },
            { text: "Sem prazo", callback_data: "ob:deadline:none" },
          ],
        ],
      };
    case "summary":
      return {
        state,
        text: summaryText(state, todayISO),
        keyboard: [
          [{ text: "✅ Salvar tudo", callback_data: "ob:save" }],
          [{ text: "🔄 Refazer", callback_data: "ob:redo" }],
          [{ text: "❌ Cancelar", callback_data: "ob:cancel" }],
        ],
      };
  }
}
