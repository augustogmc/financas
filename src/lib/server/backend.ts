/**
 * Núcleo compartilhado do back-end do Gerenciamento Financeiro (v1.3).
 *
 * FONTE DA VERDADE da lógica de servidor: este arquivo. Ele é usado:
 *   - pelas rotas de API do Next.js (src/app/api/*) — back-end serverless
 *     na Vercel (padrão desde a v1.3);
 *   - pelo servidor Express local (backend/src/index.ts) — modo local,
 *     um adaptador fino sobre estas mesmas funções.
 * Não duplique estas regras em outro lugar: mude aqui e os dois modos
 * mudam juntos.
 *
 * Fluxo:
 *   Cliente (bot do Telegram / MCP opcional) -> este núcleo, com o JWT
 *   do usuário -> Supabase PostgREST (mesmo JWT) -> Postgres com RLS.
 *   O frontend NÃO usa este núcleo: ele fala direto com o Supabase
 *   (anon + JWT).
 *
 * SEGURANÇA (igual ao backend Express original, sem exceção):
 * - O JWT é validado com supabase.auth.getUser(token) e, para cada
 *   consulta, um cliente Supabase é criado com esse MESMO token. O
 *   Postgres aplica o RLS com auth.uid() = id do usuário. Cada operação
 *   filtra explicitamente por user_id ALÉM do RLS.
 * - NUNCA usamos service_role, senha do Postgres ou conexão direta ao
 *   banco. Se SUPABASE_SERVICE_ROLE_KEY estiver definida, TODA chamada
 *   falha (fail-closed). Este módulo nunca chama process.exit: em
 *   serverless não há processo para encerrar; o erro é devolvido como
 *   resposta HTTP 500.
 * - Variáveis de ambiente são lidas de forma preguiçosa (dentro das
 *   funções), para que importar este módulo nunca quebre um build ou
 *   uma rota que não precisa dele (ex.: /api/health).
 *
 * AUDITORIA:
 * - Cada chamada autenticada grava UMA linha em public.audit_logs,
 *   inclusive quando a operação falha (status='error'). A linha é
 *   gravada com o mesmo JWT do usuário, então o RLS da tabela de
 *   auditoria vale (só o próprio usuário pode inserir/ver as suas).
 * - Chamadas sem JWT válido (401) não gravam linha: não há usuário a
 *   quem atribuir a ação.
 * - `arguments` nunca contém segredos: sanitizeArgs() remove campos
 *   com nome de token/senha/chave antes de gravar.
 * - audit_logs é append-only: a migração 0002 não cria políticas de
 *   update/delete, então nem o dono consegue alterar/apagar o log.
 *
 * MEDIÇÃO DE CUSTO DE IA (v1.2, mantida na v1.3):
 * - POST /api/ai-usage grava UMA linha em public.ai_usage por chamada ao
 *   Gemini feita em nome do usuário, com modelo, tokens e custo ESTIMADO
 *   em USD. Antes de gravar, recusa com 429 se o custo total do mês
 *   corrente já atingiu AI_MONTHLY_CAP_USD (env, padrão 1.00).
 * - GET /api/ai-usage?month=YYYY-MM devolve os totais do mês do usuário.
 *   Leituras não geram linha de auditoria.
 * - countAiUsageToday() é o freio diário do webhook serverless: conta
 *   as linhas de ai_usage criadas hoje (America/Sao_Paulo). O bot de
 *   polling local conta tentativas em arquivo; o webhook conta chamadas
 *   registradas — o teto mensal do back-end é o que vale nos dois modos.
 */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";

export const BACKEND_VERSION = "1.3.0";

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function httpError(status: number, message: string): HttpError {
  return new HttpError(status, message);
}

// --- Ambiente (leitura preguiçosa; nada é exigido na importação) ---------
function supabaseUrl(): string {
  const url = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (!url) throw httpError(500, "SUPABASE_URL não configurada no servidor.");
  return url;
}

function supabaseAnonKey(): string {
  const key = process.env.SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!key) throw httpError(500, "SUPABASE_ANON_KEY não configurada no servidor.");
  return key;
}

function aiMonthlyCapUsd(): number {
  return Number(process.env.AI_MONTHLY_CAP_USD ?? "1.00");
}

