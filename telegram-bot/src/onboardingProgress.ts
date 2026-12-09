// Onboarding progressivo (v1.20.0, inspiração Visor): checklist de 5
// passos independentes — o usuário completa no ritmo dele, um de cada
// vez, em vez de um formulário longo numa só sessão. Determinístico,
// sem IA. Puro e testável — não depende de Telegram, Gemini ou rede.

export type ProgressStepKey = "income" | "telegram" | "fixedBill" | "budget" | "goal";

/** Um passo do checklist. `tab` é a aba do app que o completa. */
export interface ProgressStep {
  key: ProgressStepKey;
  label: string;
  done: boolean;
  /** Texto do próximo passo ("cadastrar sua renda mensal na aba Conta"). */
  hint: string;
  tab: "conta" | "contas-fixas" | "orcamentos" | "metas";
}

export interface OnboardingProgressInput {
  hasIncome: boolean;
  hasTelegramLink: boolean;
  /** Nº de contas fixas ativas da casa. */
  fixedBills: number;
  /** Nº de orçamentos da casa no mês atual. */
  budgets: number;
  /** Nº de metas da casa. */
  goals: number;
}

export interface OnboardingProgress {
  done: number;
  total: number;
  steps: ProgressStep[];
  /** Primeiro passo pendente, ou null quando está tudo feito. */
  nextStep: ProgressStep | null;
}

const STEP_DEFS: Omit<ProgressStep, "done">[] = [
  {
    key: "income",
    label: "Renda mensal",
    hint: "cadastrar sua renda mensal na aba Conta",
    tab: "conta",
  },
  {
    key: "telegram",
    label: "Telegram vinculado",
    hint: "vincular o Telegram na aba Conta",
    tab: "conta",
  },
  {
    key: "fixedBill",
    label: "Conta fixa",
    hint: "criar uma conta fixa no app, na aba Contas fixas",
    tab: "contas-fixas",
  },
  {
    key: "budget",
    label: "Orçamento",
    hint: "criar um orçamento no app, na aba Orçamentos",
    tab: "orcamentos",
  },
  {
    key: "goal",
    label: "Meta",
    hint: "criar uma meta no app, na aba Metas de economia",
    tab: "metas",
  },
];

export function computeProgress(input: OnboardingProgressInput): OnboardingProgress {
  const dones = [
    input.hasIncome,
    input.hasTelegramLink,
    input.fixedBills > 0,
    input.budgets > 0,
    input.goals > 0,
  ];
  const steps: ProgressStep[] = STEP_DEFS.map((d, i) => ({ ...d, done: dones[i] ?? false }));
  const done = steps.filter((s) => s.done).length;
  return { done, total: steps.length, steps, nextStep: steps.find((s) => !s.done) ?? null };
}

/** Texto do /progresso: checklist inline + "X de 5" + próximo passo. */
export function formatProgress(progress: OnboardingProgress): string {
  const line = progress.steps.map((s) => `${s.done ? "✅" : "○"} ${s.label}`).join(" · ");
  const tail = progress.nextStep ? `Próximo passo: ${progress.nextStep.hint}.` : "Tudo configurado ✅";
  return `${line} — ${progress.done} de ${progress.total}. ${tail}`;
}
