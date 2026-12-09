// Exportação completa dos dados da conta (v1.25.0, inspiração Visor:
// "impossibilidade de excluir conta" — portabilidade em 1 toque).
// Puro e testável — não depende de Telegram, Gemini ou rede. O mesmo
// JSON no app (download) e no bot (arquivo no chat).
//
// Sem segredos: o JSON só tem os dados que o usuário vê no app.
// NUNCA entram tokens, hashes, senhas ou chaves — o back-end já
// seleciona só as colunas seguras, e o buildAccountExport passa o
// resultado por stripSecrets (defesa em profundidade) antes de
// devolver: se uma linha vier com um campo proibido, ele é removido.

export interface AccountExportInput {
  profile: { email: string; monthly_income: number | null } | null;
  household: { id: string; name: string; role: string; can_add: boolean } | null;
  transactions: Record<string, unknown>[];
  budgets: Record<string, unknown>[];
  goals: Record<string, unknown>[];
  fixedBills: Record<string, unknown>[];
  installmentPlans: Record<string, unknown>[];
  members: Record<string, unknown>[];
  invites: Record<string, unknown>[];
  aiUsage: AiUsageSummary;
  auditLogs: Record<string, unknown>[];
}

/** Uma linha de ai_usage como vem do banco (migração 0003): uma linha
 * por chamada, sem coluna de mês nem de contagem — o mês é o prefixo
 * YYYY-MM de created_at. */
export interface AiUsageRowLike {
  created_at: string;
  source: string;
  model: string;
  tokens_in: number | string;
  tokens_out: number | string;
  cost_usd: number | string;
}

export interface AiUsageMonthSummary {
  month: string;
  calls: number;
  tokens_in: number;
  tokens_out: number;
  cost_usd: number;
}

export interface AiUsageSummary {
  totalCalls: number;
  totalTokensIn: number;
  totalTokensOut: number;
  totalCostUsd: number;
  byMonth: AiUsageMonthSummary[];
}

/** Agrupa as linhas de ai_usage por mês (v1.25.1: a tabela não tem
 * coluna `month` nem `calls` — o agrupamento é feito aqui, em JS).
 * Linhas sem created_at válido caem no mês "sem-data" em vez de
 * quebrar a exportação. */
export function summarizeAiUsage(rows: AiUsageRowLike[]): AiUsageSummary {
  const byMonth = new Map<string, AiUsageMonthSummary>();
  let totalTokensIn = 0;
  let totalTokensOut = 0;
  let totalCostUsd = 0;
  for (const r of rows) {
    const month = typeof r.created_at === "string" && /^\d{4}-\d{2}/.test(r.created_at)
      ? r.created_at.slice(0, 7)
      : "sem-data";
    const tokensIn = Number(r.tokens_in ?? 0) || 0;
    const tokensOut = Number(r.tokens_out ?? 0) || 0;
    const costUsd = Number(r.cost_usd ?? 0) || 0;
    totalTokensIn += tokensIn;
    totalTokensOut += tokensOut;
    totalCostUsd += costUsd;
    const cur = byMonth.get(month) ?? { month, calls: 0, tokens_in: 0, tokens_out: 0, cost_usd: 0 };
    cur.calls += 1;
    cur.tokens_in += tokensIn;
    cur.tokens_out += tokensOut;
    cur.cost_usd += costUsd;
    byMonth.set(month, cur);
  }
  return {
    totalCalls: rows.length,
    totalTokensIn,
    totalTokensOut,
    totalCostUsd,
    byMonth: [...byMonth.values()].sort((a, b) => (a.month < b.month ? -1 : a.month > b.month ? 1 : 0)),
  };
}

/** Nome do arquivo exportado (app e bot usam o mesmo). */
export function accountExportFileName(): string {
  return "financas-dados.json";
}

/** Legenda do arquivo enviado no chat. */
export function accountExportCaption(): string {
  return "Aqui estão todos os seus dados.";
}

/** Chaves que nunca podem aparecer no JSON exportado — nem que o
 * banco devolva uma coluna com esse nome por engano. */
const SECRET_KEY_RE = /token|hash|secret|password|senha|refresh|api[_-]?key|service[_-]?role|access[_-]?token|private/i;

/** Remove recursivamente qualquer campo com nome proibido. */
export function stripSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripSecrets);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_RE.test(k)) continue;
      out[k] = stripSecrets(v);
    }
    return out;
  }
  return value;
}

/**
 * Monta o JSON de portabilidade. As seções são sempre as mesmas (mesmo
 * vazias), para o usuário saber o que foi exportado — e o que não tinha
 * nada. `exportedAt` é ISO (o app/bot não precisam formatar).
 */
export function buildAccountExport(input: AccountExportInput, exportedAt = new Date().toISOString()): Record<string, unknown> {
  const doc = {
    version: "1.25.1",
    exportedAt,
    profile: input.profile ?? null,
    household: input.household ?? null,
    transactions: input.transactions,
    budgets: input.budgets,
    goals: input.goals,
    fixedBills: input.fixedBills,
    installmentPlans: input.installmentPlans,
    members: input.members,
    invites: input.invites,
    aiUsage: input.aiUsage,
    auditLogs: input.auditLogs,
  };
  return stripSecrets(doc) as Record<string, unknown>;
}

// --- Decisão da exclusão (v1.25.0) ------------------------------------------
// Pura, para o back-end e os testes usarem a mesma regra:
// - casa com UM membro: apaga tudo (lançamentos, orçamentos, metas,
//   contas fixas, parcelas, convites, membros e a casa);
// - casa COMPARTILHADA: remove só a participação do usuário; os dados
//   da casa ficam com os outros membros. Se o usuário é o dono, a
//   posse passa para o membro mais antigo (sem ele, apagar o login
//   apagaria a casa por cascata no banco — households.owner_id é
//   ON DELETE CASCADE — e os outros membros perderiam tudo).
// - membro comum não consegue remover a própria participação pelo RLS
//   (só o dono remove membros): nesse caso a participação só some
//   quando o login for apagado (cascata de household_members.user_id).

export interface HouseholdMemberLike {
  user_id: string;
  role: string;
  created_at: string;
}

export interface AccountDeletionDecision {
  /** "wipe_household": apaga a casa inteira. "leave_shared": sai da casa. */
  mode: "wipe_household" | "leave_shared";
  isOwner: boolean;
  /** Novo dono (membro mais antigo) quando o dono sai de casa compartilhada. */
  newOwnerId: string | null;
  /** A remoção da participação funciona pelo RLS (só o dono remove membros). */
  canRemoveMembership: boolean;
}

export function decideAccountDeletion(
  members: HouseholdMemberLike[],
  userId: string
): AccountDeletionDecision {
  const me = members.find((m) => m.user_id === userId);
  const isOwner = me?.role === "owner";
  if (members.length <= 1) {
    return { mode: "wipe_household", isOwner, newOwnerId: null, canRemoveMembership: true };
  }
  const others = members
    .filter((m) => m.user_id !== userId)
    .sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0));
  return {
    mode: "leave_shared",
    isOwner,
    newOwnerId: isOwner ? (others[0]?.user_id ?? null) : null,
    canRemoveMembership: isOwner,
  };
}