/** Fail-closed: qualquer chamada falha se service_role estiver definida. */
export function requireNoServiceRole(): void {
  if (process.env.SUPABASE_SERVICE_ROLE_KEY) {
    throw httpError(
      500,
      "ERRO DE SEGURANÇA: SUPABASE_SERVICE_ROLE_KEY está definida. Este back-end nunca deve usar service_role (ela contorna o RLS)."
    );
  }
}

function anonClient(): SupabaseClient {
  return createClient(supabaseUrl(), supabaseAnonKey(), {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

export function health(): Record<string, unknown> {
  return { ok: true, service: "financas-backend", version: BACKEND_VERSION, audit: "audit_logs", aiUsage: "ai_usage" };
}

const MONTH_RE = /^\d{4}-\d{2}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function currentMonth(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function monthRange(month: string): { start: string; end: string } {
  const [y, m] = month.split("-").map(Number);
  const start = `${month}-01`;
  const lastDay = new Date(y, m, 0).getDate();
  return { start, end: `${month}-${String(lastDay).padStart(2, "0")}` };
}

export interface Authed {
  userId: string;
  db: SupabaseClient;
}

export async function authenticate(authHeader: string | null): Promise<Authed> {
  requireNoServiceRole();
  const header = authHeader ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token) throw httpError(401, "Falta o header Authorization: Bearer <JWT do Supabase>.");
  const client = anonClient();
  const { data, error } = await client.auth.getUser(token);
  if (error || !data.user) throw httpError(401, "JWT inválido ou expirado.");
  const db = createClient(supabaseUrl(), supabaseAnonKey(), {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
  return { userId: data.user.id, db };
}

// --- Auditoria ------------------------------------------------------------
const SENSITIVE_KEY = /token|password|senha|secret|authorization|api[_-]?key|service[_-]?role|access[_-]?token/i;

function sanitizeArgs(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeArgs);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEY.test(k) ? "[redacted]" : sanitizeArgs(v);
    }
    return out;
  }
  return value;
}

export interface AuditInput {
  tool: string;
  entityType: string;
  entityId: string | null;
  args: unknown;
  status: "success" | "error";
  error?: string | null;
}

async function writeAudit(db: SupabaseClient, userId: string, a: AuditInput): Promise<void> {
  const { error } = await db.from("audit_logs").insert({
    user_id: userId,
    tool: a.tool,
    entity_type: a.entityType,
    entity_id: a.entityId,
    arguments: sanitizeArgs(a.args) as Record<string, unknown>,
    status: a.status,
    error: a.error ?? null,
  });
  if (error) {
    console.error("Falha ao gravar audit_logs:", error.message, "| tool:", a.tool, "| user:", userId);
  }
}

// --- Validação (zod, mesmos limites do MCP) -------------------------------
export const monthDataSchema = z.object({ month: z.string().regex(MONTH_RE).optional() });
export const addTransactionSchema = z.object({
  type: z.enum(["receita", "despesa"]),
  description: z.string().min(1),
  amount: z.number().positive(),
  category: z.string().min(1),
  date: z.string().regex(DATE_RE),
});
export const setBudgetSchema = z.object({
  category: z.string().min(1),
  monthly_limit: z.number().positive(),
  month: z.string().regex(MONTH_RE).optional(),
});
export const addGoalSchema = z.object({
  title: z.string().min(1),
  target_amount: z.number().positive(),
  deadline: z.string().regex(DATE_RE).optional(),
});
export const updateGoalSchema = z.object({ amount: z.number() });
export const uuidParamSchema = z.object({ id: z.string().regex(UUID_RE) });
export const aiUsageSchema = z.object({
  source: z.string().min(1),
  model: z.string().min(1),
  tokens_in: z.number().int().min(0),
  tokens_out: z.number().int().min(0),
  cost_usd: z.number().min(0),
});
export const aiUsageQuerySchema = z.object({ month: z.string().regex(MONTH_RE).optional() });

export type Handler = (
  auth: Authed,
  body: Record<string, unknown>,
  params: Record<string, string>
) => Promise<{ entityType: string; entityId: string | null; result: unknown }>;

export interface AuditedResult {
  status: number;
  json: unknown;
}

/**
 * Executa um handler com auditoria: autentica, executa, grava UMA linha
 * em audit_logs (success ou error) e devolve { status, json } para a
 * camada HTTP (Next.js ou Express) responder. Chamadas sem JWT válido
 * devolvem 401 sem gravar auditoria.
 */
export async function runAudited(
  tool: string,
  authHeader: string | null,
  body: Record<string, unknown>,
  params: Record<string, string>,
  handler: Handler
): Promise<AuditedResult> {
  let auth: Authed;
  try {
    auth = await authenticate(authHeader);
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 401;
    console.error(`[${tool}] não autenticado (${status}):`, err instanceof Error ? err.message : err);
    return { status, json: { error: err instanceof Error ? err.message : "Não autenticado." } };
  }
  const args = { ...body, ...params };
  try {
    const { entityType, entityId, result } = await handler(auth, body, params);
    await writeAudit(auth.db, auth.userId, { tool, entityType, entityId, args, status: "success" });
    return { status: 200, json: result };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Erro interno.";
    const status = err instanceof HttpError ? err.status : 400;
    await writeAudit(auth.db, auth.userId, {
      tool,
      entityType: toolEntity(tool),
      entityId: entityIdFromArgs(args),
      args,
      status: "error",
      error: message,
    });
    return { status, json: { error: message } };
  }
}

function toolEntity(tool: string): string {
  if (tool.includes("transaction")) return "transaction";
  if (tool.includes("budget")) return "budget";
  if (tool.includes("goal")) return "goal";
  if (tool.includes("ai_usage")) return "ai_usage";
  return "month_data";
}

function entityIdFromArgs(args: Record<string, unknown>): string | null {
  return typeof args.id === "string" && UUID_RE.test(args.id) ? args.id : null;
}

// --- Operações ------------------------------------------------------------
export const getMonthData: Handler = async (auth, body) => {
  const { month } = monthDataSchema.parse(body ?? {});
  const m = month ?? currentMonth();
  const { start, end } = monthRange(m);
  const { userId, db } = auth;
  const [tx, bd, gl, all] = await Promise.all([
    db.from("transactions").select("*").eq("user_id", userId).gte("date", start).lte("date", end).order("date", { ascending: false }),
    db.from("budgets").select("*").eq("user_id", userId).eq("month", m),
    db.from("goals").select("*").eq("user_id", userId).order("created_at"),
    db.from("transactions").select("type,amount,date").eq("user_id", userId).lte("date", end),
  ]);
  const err = tx.error ?? bd.error ?? gl.error ?? all.error;
  if (err) throw new Error(err.message);
  const rows = (tx.data ?? []) as { type: string; amount: number; category: string }[];
  const receitas = rows.filter((t) => t.type === "receita").reduce((s, t) => s + Number(t.amount), 0);
  const despesas = rows.filter((t) => t.type === "despesa").reduce((s, t) => s + Number(t.amount), 0);
  const byCategory = new Map<string, number>();
  for (const t of rows) if (t.type === "despesa") byCategory.set(t.category, (byCategory.get(t.category) ?? 0) + Number(t.amount));
  const budgets = ((bd.data ?? []) as { category: string; monthly_limit: number }[]).map((b) => ({
    ...b,
    spent: byCategory.get(b.category) ?? 0,
    over: (byCategory.get(b.category) ?? 0) > Number(b.monthly_limit),
  }));
  const saldoAcumulado = ((all.data ?? []) as { type: string; amount: number }[]).reduce(
    (s, t) => s + (t.type === "receita" ? Number(t.amount) : -Number(t.amount)),
    0
  );
  return {
    entityType: "month_data",
    entityId: null,
    result: {
      month: m,
      transactions: tx.data ?? [],
      totalReceitas: receitas,
      totalDespesas: despesas,
      saldoMes: receitas - despesas,
      saldoAcumulado,
      byCategory: [...byCategory.entries()].map(([category, total]) => ({ category, total })),
      budgets,
      goals: gl.data ?? [],
    },
  };
};

export const addTransaction: Handler = async (auth, body) => {
  const input = addTransactionSchema.parse(body ?? {});
  const { data, error } = await auth.db
    .from("transactions")
    .insert({ user_id: auth.userId, ...input })
    .select()
    .single();
  if (error) throw new Error(error.message);
  return { entityType: "transaction", entityId: (data as { id: string }).id, result: data };
};

export const deleteTransaction: Handler = async (auth, _body, params) => {
  const { id } = uuidParamSchema.parse(params);
  const { error, count } = await auth.db
    .from("transactions")
    .delete({ count: "exact" })
    .eq("id", id)
    .eq("user_id", auth.userId);
  if (error) throw new Error(error.message);
  if (!count) throw httpError(404, "Lançamento não encontrado ou não pertence a este usuário.");
  return { entityType: "transaction", entityId: id, result: { deleted: id } };
};

export const setBudget: Handler = async (auth, body) => {
  const input = setBudgetSchema.parse(body ?? {});
  const m = input.month ?? currentMonth();
  const { data, error } = await auth.db
    .from("budgets")
    .upsert(
      { user_id: auth.userId, category: input.category, monthly_limit: input.monthly_limit, month: m },
      { onConflict: "user_id,category,month" }
    )
    .select()
    .single();
  if (error) throw new Error(error.message);
  return { entityType: "budget", entityId: (data as { id: string }).id, result: data };
};

export const deleteBudget: Handler = async (auth, _body, params) => {
  const { id } = uuidParamSchema.parse(params);
  const { error, count } = await auth.db
    .from("budgets")
    .delete({ count: "exact" })
    .eq("id", id)
    .eq("user_id", auth.userId);
  if (error) throw new Error(error.message);
  if (!count) throw httpError(404, "Orçamento não encontrado ou não pertence a este usuário.");
  return { entityType: "budget", entityId: id, result: { deleted: id } };
};

export const addGoal: Handler = async (auth, body) => {
  const input = addGoalSchema.parse(body ?? {});
  const { data, error } = await auth.db
    .from("goals")
    .insert({
      user_id: auth.userId,
      title: input.title,
      target_amount: input.target_amount,
      saved_amount: 0,
      deadline: input.deadline ?? null,
    })
    .select()
    .single();
  if (error) throw new Error(error.message);
  return { entityType: "goal", entityId: (data as { id: string }).id, result: data };
};

export const updateGoal: Handler = async (auth, body, params) => {
  const { id } = uuidParamSchema.parse(params);
  const { amount } = updateGoalSchema.parse(body ?? {});
  const { data: goal, error: e1 } = await auth.db
    .from("goals")
    .select("*")
    .eq("id", id)
    .eq("user_id", auth.userId)
    .single();
  if (e1 || !goal) throw httpError(404, "Meta não encontrada ou não pertence a este usuário.");
  const saved = Math.max(0, Number((goal as { saved_amount: number }).saved_amount) + amount);
  const { data, error } = await auth.db
    .from("goals")
    .update({ saved_amount: saved })
    .eq("id", id)
    .eq("user_id", auth.userId)
    .select()
    .single();
  if (error) throw new Error(error.message);
  return { entityType: "goal", entityId: id, result: data };
};

export const deleteGoal: Handler = async (auth, _body, params) => {
  const { id } = uuidParamSchema.parse(params);
  const { error, count } = await auth.db
    .from("goals")
    .delete({ count: "exact" })
    .eq("id", id)
    .eq("user_id", auth.userId);
  if (error) throw new Error(error.message);
  if (!count) throw httpError(404, "Meta não encontrada ou não pertence a este usuário.");
  return { entityType: "goal", entityId: id, result: { deleted: id } };
};

// --- Medição de custo de IA ----------------------------------------------
function nextMonth(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
}

export interface AiUsageTotals {
  calls: number;
  tokens_in: number;
  tokens_out: number;
  cost_usd: number;
}

export async function monthAiUsageTotals(
  db: SupabaseClient,
  userId: string,
  month: string
): Promise<AiUsageTotals> {
  const { data, error } = await db
    .from("ai_usage")
    .select("tokens_in,tokens_out,cost_usd")
    .eq("user_id", userId)
    .gte("created_at", `${month}-01T00:00:00.000Z`)
    .lt("created_at", `${nextMonth(month)}-01T00:00:00.000Z`);
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as { tokens_in: number; tokens_out: number; cost_usd: number | string }[];
  return {
    calls: rows.length,
    tokens_in: rows.reduce((s, r) => s + Number(r.tokens_in), 0),
    tokens_out: rows.reduce((s, r) => s + Number(r.tokens_out), 0),
    cost_usd: rows.reduce((s, r) => s + Number(r.cost_usd), 0),
  };
}

/** Quantas chamadas de IA o usuário já registrou hoje (America/Sao_Paulo). */
export async function countAiUsageToday(db: SupabaseClient, userId: string): Promise<number> {
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
  const { count, error } = await db
    .from("ai_usage")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .gte("created_at", `${today}T00:00:00-03:00`);
  if (error) throw new Error(error.message);
  return count ?? 0;
}

export async function getAiUsageTotals(
  authHeader: string | null,
  month: string | undefined
): Promise<AuditedResult> {
  let auth: Authed;
  try {
    auth = await authenticate(authHeader);
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 401;
    return { status, json: { error: err instanceof Error ? err.message : "Não autenticado." } };
  }
  try {
    const { month: parsed } = aiUsageQuerySchema.parse({ month });
    const m = parsed ?? currentMonth();
    const totals = await monthAiUsageTotals(auth.db, auth.userId, m);
    return { status: 200, json: { month: m, ...totals, cap_usd: aiMonthlyCapUsd() } };
  } catch (err) {
    return { status: 400, json: { error: err instanceof Error ? err.message : "Erro interno." } };
  }
}

/**
 * POST /api/ai-usage — grava uma linha de uso de IA do usuário. Antes de
 * gravar, recusa com 429 se o custo total do mês corrente já atingiu o
 * teto AI_MONTHLY_CAP_USD.
 */
export const logAiUsage: Handler = async (auth, body) => {
  const input = aiUsageSchema.parse(body ?? {});
  const month = currentMonth();
  const totals = await monthAiUsageTotals(auth.db, auth.userId, month);
  if (totals.cost_usd >= aiMonthlyCapUsd()) {
    throw httpError(
      429,
      `Teto mensal de custo de IA atingido (US$ ${aiMonthlyCapUsd().toFixed(2)} no mês ${month}).`
    );
  }
  const { data, error } = await auth.db.from("ai_usage").insert({ user_id: auth.userId, ...input }).select().single();
  if (error) throw new Error(error.message);
  return { entityType: "ai_usage", entityId: (data as { id: string }).id, result: data };
};

// --- Confirmações pendentes do bot do Telegram ----------------------------
// O webhook serverless não tem memória entre invocações (cada chamada
// pode cair numa instância diferente), então o gasto aguardando
// confirmação vive no Supabase (tabela telegram_pending, migração 0004):
// um por (usuário, chat), com expiração de 30 minutos. RLS: só o próprio
// usuário lê/insere/apaga as suas linhas.
export const PENDING_EXPIRY_MINUTES = 30;

export interface PendingExpense {
  type: "receita" | "despesa";
  description: string;
  amount: number;
  category: string;
  date: string;
}

export async function savePendingExpense(
  db: SupabaseClient,
  userId: string,
  chatId: number,
  expense: PendingExpense
): Promise<void> {
  const { error } = await db
    .from("telegram_pending")
    .upsert(
      { user_id: userId, chat_id: chatId, expense },
      { onConflict: "user_id,chat_id" }
    );
  if (error) throw new Error(error.message);
}

export async function takePendingExpense(
  db: SupabaseClient,
  userId: string,
  chatId: number
): Promise<PendingExpense | null> {
  const { data, error } = await db
    .from("telegram_pending")
    .select("expense,created_at")
    .eq("user_id", userId)
    .eq("chat_id", chatId)
    .single();
  if (error || !data) return null;
  const createdAt = new Date((data as { created_at: string }).created_at).getTime();
  const expired = Date.now() - createdAt > PENDING_EXPIRY_MINUTES * 60_000;
  // Consome de qualquer jeito: expirado não pode ser confirmado depois.
  await db.from("telegram_pending").delete().eq("user_id", userId).eq("chat_id", chatId);
  if (expired) return null;
  return (data as { expense: PendingExpense }).expense;
}
