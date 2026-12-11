/**
 * Núcleo compartilhado do back-end do Gerenciamento Financeiro (v1.4).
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
 * CASAS COMPARTILHADAS (v1.4, migração 0005):
 *   Os dados (transactions, budgets, goals) pertencem a uma CASA
 *   (household), não a um usuário. Cada usuário é membro de (por
 *   enquanto) uma casa: o dono (role 'owner') convida por link gerado
 *   no app e define por membro se ele pode adicionar (can_add) ou só
 *   consultar. Toda operação de dados resolve a casa do usuário
 *   (resolveHousehold, com criação preguiçosa para quem ainda não tem
 *   casa) e filtra por household_id. Escrita exige can_add (ou ser o
 *   dono); leitura exige ser membro. A auditoria grava household_id e
 *   o user_id do ator, e é visível a todos os membros da casa.
 *   O teto de IA (ai_usage) continua POR USUÁRIO, sem mudança.
 *   O vínculo do bot também saiu das envs: vive em telegram_links /
 *   telegram_link_codes no banco (ver get_telegram_link_by_chat e
 *   consume_link_code na migração 0005).
 *
 * SEGURANÇA (igual ao backend Express original, sem exceção):
 * - O JWT é validado com supabase.auth.getUser(token) e, para cada
 *   consulta, um cliente Supabase é criado com esse MESMO token. O
 *   Postgres aplica o RLS com auth.uid() = id do usuário. Cada operação
 *   filtra explicitamente por household_id ALÉM do RLS.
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
 *   auditoria vale (membros da casa veem o log da casa).
 * - Chamadas sem JWT válido (401) não gravam linha: não há usuário a
 *   quem atribuir a ação.
 * - `arguments` nunca contém segredos: sanitizeArgs() remove campos
 *   com nome de token/senha/chave antes de gravar.
 * - audit_logs é append-only: a migração 0002 não cria políticas de
 *   update/delete, então nem o dono consegue alterar/apagar o log.
 *
 * MEDIÇÃO DE CUSTO DE IA (v1.2, mantida na v1.3 e v1.4):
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
import { PluggyClient } from "pluggy-sdk";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { collectKnownIdentifiers } from "../../../telegram-bot/src/anonymize.js";
import { isValidCategory } from "../../../telegram-bot/src/categories.js";
import { isSaveStateExpired, normalizeSaveState, type ExpenseSaveState } from "../../../telegram-bot/src/saveFix.js";
import { encryptRefreshToken } from "../../../telegram-bot/src/linkCrypto.js";
import { todayBrasilia } from "../../../telegram-bot/src/parse.js";
import { dedupeCandidates } from "../../../telegram-bot/src/statement.js";
import { runFixedBillReminders } from "./fixedBillReminders.js";
import {
  computeProjection,
  normalizeName,
  selectFutureInstallments,
  variableAverage,
  type ProjectionInput,
} from "../../../telegram-bot/src/projection.js";
import { detectRecurrences, recurrenceWindowStart, type Recurrence } from "../../../telegram-bot/src/recurrence.js";
import { simulatePurchase as simulatePurchaseCalc } from "../../../telegram-bot/src/simulation.js";
import {
  computeProgress,
  type OnboardingProgress,
} from "../../../telegram-bot/src/onboardingProgress.js";
import {
  formatInstallmentDescription,
  installmentDates,
  planProgress,
  splitAmount,
} from "../../../telegram-bot/src/installments.js";
import { buildSplitParts, validateSplit, type SplitPartInput } from "../../../telegram-bot/src/split.js";
import {
  computeGoalProgress,
  type GoalInput,
  type GoalProgress,
} from "../../../telegram-bot/src/goalProgress.js";
import {
  buildMonthlyReport,
  type MonthlyReportTx,
} from "../../../telegram-bot/src/monthlyReport.js";
import {
  csvFileName,
  transactionsToCsv,
  type CsvExportTx,
} from "../../../telegram-bot/src/csvExport.js";
import {
  accountExportFileName,
  buildAccountExport,
  decideAccountDeletion,
  summarizeAiUsage,
  type AiUsageRowLike,
} from "../../../telegram-bot/src/accountExport.js";

export const BACKEND_VERSION = "1.34.2";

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

/**
 * v1.34.1: status HTTP de um erro lançado no back-end, para o catch das
 * rotas. Preserva o status do HttpError (ex.: 401 do authenticate quando
 * falta JWT ou o JWT é inválido); "não configurada" (integração ausente,
 * ex.: PLUGGY_CLIENT_ID/SECRET) vira 503; o resto, 500. Antes, o catch
 * das rotas da Pluggy fixava 500/503 pelo texto da mensagem e um 401
 * legítimo virava 500 — a proteção funcionava, mas o código estava
 * errado (sem login, POST /api/pluggy/backfill respondia 500).
 */
export function httpErrorStatus(err: unknown): number {
  const message = err instanceof Error ? err.message : "";
  if (message.includes("não configurada")) return 503;
  if (err instanceof HttpError) return err.status;
  return 500;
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

export function anonClient(): SupabaseClient {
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

export interface HouseholdMembership {
  id: string;
  name: string;
  role: "owner" | "member";
  can_add: boolean;
  owner_id: string;
}

export interface Authed {
  userId: string;
  db: SupabaseClient;
  /** Casa do usuário (v1.4). Resolvida em authenticate(); nunca nula. */
  household: HouseholdMembership;
  /** JWT do usuário, só em memória — usado pela tentativa de
   * autoexclusão no Auth (v1.25.0). Nunca vai para log ou auditoria. */
  token: string;
}

/**
 * Resolve a casa do usuário: a primeira onde ele é membro. Se ele ainda
 * não tem casa (cadastro anterior à migração 0005 ou trigger ausente),
 * cria uma casa própria com ele como owner. Exige a migração 0005
 * aplicada: sem as tabelas, lança 500 com mensagem clara.
 */
export async function resolveHousehold(db: SupabaseClient, userId: string): Promise<HouseholdMembership> {
  const { data: memberships, error } = await db
    .from("household_members")
    .select("household_id, role, can_add, created_at")
    .eq("user_id", userId)
    .order("created_at", { ascending: true })
    .limit(1);
  if (error) {
    throw httpError(
      500,
      "Não consegui resolver a casa do usuário. Aplique a migração 0005_households.sql no Supabase antes de usar esta versão."
    );
  }
  const m = (memberships ?? [])[0] as
    | { household_id: string; role: "owner" | "member"; can_add: boolean }
    | undefined;
  if (m) {
    const { data: house, error: e2 } = await db
      .from("households")
      .select("id, name, owner_id")
      .eq("id", m.household_id)
      .single();
    if (e2 || !house) throw httpError(500, "Casa do usuário não encontrada.");
    const h = house as { id: string; name: string; owner_id: string };
    return { id: h.id, name: h.name, role: m.role, can_add: m.can_add, owner_id: h.owner_id };
  }
  // Sem casa: cria uma própria (o usuário vira dono dela).
  const { data: house, error: e3 } = await db
    .from("households")
    .insert({ owner_id: userId, name: "Minha casa" })
    .select("id, name, owner_id")
    .single();
  if (e3 || !house) throw new Error(e3?.message ?? "Não consegui criar a casa do usuário.");
  const h = house as { id: string; name: string; owner_id: string };
  const { error: e4 } = await db
    .from("household_members")
    .insert({ household_id: h.id, user_id: userId, role: "owner", can_add: true });
  if (e4) throw new Error(e4.message);
  return { id: h.id, name: h.name, role: "owner", can_add: true, owner_id: h.owner_id };
}

/** Escrita exige poder adicionar (owner sempre pode). Sem isso, 403. */
export function requireHouseholdWrite(auth: Authed): void {
  if (auth.household.role !== "owner" && !auth.household.can_add) {
    throw httpError(
      403,
      "Você só pode consultar esta casa. Peça ao dono para liberar a adição de lançamentos."
    );
  }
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
  const household = await resolveHousehold(db, data.user.id);
  return { userId: data.user.id, db, household, token };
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

async function writeAudit(db: SupabaseClient, auth: Authed, a: AuditInput): Promise<void> {
  const { error } = await db.from("audit_logs").insert({
    user_id: auth.userId,
    household_id: auth.household.id,
    tool: a.tool,
    entity_type: a.entityType,
    entity_id: a.entityId,
    arguments: sanitizeArgs(a.args) as Record<string, unknown>,
    status: a.status,
    error: a.error ?? null,
  });
  if (error) {
    console.error("Falha ao gravar audit_logs:", error.message, "| tool:", a.tool, "| user:", auth.userId);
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
export const createFixedBillSchema = z.object({
  name: z.string().min(1).max(100),
  amount: z.number().positive(),
  due_day: z.number().int().min(1).max(31),
  category: z.string().min(1),
});
export const createInstallmentPlanSchema = z.object({
  description: z.string().min(1).max(200),
  total_amount: z.number().positive(),
  installments: z.number().int().min(2).max(48),
  category: z.string().min(1),
  start_date: z.string().regex(DATE_RE).optional(),
});
export const deleteInstallmentPlanSchema = z.object({
  all: z.boolean().optional(),
});
export const updateFixedBillSchema = z
  .object({
    name: z.string().min(1).max(100).optional(),
    amount: z.number().positive().optional(),
    due_day: z.number().int().min(1).max(31).optional(),
    category: z.string().min(1).optional(),
    is_active: z.boolean().optional(),
  })
  .refine((o) => Object.keys(o).length > 0, { message: "Nada para atualizar." });
export const addGoalSchema = z.object({
  title: z.string().min(1),
  target_amount: z.number().positive(),
  deadline: z.string().regex(DATE_RE).optional(),
});
export const updateGoalSchema = z.object({ amount: z.number() });
export const updateTransactionSchema = z
  .object({
    amount: z.number().positive().optional(),
    description: z.string().min(1).max(200).optional(),
    category: z.string().min(1).optional(),
    date: z.string().regex(DATE_RE).optional(),
  })
  .refine((o) => Object.keys(o).length > 0, { message: "Nada para atualizar." });
/** Dividir transação (v1.21.0): 2 a 10 partes, soma exata em centavos. */
export const splitTransactionSchema = z.object({
  parts: z
    .array(z.object({ category: z.string().min(1), amount: z.number().positive() }))
    .min(2, "A divisão precisa de pelo menos 2 partes.")
    .max(10, "A divisão aceita no máximo 10 partes."),
});
/** Excluir a conta (v1.25.0): o front só envia com confirmação explícita. */
export const deleteAccountSchema = z.object({
  confirm: z.literal(true, { errorMap: () => ({ message: "Confirme a exclusão para continuar." }) }),
});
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
    await writeAudit(auth.db, auth, { tool, entityType, entityId, args, status: "success" });
    return { status: 200, json: result };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Erro interno.";
    const status = err instanceof HttpError ? err.status : 400;
    await writeAudit(auth.db, auth, {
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
  if (tool.includes("installment")) return "installment_plan";
  if (tool.includes("fixed_bill")) return "fixed_bill";
  if (tool.includes("transaction")) return "transaction";
  if (tool.includes("budget")) return "budget";
  if (tool.includes("goal")) return "goal";
  if (tool.includes("ai_usage")) return "ai_usage";
  if (tool.includes("household")) return "household";
  if (tool.includes("telegram_link")) return "telegram_link";
  if (tool.includes("pluggy")) return "pluggy_item";
  if (tool.includes("onboarding")) return "onboarding";
  if (tool.includes("account")) return "account";
  if (tool.includes("income") || tool.includes("profile")) return "profile";
  return "month_data";
}

function entityIdFromArgs(args: Record<string, unknown>): string | null {
  return typeof args.id === "string" && UUID_RE.test(args.id) ? args.id : null;
}

/**
 * v1.34.2: busca TODAS as linhas de uma consulta de transações, sem o teto
 * de 1.000 do PostgREST.
 *
 * O PostgREST devolve no máximo 1.000 linhas quando a consulta não tem
 * limite explícito: depois do backfill (1.257 linhas), o
 * loadProjectionInput somava só 1.000 e o currentBalance saía
 * R$ 44.637,65 em vez de R$ 249,14 (as 233 mais antigas, soma
 * −R$ 44.388,51, ficavam fora) — e a projeção saía otimista demais no
 * mesmo valor. O mesmo vale para qualquer select de transactions sem
 * janela de datas (saldoAcumulado do getMonthData, exportação, dedupe
 * da importação).
 *
 * O padrão é o do fetchAllTransactions do frontend (v1.34.1): páginas
 * de 1.000 via .range() até página curta. A consulta é reconstruída a
 * cada página (a factory), com ordem explícita por data — paginar sem
 * ordem não garante que as páginas não se sobreponham nem faltem
 * linhas. Em erro de página, joga (nada parcial é devolvido).
 */
export async function fetchAllBackendRows<T>(
  buildQuery: () => {
    range: (
      from: number,
      to: number
    ) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>;
  },
  opts?: { pageSize?: number }
): Promise<T[]> {
  const pageSize = opts?.pageSize ?? 1000;
  const all: T[] = [];
  let from = 0;
  for (;;) {
    const { data, error } = await buildQuery().range(from, from + pageSize - 1);
    if (error) throw new Error(error.message);
    const page = data ?? [];
    all.push(...page);
    if (page.length < pageSize) break;
    from += pageSize;
  }
  return all;
}

// --- Operações (v1.4: escopo da CASA; escrita exige can_add) -------------
export const getMonthData: Handler = async (auth, body) => {
  const { month } = monthDataSchema.parse(body ?? {});
  const m = month ?? currentMonth();
  const { start, end } = monthRange(m);
  const { db, household } = auth;
  const hid = household.id;
  const [tx, bd, gl, allRows, prof, fb] = await Promise.all([
    db.from("transactions").select("*").eq("household_id", hid).gte("date", start).lte("date", end).order("date", { ascending: false }),
    db.from("budgets").select("*").eq("household_id", hid).eq("month", m),
    db.from("goals").select("*").eq("household_id", hid).order("created_at"),
    // v1.34.2: sem janela inferior — paginado (o teto de 1.000 do PostgREST
    // cortava o saldo acumulado depois do backfill).
    fetchAllBackendRows<{ type: string; amount: number; date: string }>(() =>
      db.from("transactions").select("type,amount,date").eq("household_id", hid).lte("date", end).order("date", { ascending: true })
    ),
    // v1.15.0: renda mensal do usuário atuante + contas fixas não pagas no mês.
    db.from("profiles").select("monthly_income").eq("id", auth.userId).single(),
    db.from("fixed_bills").select("amount,last_paid_month").eq("household_id", hid).eq("is_active", true),
  ]);
  const err = tx.error ?? bd.error ?? gl.error;
  if (err) throw new Error(err.message);
  const monthlyIncome = (prof.data as { monthly_income: number | null } | null)?.monthly_income ?? null;
  const unpaidFixed = ((fb.data ?? []) as { amount: number; last_paid_month: string | null }[])
    .filter((b) => b.last_paid_month !== m)
    .reduce((s, b) => s + Number(b.amount), 0);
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
  const saldoAcumulado = (allRows as { type: string; amount: number }[]).reduce(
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
      monthlyIncome,
      unpaidFixed,
    },
  };
};

/** Dados crus da projeção (v1.17.0), compartilhados por getProjection
 * e simulatePurchase (v1.18.0): saldo atual só até hoje (lição da
 * v1.17.0 — nunca somar transações futuras, porque as parcelas
 * futuras já existem como transações e são subtraídas explicitamente
 * por futureInstallmentsTotal; somá-las aqui contaria duas vezes).
 * v1.33.2: as parcelas futuras importadas do banco (source 'pluggy',
 * sem installment_plan_id) também entram em futureInstallments —
 * exceto o pagamento da fatura (ver selectFutureInstallments). */
async function loadProjectionInput(auth: Authed): Promise<{ input: ProjectionInput; today: string; month: string }> {
  const { db, household } = auth;
  const hid = household.id;
  const today = todayBrasilia();
  const month = today.slice(0, 7);
  const [rows, prof, fb] = await Promise.all([
    // v1.34.2: sem janela de datas — paginado (o teto de 1.000 do PostgREST
    // cortava as 233 linhas mais antigas e o currentBalance saía
    // R$ 44.637,65 em vez de R$ 249,14 depois do backfill).
    fetchAllBackendRows<{ type: string; amount: number; date: string; description: string; installment_plan_id: string | null; source: string | null }>(() =>
      db.from("transactions").select("type,amount,date,description,installment_plan_id,source").eq("household_id", hid).order("date", { ascending: true })
    ),
    db.from("profiles").select("monthly_income").eq("id", auth.userId).single(),
    db.from("fixed_bills").select("name,amount,is_active").eq("household_id", hid),
  ]);
  const err = fb.error;
  if (err) throw new Error(err.message);
  // Saldo atual = só até hoje.
  const currentBalance = rows
    .filter((t) => t.date <= today)
    .reduce(
      (s, t) => s + (t.type === "receita" ? Number(t.amount) : -Number(t.amount)),
      0
    );
  const bills = (fb.data ?? []) as { name: string; amount: number; is_active: boolean }[];
  const fixedBillNames = new Set(bills.map((b) => normalizeName(b.name)));
  const fixedBillsMonthly = bills.filter((b) => b.is_active).reduce((s, b) => s + Number(b.amount), 0);
  const { average, monthsWithHistory } = variableAverage(rows, fixedBillNames, month);
  const futureInstallments = selectFutureInstallments(rows, today);
  const monthlyIncome = (prof.data as { monthly_income: number | null } | null)?.monthly_income ?? null;
  return {
    input: { currentBalance, monthlyIncome, fixedBillsMonthly, variableMonthlyAverage: average, monthsWithHistory, futureInstallments },
    today,
    month,
  };
}

/** Projeção de saldo 3/6/12 meses (v1.17.0): leitura determinística,
 * sem IA — só devolve o cálculo com o JWT do usuário e RLS da casa
 * (mesmo padrão de leitura do getMonthData).
 * Sem dupla contagem: parcelas passadas e contas fixas pagas ficam
 * fora da média variável; parcelas futuras entram por vencimento. */
export const getProjection: Handler = async (auth) => {
  const { input, today, month } = await loadProjectionInput(auth);
  return {
    entityType: "projection",
    entityId: null,
    result: computeProjection(input, today, month),
  };
};

export const simulatePurchaseSchema = z.object({
  amount: z.number().positive(),
  installments: z.number().int().min(1).max(48).default(1),
});

/** Progresso automático das metas (v1.22.0): leitura determinística,
 * sem IA — goals da casa + sobra mensal (mesmo netMensal da projeção
 * v1.17.0: renda − contas fixas − média variável, via
 * loadProjectionInput). Sem renda, a sobra é null e o bot/app pedem
 * para configurar. Viewer pode consultar; nada é salvo. */
export const getGoalProgress: Handler = async (auth) => {
  const { input, today } = await loadProjectionInput(auth);
  const { data, error } = await auth.db
    .from("goals")
    .select("title,target_amount,saved_amount,deadline")
    .eq("household_id", auth.household.id)
    .order("created_at");
  if (error) throw new Error(error.message);
  const hasIncome = input.monthlyIncome !== null && input.monthlyIncome !== undefined;
  const monthlyNet = hasIncome
    ? (input.monthlyIncome as number) - input.fixedBillsMonthly - input.variableMonthlyAverage
    : null;
  const goals: GoalProgress[] = ((data ?? []) as GoalInput[]).map((g) => computeGoalProgress(g, monthlyNet, today));
  return {
    entityType: "goal_progress",
    entityId: null,
    result: { hasIncome, monthlyNet, goals },
  };
};

/** Relatório mensal em formato recibo (v1.23.0): leitura
 * determinística, sem IA — reusa o getMonthData (lançamentos do mês)
 * + os nomes das contas fixas da casa para contar os pagamentos.
 * Viewer pode consultar; nada é salvo. */
export const getMonthlyReport: Handler = async (auth, body) => {
  const { month } = monthDataSchema.parse(body ?? {});
  const m = month ?? currentMonth();
  const { result: md } = await getMonthData(auth, { month: m }, {});
  const { data: fb, error } = await auth.db
    .from("fixed_bills")
    .select("name")
    .eq("household_id", auth.household.id);
  if (error) throw new Error(error.message);
  const names = new Set(((fb ?? []) as { name: string }[]).map((b) => normalizeName(b.name)));
  const txs = ((md as { transactions: MonthlyReportTx[] }).transactions ?? []) as MonthlyReportTx[];
  return {
    entityType: "monthly_report",
    entityId: null,
    result: buildMonthlyReport({ month: m, transactions: txs, fixedBillNames: names }),
  };
};

/** Exportação CSV do mês (v1.24.0): leitura determinística, sem IA —
 * reusa o getMonthData (lançamentos do mês). Viewer pode exportar —
 * é só leitura. O CSV volta como string (com BOM) junto do nome do
 * arquivo e da contagem; a rota /api/export entrega como text/csv e
 * o bot envia como documento no chat. */
export const getExportCsv: Handler = async (auth, body) => {
  const { month } = monthDataSchema.parse(body ?? {});
  const m = month ?? currentMonth();
  const { result: md } = await getMonthData(auth, { month: m }, {});
  const txs = ((md as { transactions: CsvExportTx[] }).transactions ?? []) as CsvExportTx[];
  return {
    entityType: "export_csv",
    entityId: null,
    result: { month: m, filename: csvFileName(m), count: txs.length, csv: transactionsToCsv(txs) },
  };
};

// --- Conta: exportar tudo e excluir (v1.25.0) ------------------------------
// Portabilidade em 1 toque + exclusão de conta. Determinístico, sem IA.
// O JSON exportado só tem o que o usuário vê no app — sem tokens,
// hashes ou senhas (as colunas são explícitas e o buildAccountExport
// remove qualquer campo proibido que venha por engano).

/** Exportação completa dos dados (v1.25.0): leitura determinística,
 * sem IA — perfil, casa, lançamentos, orçamentos, metas, contas
 * fixas, parcelas, membros, convites (sem o hash do token), uso de
 * IA (totais) e as entradas de auditoria do próprio usuário. Viewer
 * exporta só o que vê — a casa compartilhada inteira, que é o dado
 * que ele vê no app. Nada é salvo. */
export const exportAccountData: Handler = async (auth) => {
  const { db, household } = auth;
  const hid = household.id;
  const [prof, txRows, bd, gl, fb, pl, mem, ai, au] = await Promise.all([
    db.from("profiles").select("email, monthly_income").eq("id", auth.userId).single(),
    // v1.34.2: sem janela de datas — paginado (o teto de 1.000 do PostgREST
    // cortaria a exportação depois do backfill).
    fetchAllBackendRows<Record<string, unknown>>(() =>
      db.from("transactions").select("id, type, description, amount, category, date, installment_plan_id, installment_number, created_at").eq("household_id", hid).order("date", { ascending: true })
    ),
    db.from("budgets").select("id, category, monthly_limit, month, created_at").eq("household_id", hid).order("month", { ascending: true }),
    db.from("goals").select("id, title, target_amount, saved_amount, deadline, created_at").eq("household_id", hid).order("created_at"),
    db.from("fixed_bills").select("id, name, amount, due_day, category, is_active, last_paid_month, created_at").eq("household_id", hid).order("name"),
    // v1.25.1: a coluna é installments_total (migração 0012), não "installments".
    db.from("installment_plans").select("id, description, total_amount, installments_total, installment_amount, category, start_date, is_active, created_at").eq("household_id", hid).order("created_at"),
    db.from("household_members").select("user_id, role, can_add, created_at").eq("household_id", hid).order("created_at"),
    // v1.25.1: ai_usage NÃO tem "month" nem "calls" (migração 0003: uma
    // linha por chamada, com created_at) — o agrupamento mensal é feito
    // em JS por summarizeAiUsage.
    db.from("ai_usage").select("created_at, source, model, tokens_in, tokens_out, cost_usd").eq("user_id", auth.userId).order("created_at", { ascending: true }),
    db.from("audit_logs").select("tool, entity_type, entity_id, status, error, created_at").eq("user_id", auth.userId).order("created_at", { ascending: false }).limit(1000),
  ]);
  const err = bd.error ?? gl.error ?? fb.error ?? pl.error ?? mem.error ?? ai.error ?? au.error;
  if (err) throw new Error(err.message);
  // Convites SEM o token_hash (o hash nunca sai do banco). A política
  // RLS de convites é só do dono (household_invites_owner_all): um
  // membro não-dono não vê convites — essa consulta tolera a negação
  // e devolve lista vazia em vez de derrubar a exportação inteira.
  // Só esta consulta é tolerante; as demais continuam falhando fechado.
  const inv = await db.from("household_invites").select("id, can_add, expires_at, used_by, used_at, created_by, created_at").eq("household_id", hid).order("created_at");
  const invites = (inv.error ? [] : (inv.data ?? [])) as Record<string, unknown>[];
  const aiRows = ((ai.data ?? []) as AiUsageRowLike[]);
  const profile = (prof.data as { email: string; monthly_income: number | null } | null) ?? null;
  const doc = buildAccountExport({
    profile,
    household: { id: household.id, name: household.name, role: household.role, can_add: household.can_add },
    transactions: (txRows as Record<string, unknown>[]),
    budgets: ((bd.data ?? []) as Record<string, unknown>[]),
    goals: ((gl.data ?? []) as Record<string, unknown>[]),
    fixedBills: ((fb.data ?? []) as Record<string, unknown>[]),
    installmentPlans: ((pl.data ?? []) as Record<string, unknown>[]),
    members: ((mem.data ?? []) as Record<string, unknown>[]),
    invites,
    aiUsage: summarizeAiUsage(aiRows),
    auditLogs: ((au.data ?? []) as Record<string, unknown>[]),
  });
  return {
    entityType: "account",
    entityId: null,
    result: { filename: accountExportFileName(), data: doc },
  };
};

/**
 * Tentativa de autoexclusão no Auth (v1.25.0): DELETE /auth/v1/user
 * com o JWT do PRÓPRIO usuário — NUNCA service_role (o back-end
 * continua falhando fechado se SUPABASE_SERVICE_ROLE_KEY estiver
 * definida). O JWT vai só no header desta chamada e nunca é
 * registrado em log.
 *
 * VERIFICADO em 2026-12-09: o GoTrue atual NÃO tem esse endpoint —
 * a rota /user só aceita GET e PUT (fonte supabase/auth, master) e
 * o projeto devolve 405 para DELETE. A exclusão de usuário só
 * existe no Admin API (service_role). A tentativa é mantida (se o
 * GoTrue um dia aceitar, passa a funcionar) e a recusa cai no
 * fallback: o app avisa que o login ficou sem dados e deve ser
 * removido em Supabase > Authentication. Não inventar sucesso.
 */
async function tryGoTrueSelfDelete(auth: Authed): Promise<{ ok: boolean; error: string | null }> {
  try {
    const res = await fetch(`${supabaseUrl()}/auth/v1/user`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${auth.token}`, apikey: supabaseAnonKey() },
    });
    if (res.ok || res.status === 204) return { ok: true, error: null };
    const body = (await res.json().catch(() => ({}))) as { msg?: string; message?: string };
    return { ok: false, error: body.msg ?? body.message ?? `O Auth recusou a exclusão (HTTP ${res.status}).` };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Falha de rede ao excluir o login." };
  }
}

/**
 * Excluir a conta (v1.25.0): apaga os dados pelo back-end, auditado
 * como `delete_account` ANTES de apagar (a entrada é a última coisa
 * escrita — e vai junto no apagão quando a casa é wiped, porque
 * audit_logs.household_id é ON DELETE CASCADE).
 *
 * - Casa com UM membro: apaga transações, orçamentos, metas, contas
 *   fixas, planos de parcelamento, convites, membros e a casa.
 * - Casa COMPARTILHADA: remove só a participação do usuário; os dados
 *   da casa ficam com os outros. Se ele é o dono, a posse passa para
 *   o membro mais antigo antes de sair (senão, apagar o login
 *   apagaria a casa por cascata — households.owner_id é
 *   ON DELETE CASCADE).
 * - Sempre: vínculo do Telegram, códigos, onboarding, rascunhos do
 *   bot (telegram_pending, telegram_imports).
 * - profiles, audit_logs, ai_usage e telegram_link_codes NÃO têm
 *   política de DELETE (append-only por desenho): a tentativa é feita
 *   e o que falhar fica listado em `keptByRls` — essas linhas somem
 *   sozinhas por cascata quando o login é apagado no Auth. Se o Auth
 *   recusar, elas ficam — e o app avisa com o fallback.
 *
 * A escrita de auditoria do runAudited (depois do handler) falha
 * silenciosamente aqui — o usuário/casa já não existe — e só deixa
 * uma linha no log do servidor. É esperado, não é erro.
 */
export const deleteAccount: Handler = async (auth, body) => {
  deleteAccountSchema.parse(body ?? {});
  const { db, household } = auth;
  const hid = household.id;
  const { data: members, error: mErr } = await db
    .from("household_members")
    .select("user_id, role, created_at")
    .eq("household_id", hid)
    .order("created_at", { ascending: true });
  if (mErr) throw new Error(mErr.message);
  const memberRows = ((members ?? []) as { user_id: string; role: string; created_at: string }[]);
  const decision = decideAccountDeletion(memberRows, auth.userId);

  // Auditoria ANTES de apagar: é a última coisa escrita.
  await writeAudit(db, auth, {
    tool: "delete_account",
    entityType: "account",
    entityId: null,
    args: { mode: decision.mode, memberCount: memberRows.length, householdId: hid },
    status: "success",
  });

  const failures: string[] = [];
  let membershipRemoved = false;
  let ownershipTransferred = false;

  if (decision.mode === "wipe_household") {
    // Transações primeiro (referenciam os planos de parcelamento).
    // A linha da casa em si NÃO é apagada aqui: households não tem
    // política de DELETE (só select/insert/update) — ela some por
    // cascata quando o login é apagado no Auth (owner_id é
    // ON DELETE CASCADE), junto com o que restar. Se o Auth recusar,
    // fica uma casa vazia sem membros (o usuário, ao entrar de novo,
    // ganha uma casa nova pelo resolveHousehold).
    const steps: [string, PromiseLike<{ error: unknown }>][] = [
      ["transactions", db.from("transactions").delete().eq("household_id", hid)],
      ["budgets", db.from("budgets").delete().eq("household_id", hid)],
      ["goals", db.from("goals").delete().eq("household_id", hid)],
      ["fixed_bills", db.from("fixed_bills").delete().eq("household_id", hid)],
      ["installment_plans", db.from("installment_plans").delete().eq("household_id", hid)],
      ["household_invites", db.from("household_invites").delete().eq("household_id", hid)],
      ["household_members", db.from("household_members").delete().eq("household_id", hid)],
    ];
    for (const [table, p] of steps) {
      const { error } = await p;
      if (error) failures.push(`${table}: ${(error as { message?: string }).message ?? "falhou"}`);
    }
    membershipRemoved = !failures.some((f) => f.startsWith("household_members:"));
  } else {
    // Casa compartilhada: transfere a posse antes de sair (só o dono
    // transfere; membro comum não é dono e não transfere nada).
    if (decision.isOwner && decision.newOwnerId) {
      const { error: e1 } = await db.from("households").update({ owner_id: decision.newOwnerId }).eq("id", hid);
      const { error: e2 } = await db
        .from("household_members")
        .update({ role: "owner", can_add: true })
        .eq("household_id", hid)
        .eq("user_id", decision.newOwnerId);
      if (e1 || e2) {
        failures.push(`transferência da posse: ${((e1 ?? e2) as { message?: string }).message ?? "falhou"}`);
      } else {
        ownershipTransferred = true;
      }
    }
    // Remove a participação (só o dono remove membros pelo RLS; o
    // membro comum depende da cascata do Auth — ver abaixo).
    const { error: mDelErr } = await db
      .from("household_members")
      .delete()
      .eq("household_id", hid)
      .eq("user_id", auth.userId);
    if (mDelErr) {
      failures.push(`household_members: ${(mDelErr as { message?: string }).message ?? "falhou"}`);
    } else {
      membershipRemoved = true;
    }
  }

  // Sempre: vínculo do Telegram e rascunhos do bot.
  const userScoped: [string, PromiseLike<{ error: unknown }>][] = [
    ["telegram_links", db.from("telegram_links").delete().eq("user_id", auth.userId)],
    ["telegram_onboarding", db.from("telegram_onboarding").delete().eq("user_id", auth.userId)],
    ["telegram_pending", db.from("telegram_pending").delete().eq("user_id", auth.userId)],
    ["telegram_imports", db.from("telegram_imports").delete().eq("user_id", auth.userId)],
  ];
  for (const [table, p] of userScoped) {
    const { error } = await p;
    if (error) failures.push(`${table}: ${(error as { message?: string }).message ?? "falhou"}`);
  }

  // Append-only por desenho (sem política de DELETE): a tentativa é
  // feita e o que falhar fica listado — essas linhas somem por
  // cascata quando o login é apagado no Auth.
  const keptByRls: string[] = [];
  for (const [table, col] of [
    ["profiles", "id"],
    ["audit_logs", "user_id"],
    ["ai_usage", "user_id"],
    ["telegram_link_codes", "user_id"],
  ] as const) {
    const { error } = await db.from(table).delete().eq(col, auth.userId);
    if (error) keptByRls.push(table);
  }

  const authDelete = await tryGoTrueSelfDelete(auth);
  return {
    entityType: "account",
    entityId: null,
    result: {
      deleted: true,
      mode: decision.mode,
      householdWiped: decision.mode === "wipe_household",
      membershipRemoved,
      ownershipTransferred,
      newOwnerId: decision.newOwnerId,
      authDeleted: authDelete.ok,
      authDeleteError: authDelete.error,
      keptByRls,
      failures,
    },
  };
};

/** Simulação "posso comprar isso?" (v1.18.0): leitura determinística,
 * sem IA — só devolve o cálculo com o JWT do usuário e RLS da casa
 * (mesmo padrão de leitura do getProjection). Nada é salvo: a
 * simulação não cria lançamento nem plano. */
export const simulatePurchase: Handler = async (auth, body) => {
  const { amount, installments } = simulatePurchaseSchema.parse(body ?? {});
  const { input, today, month } = await loadProjectionInput(auth);
  const { result: md } = await getMonthData(auth, { month }, {});
  const totals = md as { totalDespesas: number; unpaidFixed: number };
  return {
    entityType: "simulation",
    entityId: null,
    result: simulatePurchaseCalc(
      {
        ...input,
        spentMonth: Number(totals.totalDespesas ?? 0),
        unpaidFixed: Number(totals.unpaidFixed ?? 0),
        amount,
        installments,
      },
      today,
      month
    ),
  };
};

export const addTransaction: Handler = async (auth, body) => {
  requireHouseholdWrite(auth);
  const input = addTransactionSchema.parse(body ?? {});
  const { data, error } = await auth.db
    .from("transactions")
    .insert({ user_id: auth.userId, household_id: auth.household.id, ...input })
    .select()
    .single();
  if (error) throw new Error(error.message);
  return { entityType: "transaction", entityId: (data as { id: string }).id, result: data };
};

export const deleteTransaction: Handler = async (auth, _body, params) => {
  requireHouseholdWrite(auth);
  const { id } = uuidParamSchema.parse(params);
  const { error, count } = await auth.db
    .from("transactions")
    .delete({ count: "exact" })
    .eq("id", id)
    .eq("household_id", auth.household.id);
  if (error) throw new Error(error.message);
  if (!count) throw httpError(404, "Lançamento não encontrado ou não pertence a esta casa.");
  return { entityType: "transaction", entityId: id, result: { deleted: id } };
};

/** Atualiza UM lançamento da casa (v1.8.0 — correção do bot): só os
 * campos enviados; a categoria é validada para o tipo do lançamento. */
export const updateTransaction: Handler = async (auth, body, params) => {
  requireHouseholdWrite(auth);
  const { id } = uuidParamSchema.parse(params);
  const patch = updateTransactionSchema.parse(body ?? {});
  const { data: current, error: e1 } = await auth.db
    .from("transactions")
    .select("type, category")
    .eq("id", id)
    .eq("household_id", auth.household.id)
    .single();
  if (e1 || !current) throw httpError(404, "Lançamento não encontrado ou não pertence a esta casa.");
  if (patch.category !== undefined) {
    const type = (current as { type: string }).type;
    if (type !== "receita" && type !== "despesa") throw httpError(400, "Tipo do lançamento inválido.");
    if (!isValidCategory(type, patch.category)) {
      throw httpError(400, `Categoria inválida para ${type === "receita" ? "receita" : "despesa"}.`);
    }
  }
  if (patch.date !== undefined) {
    const d = new Date(`${patch.date}T00:00:00Z`);
    if (Number.isNaN(d.getTime())) throw httpError(400, "Data inválida.");
  }
  const { data, error } = await auth.db
    .from("transactions")
    .update(patch)
    .eq("id", id)
    .eq("household_id", auth.household.id)
    .select()
    .single();
  if (error) throw new Error(error.message);
  if (!data) throw httpError(404, "Lançamento não encontrado ou não pertence a esta casa.");
  return { entityType: "transaction", entityId: id, result: data };
};

/**
 * Divide UMA despesa em 2–10 partes (v1.21.0): apaga o original e
 * insere as partes com a mesma data e a descrição herdada + sufixo
 * "(parte i/N)". A soma das partes tem que fechar exata em centavos,
 * então o total do mês não muda. Só despesa; viewer não divide.
 * Se a inserção das partes falhar, o original é restaurado.
 */
export const splitTransaction: Handler = async (auth, body, params) => {
  requireHouseholdWrite(auth);
  const { id } = uuidParamSchema.parse(params);
  const input = splitTransactionSchema.parse(body ?? {});
  const parts = input.parts as SplitPartInput[];
  const { data: current, error: e1 } = await auth.db
    .from("transactions")
    .select("type, description, amount, category, date")
    .eq("id", id)
    .eq("household_id", auth.household.id)
    .single();
  if (e1 || !current) throw httpError(404, "Lançamento não encontrado ou não pertence a esta casa.");
  const original = current as { type: string; description: string; amount: number; category: string; date: string };
  if (original.type !== "despesa") throw httpError(400, "Só despesa pode ser dividida.");
  const check = validateSplit(parts, Number(original.amount));
  if (!check.ok) throw httpError(400, check.error);
  const { error: e2, count } = await auth.db
    .from("transactions")
    .delete({ count: "exact" })
    .eq("id", id)
    .eq("household_id", auth.household.id);
  if (e2) throw new Error(e2.message);
  if (!count) throw httpError(404, "Lançamento não encontrado ou não pertence a esta casa.");
  const rows = buildSplitParts(original.description, parts).map((p) => ({
    user_id: auth.userId,
    household_id: auth.household.id,
    type: "despesa",
    description: p.description,
    amount: p.amount,
    category: p.category,
    date: original.date,
  }));
  const { data: inserted, error: e3 } = await auth.db.from("transactions").insert(rows).select();
  if (e3) {
    await auth.db.from("transactions").insert({
      user_id: auth.userId,
      household_id: auth.household.id,
      type: "despesa",
      description: original.description,
      amount: Number(original.amount),
      category: original.category,
      date: original.date,
    });
    throw new Error(e3.message);
  }
  return { entityType: "transaction", entityId: id, result: inserted ?? [] };
};

export const setBudget: Handler = async (auth, body) => {
  requireHouseholdWrite(auth);
  const input = setBudgetSchema.parse(body ?? {});
  const m = input.month ?? currentMonth();
  const { data, error } = await auth.db
    .from("budgets")
    .upsert(
      { user_id: auth.userId, household_id: auth.household.id, category: input.category, monthly_limit: input.monthly_limit, month: m },
      { onConflict: "household_id,category,month" }
    )
    .select()
    .single();
  if (error) throw new Error(error.message);
  return { entityType: "budget", entityId: (data as { id: string }).id, result: data };
};

export const deleteBudget: Handler = async (auth, _body, params) => {
  requireHouseholdWrite(auth);
  const { id } = uuidParamSchema.parse(params);
  const { error, count } = await auth.db
    .from("budgets")
    .delete({ count: "exact" })
    .eq("id", id)
    .eq("household_id", auth.household.id);
  if (error) throw new Error(error.message);
  if (!count) throw httpError(404, "Orçamento não encontrado ou não pertence a esta casa.");
  return { entityType: "budget", entityId: id, result: { deleted: id } };
};

// --- Contas fixas (v1.12.0) ------------------------------------------------
export const listFixedBills: Handler = async (auth) => {
  const { data, error } = await auth.db
    .from("fixed_bills")
    .select("*")
    .eq("household_id", auth.household.id)
    .order("due_day", { ascending: true });
  if (error) throw new Error(error.message);
  return { entityType: "fixed_bill", entityId: null, result: data ?? [] };
};

export const createFixedBill: Handler = async (auth, body) => {
  requireHouseholdWrite(auth);
  const input = createFixedBillSchema.parse(body ?? {});
  if (!isValidCategory("despesa", input.category)) throw httpError(400, "Categoria inválida para despesa.");
  const { data, error } = await auth.db
    .from("fixed_bills")
    .insert({ user_id: auth.userId, household_id: auth.household.id, ...input })
    .select()
    .single();
  if (error) throw new Error(error.message);
  return { entityType: "fixed_bill", entityId: (data as { id: string }).id, result: data };
};

export const updateFixedBill: Handler = async (auth, body, params) => {
  requireHouseholdWrite(auth);
  const { id } = uuidParamSchema.parse(params);
  const patch = updateFixedBillSchema.parse(body ?? {});
  if (patch.category !== undefined && !isValidCategory("despesa", patch.category)) {
    throw httpError(400, "Categoria inválida para despesa.");
  }
  const { data, error } = await auth.db
    .from("fixed_bills")
    .update(patch)
    .eq("id", id)
    .eq("household_id", auth.household.id)
    .select()
    .single();
  if (error) throw new Error(error.message);
  if (!data) throw httpError(404, "Conta fixa não encontrada ou não pertence a esta casa.");
  return { entityType: "fixed_bill", entityId: id, result: data };
};

export const deleteFixedBill: Handler = async (auth, _body, params) => {
  requireHouseholdWrite(auth);
  const { id } = uuidParamSchema.parse(params);
  const { error, count } = await auth.db
    .from("fixed_bills")
    .delete({ count: "exact" })
    .eq("id", id)
    .eq("household_id", auth.household.id);
  if (error) throw new Error(error.message);
  if (!count) throw httpError(404, "Conta fixa não encontrada ou não pertence a esta casa.");
  return { entityType: "fixed_bill", entityId: id, result: { deleted: id } };
};

/** Marca a conta como paga: cria o lançamento de despesa (data = hoje,
 * Brasília) e preenche last_paid_month. Uma vez por mês. */
export const markFixedBillPaid: Handler = async (auth, _body, params) => {
  requireHouseholdWrite(auth);
  const { id } = uuidParamSchema.parse(params);
  const today = todayBrasilia();
  const month = today.slice(0, 7);
  const { data: bill, error: e1 } = await auth.db
    .from("fixed_bills")
    .select("*")
    .eq("id", id)
    .eq("household_id", auth.household.id)
    .single();
  if (e1 || !bill) throw httpError(404, "Conta fixa não encontrada ou não pertence a esta casa.");
  const b = bill as { name: string; amount: number; category: string; is_active: boolean; last_paid_month: string | null };
  if (!b.is_active) throw httpError(400, "Conta fixa desativada.");
  if (b.last_paid_month === month) throw httpError(400, "Essa conta já foi paga neste mês.");
  const { data: tx, error: e2 } = await auth.db
    .from("transactions")
    .insert({
      user_id: auth.userId,
      household_id: auth.household.id,
      type: "despesa",
      description: b.name,
      amount: b.amount,
      category: b.category,
      date: today,
    })
    .select()
    .single();
  if (e2) throw new Error(e2.message);
  const { error: e3 } = await auth.db
    .from("fixed_bills")
    .update({ last_paid_month: month })
    .eq("id", id)
    .eq("household_id", auth.household.id);
  if (e3) throw new Error(e3.message);
  return {
    entityType: "fixed_bill",
    entityId: id,
    result: { bill: { ...(bill as Record<string, unknown>), last_paid_month: month }, transaction: tx },
  };
};

/** Envia agora o lembrete de contas fixas da própria casa (botão "Testar
 * lembrete" no app e no bot). Qualquer membro pode disparar; o lembrete
 * só lista as contas da casa dele. */
export const remindFixedBills: Handler = async (auth) => {
  const result = await runFixedBillReminders(auth.db, auth.household.id);
  return { entityType: "fixed_bill", entityId: null, result };
};

// --- Recorrências (v1.19.0) ------------------------------------------------
/** Detecção de recorrências (v1.19.0): leitura determinística, sem IA —
 * despesas que se repetem em 2+ meses da janela (mês atual + 3 meses
 * completos anteriores), com valores dentro de ±10% da mediana, sem
 * contar pagamentos de conta fixa nem parcelas. Uma recorrência some
 * da lista quando vira conta fixa: o nome dela passa a casar com a
 * descrição e o grupo inteiro vira "pagamento de conta fixa". */
export const getRecurrences: Handler = async (auth) => {
  const { db, household } = auth;
  const hid = household.id;
  const today = todayBrasilia();
  const month = today.slice(0, 7);
  const [tx, fb] = await Promise.all([
    db
      .from("transactions")
      .select("type,amount,date,description,category,installment_plan_id")
      .eq("household_id", hid)
      // Sem limite superior de data: a janela é por MÊS (mês atual + 3
      // anteriores) e o detectRecurrences já filtra por mês. Um
      // .lte(today) aqui excluiria lançamentos do mês atual datados
      // depois de hoje (bug achado na validação da v1.19.0: a despesa de
      // 10/12 não contou porque hoje era 09/12).
      .gte("date", recurrenceWindowStart(month)),
    db.from("fixed_bills").select("name").eq("household_id", hid),
  ]);
  const err = tx.error ?? fb.error;
  if (err) throw new Error(err.message);
  const fixedBillNames = new Set(((fb.data ?? []) as { name: string }[]).map((b) => normalizeName(b.name)));
  const recurrences: Recurrence[] = detectRecurrences(
    (tx.data ?? []) as { type: string; amount: number; date: string; description: string; category: string; installment_plan_id: string | null }[],
    fixedBillNames,
    month
  );
  return { entityType: "recurrence", entityId: null, result: recurrences };
};

/** Cria uma conta fixa a partir de uma recorrência detectada (bot).
 * Reusa o create_fixed_bill; recusa quando já existe conta fixa com
 * o mesmo nome (protege o duplo toque no botão [Criar conta fixa]). */
export const createFixedBillFromRecurrence: Handler = async (auth, body) => {
  const input = createFixedBillSchema.parse(body ?? {});
  const { data: existing, error } = await auth.db
    .from("fixed_bills")
    .select("name")
    .eq("household_id", auth.household.id);
  if (error) throw new Error(error.message);
  const names = new Set(((existing ?? []) as { name: string }[]).map((b) => normalizeName(b.name)));
  if (names.has(normalizeName(input.name))) {
    throw httpError(400, "Já existe uma conta fixa com esse nome.");
  }
  return createFixedBill(auth, body, {});
};

// --- Parcelas (v1.13.0) ---------------------------------------------------
export const listInstallmentPlans: Handler = async (auth) => {
  const { data, error } = await auth.db
    .from("installment_plans")
    .select("*")
    .eq("household_id", auth.household.id)
    .order("created_at", { ascending: false });
  if (error) throw new Error(error.message);
  const today = todayBrasilia();
  const plans = (data ?? []).map((p) => {
    const plan = p as {
      id: string;
      description: string;
      category: string;
      total_amount: number;
      installments_total: number;
      installment_amount: number;
      start_date: string;
      is_active: boolean;
    };
    return { ...plan, progress: planProgress(plan, today) };
  });
  return { entityType: "installment_plan", entityId: null, result: plans };
};

/**
 * Cria o plano e materializa as N transações (uma por mês). A última
 * parcela absorve o resto do arredondamento. Se a inserção das
 * transações falhar, o plano é removido (nada fica pela metade).
 */
export const createInstallmentPlan: Handler = async (auth, body) => {
  requireHouseholdWrite(auth);
  const input = createInstallmentPlanSchema.parse(body ?? {});
  if (!isValidCategory("despesa", input.category)) throw httpError(400, "Categoria inválida para despesa.");
  const startDate = input.start_date ?? todayBrasilia();
  const amounts = splitAmount(input.total_amount, input.installments);
  const dates = installmentDates(startDate, input.installments);
  const { data: plan, error: e1 } = await auth.db
    .from("installment_plans")
    .insert({
      user_id: auth.userId,
      household_id: auth.household.id,
      description: input.description.trim(),
      category: input.category,
      total_amount: Math.round(input.total_amount * 100) / 100,
      installments_total: input.installments,
      installment_amount: amounts[0],
      start_date: startDate,
    })
    .select()
    .single();
  if (e1) throw new Error(e1.message);
  const planId = (plan as { id: string }).id;
  const rows = amounts.map((amount, i) => ({
    user_id: auth.userId,
    household_id: auth.household.id,
    type: "despesa",
    description: formatInstallmentDescription(input.description.trim(), i + 1, input.installments),
    amount,
    category: input.category,
    date: dates[i],
    installment_plan_id: planId,
    installment_number: i + 1,
  }));
  const { data: txs, error: e2 } = await auth.db.from("transactions").insert(rows).select();
  if (e2) {
    await auth.db.from("installment_plans").delete().eq("id", planId).eq("household_id", auth.household.id);
    throw new Error(e2.message);
  }
  return {
    entityType: "installment_plan",
    entityId: planId,
    result: { plan, transactions: txs ?? [] },
  };
};

/**
 * Exclui o plano. Por padrão apaga só as parcelas futuras (data > hoje)
 * e mantém as já vencidas — elas aconteceram — desativando o plano.
 * Com { all: true } (Desfazer do bot, dentro de 30 min) apaga TODAS as
 * parcelas e o plano.
 */
export const deleteInstallmentPlan: Handler = async (auth, body, params) => {
  requireHouseholdWrite(auth);
  const { id } = uuidParamSchema.parse(params);
  const { all } = deleteInstallmentPlanSchema.parse(body ?? {});
  const { data: plan, error: e1 } = await auth.db
    .from("installment_plans")
    .select("id")
    .eq("id", id)
    .eq("household_id", auth.household.id)
    .single();
  if (e1 || !plan) throw httpError(404, "Plano de parcelamento não encontrado ou não pertence a esta casa.");
  const today = todayBrasilia();
  let txQuery = auth.db
    .from("transactions")
    .delete({ count: "exact" })
    .eq("installment_plan_id", id)
    .eq("household_id", auth.household.id);
  if (!all) txQuery = txQuery.gt("date", today);
  const { error: e2, count } = await txQuery;
  if (e2) throw new Error(e2.message);
  if (all) {
    const { error: e3, count: planCount } = await auth.db
      .from("installment_plans")
      .delete({ count: "exact" })
      .eq("id", id)
      .eq("household_id", auth.household.id);
    if (e3) throw new Error(e3.message);
    if (!planCount) throw httpError(404, "Plano de parcelamento não encontrado ou não pertence a esta casa.");
  } else {
    const { error: e3 } = await auth.db
      .from("installment_plans")
      .update({ is_active: false })
      .eq("id", id)
      .eq("household_id", auth.household.id);
    if (e3) throw new Error(e3.message);
  }
  return { entityType: "installment_plan", entityId: id, result: { deleted: id, deletedTransactions: count ?? 0, all: all === true } };
};

export const addGoal: Handler = async (auth, body) => {
  requireHouseholdWrite(auth);
  const input = addGoalSchema.parse(body ?? {});
  const { data, error } = await auth.db
    .from("goals")
    .insert({
      user_id: auth.userId,
      household_id: auth.household.id,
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
  requireHouseholdWrite(auth);
  const { id } = uuidParamSchema.parse(params);
  const { amount } = updateGoalSchema.parse(body ?? {});
  const { data: goal, error: e1 } = await auth.db
    .from("goals")
    .select("*")
    .eq("id", id)
    .eq("household_id", auth.household.id)
    .single();
  if (e1 || !goal) throw httpError(404, "Meta não encontrada ou não pertence a esta casa.");
  const saved = Math.max(0, Number((goal as { saved_amount: number }).saved_amount) + amount);
  const { data, error } = await auth.db
    .from("goals")
    .update({ saved_amount: saved })
    .eq("id", id)
    .eq("household_id", auth.household.id)
    .select()
    .single();
  if (error) throw new Error(error.message);
  return { entityType: "goal", entityId: id, result: data };
};

export const deleteGoal: Handler = async (auth, _body, params) => {
  requireHouseholdWrite(auth);
  const { id } = uuidParamSchema.parse(params);
  const { error, count } = await auth.db
    .from("goals")
    .delete({ count: "exact" })
    .eq("id", id)
    .eq("household_id", auth.household.id);
  if (error) throw new Error(error.message);
  if (!count) throw httpError(404, "Meta não encontrada ou não pertence a esta casa.");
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

// --- Gasto salvo: corrigir/desfazer (v1.8.0) --------------------------------
// Forma de UM lançamento (gasto único ou item de extrato). Usada pelo
// rascunho de importação e pelo estado de gasto salvo do bot.
export interface PendingExpense {
  type: "receita" | "despesa";
  description: string;
  amount: number;
  category: string;
  date: string;
  /** v1.6.3 (só extrato): falta definir o tipo / a categoria antes de importar. */
  needsType?: boolean;
  needsCategory?: boolean;
}
// O webhook serverless não tem memória entre invocações (cada chamada
// pode cair numa instância diferente), então o gasto JÁ SALVO vive no
// Supabase (tabela telegram_pending, migração 0004): um por (usuário,
// chat), com expiração de 30 minutos. A coluna jsonb `expense` guarda
// o estado (kind "saved" | "fixing", id da transação salva, gasto e
// campo em correção) — o formato é livre, sem migração nova. RLS: só o
// próprio usuário lê/insere/apaga as suas linhas. O bot de polling
// local guarda o mesmo estado num Map em memória.
// O fluxo antigo (rascunho aguardando confirmação, sem salvar) foi
// removido na v1.8.0: estados antigos sem `kind` são tratados como
// expirados (normalizeSaveState devolve null e a linha é apagada).
export const SAVE_FIX_EXPIRY_MINUTES = 30;

export type { ExpenseSaveState } from "../../../telegram-bot/src/saveFix.js";

/** Grava (ou substitui) o estado do último gasto salvo do chat. */
export async function saveExpenseState(
  db: SupabaseClient,
  userId: string,
  chatId: number,
  state: ExpenseSaveState
): Promise<void> {
  // v1.8.1: telegram_pending NÃO tem política de update (migração 0004,
  // de propósito) — o upsert falhava com RLS na 2ª escrita da mesma
  // linha ("new row violates row-level security policy"), o que quebrava
  // o [Valor] (a correção nunca era armada) e o salvar do gasto
  // seguinte (o estado do gasto novo nunca era gravado). Mesmo padrão
  // dos rascunhos de importação: apaga e insere de novo — e o
  // created_at novo marca o início da janela de 30 minutos.
  const { error: delError } = await db
    .from("telegram_pending")
    .delete()
    .eq("user_id", userId)
    .eq("chat_id", chatId);
  if (delError) throw new Error(delError.message);
  const { error } = await db
    .from("telegram_pending")
    .insert({ user_id: userId, chat_id: chatId, expense: state });
  if (error) throw new Error(error.message);
}

/**
 * Lê o estado SEM apagar (a correção lê várias vezes). null quando não
 * há estado, quando expirou ou quando o formato é do fluxo antigo —
 * nesses casos a linha é apagada para não ficar lixo. A expiração usa o
 * createdAtMs DO ESTADO (a hora em que o gasto foi salvo), não o
 * created_at da linha: a linha pode ser mais antiga que o estado e a
 * janela de 30 minutos seria medida desde a criação dela, fazendo o
 * desfazer do gasto mais recente alegar prazo expirado. O created_at da
 * linha só vale como fallback quando o estado não traz o seu timestamp.
 */
export async function getExpenseState(
  db: SupabaseClient,
  userId: string,
  chatId: number
): Promise<ExpenseSaveState | null> {
  const { data, error } = await db
    .from("telegram_pending")
    .select("expense,created_at")
    .eq("user_id", userId)
    .eq("chat_id", chatId)
    .single();
  if (error || !data) return null;
  const row = data as { expense: unknown; created_at: string };
  const raw = row.expense as Record<string, unknown>;
  const jsonCreatedAtMs = raw.createdAtMs;
  const createdAtMs =
    typeof jsonCreatedAtMs === "number" && Number.isFinite(jsonCreatedAtMs)
      ? jsonCreatedAtMs
      : new Date(row.created_at).getTime();
  const state = normalizeSaveState({ ...raw, createdAtMs });
  if (!state || isSaveStateExpired(state)) {
    await db.from("telegram_pending").delete().eq("user_id", userId).eq("chat_id", chatId);
    return null;
  }
  return state;
}

/** Apaga o estado (após desfazer, ou quando o prazo passa). */
export async function deleteExpenseState(db: SupabaseClient, userId: string, chatId: number): Promise<void> {
  const { error } = await db.from("telegram_pending").delete().eq("user_id", userId).eq("chat_id", chatId);
  if (error) throw new Error(error.message);
}

// --- Anonimização: identificadores conhecidos (v1.6) ----------------------
// E-mails do usuário e dos demais membros da casa (visíveis pela
// política profiles_select_household) viram identificadores a mascarar
// antes de qualquer texto ir para a IA — ex.: "augustogmc".
export async function getKnownIdentifiers(auth: Authed): Promise<string[]> {
  try {
    const { data: members, error } = await auth.db
      .from("household_members")
      .select("user_id")
      .eq("household_id", auth.household.id);
    if (error || !members) return [];
    const ids = (members as { user_id: string }[]).map((m) => m.user_id);
    if (!ids.length) return [];
    const { data: profiles, error: e2 } = await auth.db.from("profiles").select("email").in("id", ids);
    if (e2 || !profiles) return [];
    return collectKnownIdentifiers((profiles as { email: string }[]).map((p) => p.email));
  } catch {
    return [];
  }
}

// --- Importação de extrato do bot (v1.6) ------------------------------------
// O rascunho da importação vive em telegram_imports (migração 0008), um
// por (usuário, chat), expira em 30 minutos como o gasto pendente. Não
// reutilizamos telegram_pending: o formato é outro (lista de transações)
// e o callback de confirmação é outro ("import_confirm"). Nada é salvo
// em `transactions` antes do Confirmar.
export const IMPORT_EXPIRY_MINUTES = 30;

/** Rascunho da importação (v1.6.3): a lista + quantos lançamentos não
 * puderam ser lidos (só informados no resumo, nunca importados). A
 * coluna `transactions` guarda o objeto inteiro; rascunhos antigos
 * (só o array) são lidos como discarded 0. */
export interface ImportDraft {
  transactions: PendingExpense[];
  discarded: number;
}

function normalizeImportDraft(raw: unknown): ImportDraft | null {
  if (Array.isArray(raw)) return { transactions: raw as PendingExpense[], discarded: 0 };
  if (raw && typeof raw === "object") {
    const o = raw as { transactions?: unknown; discarded?: unknown };
    if (Array.isArray(o.transactions)) {
      return {
        transactions: o.transactions as PendingExpense[],
        discarded: typeof o.discarded === "number" ? o.discarded : 0,
      };
    }
  }
  return null;
}

export async function saveImportDraft(
  db: SupabaseClient,
  userId: string,
  chatId: number,
  draft: ImportDraft
): Promise<void> {
  const { error } = await db.from("telegram_imports").upsert(
    { user_id: userId, chat_id: chatId, transactions: draft },
    { onConflict: "user_id,chat_id" }
  );
  if (error) throw new Error(error.message);
}

/** Lê o rascunho SEM apagar (para a correção imp_fix: e o guarda do
 * import_confirm). null quando não há rascunho ou ele expirou. */
export async function getImportDraft(
  db: SupabaseClient,
  userId: string,
  chatId: number
): Promise<ImportDraft | null> {
  const { data, error } = await db
    .from("telegram_imports")
    .select("transactions,created_at")
    .eq("user_id", userId)
    .eq("chat_id", chatId)
    .single();
  if (error || !data) return null;
  const createdAt = new Date((data as { created_at: string }).created_at).getTime();
  if (Date.now() - createdAt > IMPORT_EXPIRY_MINUTES * 60_000) return null;
  return normalizeImportDraft((data as { transactions: unknown }).transactions);
}

export async function takeImportDraft(
  db: SupabaseClient,
  userId: string,
  chatId: number
): Promise<ImportDraft | null> {
  const { data, error } = await db
    .from("telegram_imports")
    .select("transactions,created_at")
    .eq("user_id", userId)
    .eq("chat_id", chatId)
    .single();
  if (error || !data) return null;
  const createdAt = new Date((data as { created_at: string }).created_at).getTime();
  const expired = Date.now() - createdAt > IMPORT_EXPIRY_MINUTES * 60_000;
  await db.from("telegram_imports").delete().eq("user_id", userId).eq("chat_id", chatId);
  if (expired) return null;
  return normalizeImportDraft((data as { transactions: unknown }).transactions);
}

export async function deleteImportDraft(
  db: SupabaseClient,
  userId: string,
  chatId: number
): Promise<void> {
  const { error } = await db
    .from("telegram_imports")
    .delete()
    .eq("user_id", userId)
    .eq("chat_id", chatId);
  if (error) throw new Error(error.message);
}

export const importTransactionsSchema = z.object({
  transactions: z.array(
    z.object({
      type: z.enum(["receita", "despesa"]),
      description: z.string().min(1),
      amount: z.number().positive(),
      category: z.string().min(1),
      date: z.string().regex(DATE_RE),
    })
  ).min(1).max(200),
});

/**
 * Importa o extrato confirmado: dedupe contra o que a casa já tem
 * (mesma data, valor e descrição) e grava só os novos, um a um pelo
 * handler de transação (mesma validação e RLS). Uma só linha de
 * auditoria para o lote (tool "import_transactions").
 */
export const importTransactions: Handler = async (auth, body) => {
  requireHouseholdWrite(auth);
  // Defesa em profundidade (v1.6.3): o guarda do import_confirm já
  // bloqueia itens sem tipo/categoria, mas o handler não importa um
  // lote com pendências mesmo que chamado direto pela rota.
  const rawList = (body as { transactions?: unknown })?.transactions;
  if (
    Array.isArray(rawList) &&
    rawList.some(
      (t) =>
        !!t &&
        typeof t === "object" &&
        ((t as { needsType?: unknown }).needsType === true ||
          (t as { needsCategory?: unknown }).needsCategory === true)
    )
  ) {
    throw httpError(400, "Ainda falta informação em alguns lançamentos (tipo ou categoria).");
  }
  const input = importTransactionsSchema.parse(body ?? {});
  const dates = input.transactions.map((t) => t.date);
  const minDate = dates.reduce((a, b) => (a < b ? a : b));
  const maxDate = dates.reduce((a, b) => (a > b ? a : b));
  // v1.34.2: a janela é a do lote (min/max das datas importadas) e pode
  // passar de 1.000 linhas existentes depois do backfill — paginado para
  // o dedupe não deixar duplicata passar por corte do PostgREST.
  const existing = await fetchAllBackendRows<{ date: string; amount: number; description: string }>(() =>
    auth.db
      .from("transactions")
      .select("date,amount,description")
      .eq("household_id", auth.household.id)
      .gte("date", minDate)
      .lte("date", maxDate)
      .order("date", { ascending: true })
  );
  const { unique, duplicates } = dedupeCandidates(
    input.transactions,
    (existing as { date: string; amount: number; description: string }[]).map((e) => ({
      date: e.date,
      amount: Number(e.amount),
      description: e.description,
    }))
  );
  for (const tx of unique) {
    await addTransaction(auth, tx as unknown as Record<string, unknown>, {});
  }
  return {
    entityType: "transaction",
    entityId: null,
    result: { imported: unique.length, duplicates: duplicates.length, total: input.transactions.length },
  };
};

// --- Onboarding do bot (v1.5) ---------------------------------------------
// Estado por chat em telegram_onboarding (migração 0007): o webhook não
// tem memória, então o passo atual e as respostas vivem no banco e são
// lidas/gravadas com o JWT do usuário (RLS: só o próprio usuário).
// Nada é salvo em profiles/budgets/goals antes da confirmação no resumo.

export interface OnboardingRow {
  chat_id: number;
  user_id: string;
  step: string;
  data: Record<string, unknown>;
  updated_at: string;
}

export async function getOnboardingState(
  db: SupabaseClient,
  userId: string,
  chatId: number
): Promise<OnboardingRow | null> {
  const { data, error } = await db
    .from("telegram_onboarding")
    .select("chat_id,user_id,step,data,updated_at")
    .eq("user_id", userId)
    .eq("chat_id", chatId)
    .single();
  if (error || !data) return null;
  return data as OnboardingRow;
}

export async function saveOnboardingState(
  db: SupabaseClient,
  userId: string,
  chatId: number,
  step: string,
  data: Record<string, unknown>
): Promise<void> {
  const { error } = await db.from("telegram_onboarding").upsert(
    { chat_id: chatId, user_id: userId, step, data, updated_at: new Date().toISOString() },
    { onConflict: "chat_id" }
  );
  if (error) throw new Error(error.message);
}

export async function deleteOnboardingState(
  db: SupabaseClient,
  userId: string,
  chatId: number
): Promise<void> {
  const { error } = await db
    .from("telegram_onboarding")
    .delete()
    .eq("user_id", userId)
    .eq("chat_id", chatId);
  if (error) throw new Error(error.message);
}

/** O que a casa já tem configurado (para o onboarding pular o que existe). */
export interface OnboardingContext {
  income: number | null;
  budgets: { category: string; monthly_limit: number }[];
  goals: { title: string; target_amount: number }[];
}

export async function getOnboardingContext(auth: Authed): Promise<OnboardingContext> {
  const { db, household } = auth;
  const m = currentMonth();
  const [prof, bd, gl] = await Promise.all([
    db.from("profiles").select("monthly_income").eq("id", auth.userId).single(),
    db.from("budgets").select("category, monthly_limit").eq("household_id", household.id).eq("month", m),
    db.from("goals").select("title, target_amount").eq("household_id", household.id).order("created_at"),
  ]);
  const err = prof.error ?? bd.error ?? gl.error;
  if (err) throw new Error(err.message);
  const income = (prof.data as { monthly_income: number | null } | null)?.monthly_income ?? null;
  return {
    income: income === null ? null : Number(income),
    budgets: ((bd.data ?? []) as { category: string; monthly_limit: number | string }[]).map((b) => ({
      category: b.category,
      monthly_limit: Number(b.monthly_limit),
    })),
    goals: ((gl.data ?? []) as { title: string; target_amount: number | string }[]).map((g) => ({
      title: g.title,
      target_amount: Number(g.target_amount),
    })),
  };
}

// --- Onboarding progressivo (v1.20.0) -------------------------------------
// Checklist de 5 passos (renda, Telegram vinculado, conta fixa,
// orçamento, meta), lido com o JWT e RLS — leitura, como o
// getOnboardingContext. O passo do Telegram é "existe vínculo em
// telegram_links para o usuário": quem fala com o bot já está vinculado,
// mas o app precisa saber se o vínculo existe.
export const getOnboardingProgress: Handler = async (auth) => {
  const { db, household } = auth;
  const m = currentMonth();
  const [prof, link, fb, bd, gl] = await Promise.all([
    db.from("profiles").select("monthly_income").eq("id", auth.userId).single(),
    db.from("telegram_links").select("user_id").eq("user_id", auth.userId).limit(1),
    db.from("fixed_bills").select("id").eq("household_id", household.id).eq("is_active", true).limit(1),
    db.from("budgets").select("id").eq("household_id", household.id).eq("month", m).limit(1),
    db.from("goals").select("id").eq("household_id", household.id).limit(1),
  ]);
  const err = prof.error ?? link.error ?? fb.error ?? bd.error ?? gl.error;
  if (err) throw new Error(err.message);
  const income = (prof.data as { monthly_income: number | null } | null)?.monthly_income ?? null;
  const progress: OnboardingProgress = computeProgress({
    hasIncome: income !== null,
    hasTelegramLink: (link.data ?? []).length > 0,
    fixedBills: (fb.data ?? []).length,
    budgets: (bd.data ?? []).length,
    goals: (gl.data ?? []).length,
  });
  return { entityType: "onboarding", entityId: null, result: progress };
};

// --- Renda mensal e salvamento do onboarding (v1.5) -----------------------
// A renda é do USUÁRIO (profiles.monthly_income), não da casa: cada
// membro tem a sua. O salvamento do onboarding grava tudo de uma vez
// (renda + limites do mês + meta) numa só chamada auditada, reutilizando
// os handlers de budget e meta — e só roda no "Salvar tudo" do resumo.

export const setMonthlyIncomeSchema = z.object({ monthly_income: z.number().positive() });

export const setMonthlyIncome: Handler = async (auth, body) => {
  requireHouseholdWrite(auth);
  const { monthly_income } = setMonthlyIncomeSchema.parse(body ?? {});
  const { data, error } = await auth.db
    .from("profiles")
    .update({ monthly_income })
    .eq("id", auth.userId)
    .select("id, monthly_income")
    .single();
  if (error) throw new Error(error.message);
  return { entityType: "profile", entityId: auth.userId, result: data };
};

export const saveOnboardingSchema = z.object({
  income: z.number().positive().optional(),
  fixed_costs: z
    .array(z.object({ category: z.string().min(1), monthly_limit: z.number().positive() }))
    .default([]),
  goal: z
    .object({
      title: z.string().min(1),
      target_amount: z.number().positive(),
      deadline: z.string().regex(DATE_RE).optional(),
    })
    .optional(),
});

export const saveOnboarding: Handler = async (auth, body) => {
  requireHouseholdWrite(auth);
  const input = saveOnboardingSchema.parse(body ?? {});
  const saved: { income?: number; budgets: string[]; goal?: string } = { budgets: [] };
  if (input.income !== undefined) {
    await setMonthlyIncome(auth, { monthly_income: input.income }, {});
    saved.income = input.income;
  }
  const m = currentMonth();
  for (const b of input.fixed_costs) {
    await setBudget(auth, { category: b.category, monthly_limit: b.monthly_limit, month: m }, {});
    saved.budgets.push(b.category);
  }
  if (input.goal) {
    await addGoal(
      auth,
      { title: input.goal.title, target_amount: input.goal.target_amount, deadline: input.goal.deadline },
      {}
    );
    saved.goal = input.goal.title;
  }
  return { entityType: "onboarding", entityId: null, result: saved };
};

// --- Casas, convites e vínculo do Telegram (v1.4) -------------------------
// O dono convida por link gerado no app; o convidado aceita e entra na
// casa com a permissão definida no convite. O vínculo do bot vive no
// banco (telegram_links / telegram_link_codes) — nada de env por pessoa.

export const createInviteSchema = z.object({ can_add: z.boolean() });
export const acceptInviteSchema = z.object({ token: z.string().min(1) });
export const updateMemberSchema = z.object({ user_id: z.string().regex(UUID_RE), can_add: z.boolean() });
export const removeMemberSchema = z.object({ user_id: z.string().regex(UUID_RE) });
export const linkCodeSchema = z.object({ refresh_token: z.string().min(1) });

export const INVITE_EXPIRY_DAYS = 7;
export const LINK_CODE_EXPIRY_MINUTES = 10;

function appBaseUrl(): string {
  return (process.env.NEXT_PUBLIC_APP_URL ?? "https://financas-xi-beryl.vercel.app").replace(/\/$/, "");
}

function botLinkSecret(): string {
  const secret = process.env.BOT_LINK_SECRET;
  if (!secret || secret.length < 16) {
    throw httpError(500, "BOT_LINK_SECRET não configurado no servidor (mín. 16 caracteres).");
  }
  return secret;
}

/** Gera um código de vínculo: 8 caracteres alfanuméricos sem ambiguidade (sem 0/O, 1/I/l). */
function generateLinkCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = randomBytes(8);
  return [...bytes].map((b) => alphabet[b % alphabet.length]).join("");
}

function requireHouseholdOwner(auth: Authed): void {
  if (auth.household.role !== "owner") {
    throw httpError(403, "Só o dono da casa pode fazer isso.");
  }
}

/** GET /api/households/me — a casa do usuário (com e-mail do dono). */
export async function getHouseholdMe(authHeader: string | null): Promise<AuditedResult> {
  let auth: Authed;
  try {
    auth = await authenticate(authHeader);
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 401;
    return { status, json: { error: err instanceof Error ? err.message : "Não autenticado." } };
  }
  try {
    const { data: owner, error } = await auth.db
      .from("profiles")
      .select("email")
      .eq("id", auth.household.owner_id)
      .single();
    if (error) throw new Error(error.message);
    return {
      status: 200,
      json: {
        id: auth.household.id,
        name: auth.household.name,
        role: auth.household.role,
        can_add: auth.household.can_add,
        owner_id: auth.household.owner_id,
        owner_email: (owner as { email: string }).email,
      },
    };
  } catch (err) {
    return { status: 400, json: { error: err instanceof Error ? err.message : "Erro interno." } };
  }
}

/** POST /api/households/invites — só o dono; devolve o link (o token em claro só aparece aqui). */
export const createHouseholdInvite: Handler = async (auth, body) => {
  requireHouseholdOwner(auth);
  const { can_add } = createInviteSchema.parse(body ?? {});
  const token = randomBytes(24).toString("base64url");
  const tokenHash = createHash("sha256").update(token, "utf8").digest("hex");
  const expiresAt = new Date(Date.now() + INVITE_EXPIRY_DAYS * 24 * 60 * 60_000).toISOString();
  const { data, error } = await auth.db
    .from("household_invites")
    .insert({
      household_id: auth.household.id,
      token_hash: tokenHash,
      can_add,
      expires_at: expiresAt,
      created_by: auth.userId,
    })
    .select("id, expires_at, can_add")
    .single();
  if (error) throw new Error(error.message);
  const row = data as { id: string; expires_at: string; can_add: boolean };
  return {
    entityType: "household_invite",
    entityId: row.id,
    result: {
      invite_url: `${appBaseUrl()}/convite/${token}`,
      expires_at: row.expires_at,
      can_add: row.can_add,
    },
  };
};

/** POST /api/households/accept — entra na casa do convite. */
export const acceptHouseholdInvite: Handler = async (auth, body) => {
  const { token } = acceptInviteSchema.parse(body ?? {});
  const tokenHash = createHash("sha256").update(token, "utf8").digest("hex");
  const { data, error } = await auth.db.rpc("accept_invite", { p_token_hash: tokenHash });
  if (error) throw new Error(error.message);
  const row = ((data ?? []) as { household_id: string; can_add: boolean }[])[0];
  if (!row) throw new Error("Convite inválido.");
  const { data: house, error: e2 } = await auth.db
    .from("households")
    .select("id, name")
    .eq("id", row.household_id)
    .single();
  if (e2 || !house) throw new Error(e2?.message ?? "Casa não encontrada.");
  return {
    entityType: "household",
    entityId: row.household_id,
    result: { household_id: row.household_id, name: (house as { name: string }).name, can_add: row.can_add },
  };
};

/** GET /api/households/members — membros da casa, com e-mail (via profiles). */
export async function listHouseholdMembers(authHeader: string | null): Promise<AuditedResult> {
  let auth: Authed;
  try {
    auth = await authenticate(authHeader);
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 401;
    return { status, json: { error: err instanceof Error ? err.message : "Não autenticado." } };
  }
  try {
    const { data: members, error } = await auth.db
      .from("household_members")
      .select("user_id, role, can_add, created_at")
      .eq("household_id", auth.household.id)
      .order("created_at", { ascending: true });
    if (error) throw new Error(error.message);
    const rows = (members ?? []) as { user_id: string; role: string; can_add: boolean; created_at: string }[];
    const ids = rows.map((r) => r.user_id);
    const { data: profiles, error: e2 } = await auth.db.from("profiles").select("id, email").in("id", ids);
    if (e2) throw new Error(e2.message);
    const emailById = new Map(((profiles ?? []) as { id: string; email: string }[]).map((p) => [p.id, p.email]));
    return {
      status: 200,
      json: {
        members: rows.map((r) => ({
          user_id: r.user_id,
          email: emailById.get(r.user_id) ?? "",
          role: r.role,
          can_add: r.can_add,
          created_at: r.created_at,
        })),
      },
    };
  } catch (err) {
    return { status: 400, json: { error: err instanceof Error ? err.message : "Erro interno." } };
  }
}

/** PATCH /api/households/members — só o dono; muda can_add (nunca do owner). */
export const updateHouseholdMember: Handler = async (auth, body) => {
  requireHouseholdOwner(auth);
  const { user_id, can_add } = updateMemberSchema.parse(body ?? {});
  const { data: target, error: e1 } = await auth.db
    .from("household_members")
    .select("user_id, role")
    .eq("household_id", auth.household.id)
    .eq("user_id", user_id)
    .single();
  if (e1 || !target) throw httpError(404, "Membro não encontrado nesta casa.");
  if ((target as { role: string }).role === "owner") {
    throw httpError(400, "A permissão do dono não pode ser alterada.");
  }
  const { data, error } = await auth.db
    .from("household_members")
    .update({ can_add })
    .eq("household_id", auth.household.id)
    .eq("user_id", user_id)
    .select("user_id, role, can_add")
    .single();
  if (error) throw new Error(error.message);
  return { entityType: "household_member", entityId: user_id, result: data };
};

/** DELETE /api/households/members — só o dono; remove o membro (nunca o owner) e corta o vínculo do bot dele. */
export const removeHouseholdMember: Handler = async (auth, body) => {
  requireHouseholdOwner(auth);
  const { user_id } = removeMemberSchema.parse(body ?? {});
  const { data: target, error: e1 } = await auth.db
    .from("household_members")
    .select("user_id, role")
    .eq("household_id", auth.household.id)
    .eq("user_id", user_id)
    .single();
  if (e1 || !target) throw httpError(404, "Membro não encontrado nesta casa.");
  if ((target as { role: string }).role === "owner") {
    throw httpError(400, "O dono não pode ser removido da casa.");
  }
  const { error } = await auth.db
    .from("household_members")
    .delete()
    .eq("household_id", auth.household.id)
    .eq("user_id", user_id);
  if (error) throw new Error(error.message);
  // Corta o vínculo do bot do membro removido: sem casa, o webhook não
  // deve mais agir em nome dele.
  await auth.db.from("telegram_links").delete().eq("user_id", user_id);
  return { entityType: "household_member", entityId: user_id, result: { removed: user_id } };
};

/**
 * POST /api/telegram/link-code — gera o código de vínculo do Telegram.
 * O front envia o refresh token de uma sessão PRÓPRIA do bot (v1.14.0),
 * criada no app com a senha do usuário num cliente efêmero — nunca o
 * token da sessão do app, que morria a cada renovação do app. O servidor
 * cifra com BOT_LINK_SECRET e grava em telegram_link_codes (só o código
 * volta). O refresh token NUNCA é devolvido, logado ou gravado em claro.
 * NÃO validamos o token com refreshSession aqui de propósito: isso
 * rodaria a rotação do token e derrubaria a sessão do bot. A confiança
 * vem do JWT da chamada (só o dono da sessão gera o código) e do código
 * em si, que só quem está logado vê.
 */
export async function createTelegramLinkCode(
  authHeader: string | null,
  body: Record<string, unknown>
): Promise<AuditedResult> {
  let auth: Authed;
  try {
    auth = await authenticate(authHeader);
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 401;
    return { status, json: { error: err instanceof Error ? err.message : "Não autenticado." } };
  }
  try {
    const { refresh_token } = linkCodeSchema.parse(body ?? {});
    const secret = botLinkSecret();
    const encrypted = encryptRefreshToken(secret, refresh_token);
    const expiresAt = new Date(Date.now() + LINK_CODE_EXPIRY_MINUTES * 60_000).toISOString();
    let code = "";
    let inserted = false;
    for (let attempt = 0; attempt < 5 && !inserted; attempt++) {
      code = generateLinkCode();
      const { error } = await auth.db
        .from("telegram_link_codes")
        .insert({ code, user_id: auth.userId, refresh_token_enc: encrypted, expires_at: expiresAt });
      if (!error) inserted = true;
      else if (!String(error.message).includes("duplicate")) throw new Error(error.message);
    }
    if (!inserted) throw new Error("Não consegui gerar o código. Tente novamente.");
    return { status: 200, json: { code, expires_at: expiresAt } };
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 400;
    return { status, json: { error: err instanceof Error ? err.message : "Erro interno." } };
  }
}

/** Dados do convite para a página /convite/[token] (sem login). O token é o segredo. */
export async function getInviteInfo(token: string): Promise<AuditedResult> {
  requireNoServiceRole();
  try {
    const tokenHash = createHash("sha256").update(token, "utf8").digest("hex");
    const { data, error } = await anonClient().rpc("get_invite_info", { p_token_hash: tokenHash });
    if (error) throw new Error(error.message);
    const row = ((data ?? []) as {
      household_id: string;
      household_name: string;
      owner_email: string;
      can_add: boolean;
      expires_at: string;
      is_used: boolean;
    }[])[0];
    if (!row) return { status: 404, json: { error: "Convite inválido." } };
    return { status: 200, json: row };
  } catch (err) {
    return { status: 400, json: { error: err instanceof Error ? err.message : "Erro interno." } };
  }
}

// --- Vínculo do bot no banco (webhook v1.4) --------------------------------
// O webhook não tem JWT antes de saber quem é o chat: resolve o vínculo
// pela função SECURITY DEFINER get_telegram_link_by_chat (anon) e só
// depois renova o JWT. O valor devolvido é o refresh token CIFRADO —
// inútil sem BOT_LINK_SECRET, que só existe no servidor.

export interface TelegramLink {
  userId: string;
  refreshTokenEnc: string;
}

export async function fetchTelegramLinkByChat(chatId: number): Promise<TelegramLink | null> {
  requireNoServiceRole();
  const { data, error } = await anonClient().rpc("get_telegram_link_by_chat", { p_chat_id: chatId });
  if (error) throw new Error(error.message);
  const row = ((data ?? []) as { user_id: string; refresh_token_enc: string }[])[0];
  return row ? { userId: row.user_id, refreshTokenEnc: row.refresh_token_enc } : null;
}

export async function consumeTelegramLinkCode(code: string): Promise<TelegramLink> {
  requireNoServiceRole();
  const { data, error } = await anonClient().rpc("consume_link_code", { p_code: code });
  if (error) throw new Error("Código inválido ou expirado.");
  const row = ((data ?? []) as { user_id: string; refresh_token_enc: string }[])[0];
  if (!row) throw new Error("Código inválido ou expirado.");
  return { userId: row.user_id, refreshTokenEnc: row.refresh_token_enc };
}

// --- Lock distribuído de renovação do vínculo (v1.7.1, migração 0009) --------
// POR QUE: o Supabase rotaciona o refresh token a cada refreshSession e
// tem detecção de reuso. O webhook é serverless (várias instâncias em
// paralelo, cada uma com seu cache em memória): sem lock, duas
// instâncias renovando com o mesmo token antigo revogam a família
// inteira e o vínculo quebra para sempre (2026-12-07). O claim atômico
// garante que só uma instância renova por vez; o complete persiste o
// token novo sem depender de JWT nem de RLS (SECURITY DEFINER).
// As funções lançam o erro original do PostgREST (com .code) para o
// chamador detectar "função ausente" (0009 ainda não aplicada).
export interface RefreshLockClaim {
  acquired: boolean;
  refreshTokenEnc: string | null;
  lockId: string | null;
}

export async function claimTelegramRefreshLock(
  chatId: number,
  lockSeconds = 60
): Promise<RefreshLockClaim> {
  requireNoServiceRole();
  const { data, error } = await anonClient().rpc("claim_telegram_refresh_lock", {
    p_chat_id: chatId,
    p_lock_seconds: lockSeconds,
  });
  if (error) throw error;
  const row = (Array.isArray(data) ? data[0] : data) as {
    acquired?: boolean;
    refresh_token_enc?: string | null;
    lock_id?: string | null;
  } | null | undefined;
  return {
    acquired: row?.acquired === true,
    refreshTokenEnc: row?.refresh_token_enc ?? null,
    lockId: row?.lock_id ?? null,
  };
}

export async function completeTelegramRefresh(
  chatId: number,
  lockId: string,
  refreshTokenEnc: string
): Promise<boolean> {
  requireNoServiceRole();
  const { data, error } = await anonClient().rpc("complete_telegram_refresh", {
    p_chat_id: chatId,
    p_lock_id: lockId,
    p_refresh_token_enc: refreshTokenEnc,
  });
  if (error) throw error;
  return data === true || (Array.isArray(data) && data[0] === true);
}

export async function releaseTelegramRefreshLock(chatId: number, lockId: string): Promise<boolean> {
  requireNoServiceRole();
  const { data, error } = await anonClient().rpc("release_telegram_refresh_lock", {
    p_chat_id: chatId,
    p_lock_id: lockId,
  });
  if (error) throw error;
  return data === true || (Array.isArray(data) && data[0] === true);
}

// --- Pluggy (v1.32.0: conexão de banco via Meu Pluggy, só leitura) ---------
//
// As credenciais (PLUGGY_CLIENT_ID / PLUGGY_CLIENT_SECRET) vivem SÓ no
// servidor (variáveis da Vercel) e nunca vão ao cliente, ao log ou à
// auditoria. O clientUserId do connect token é o id do usuário
// autenticado — nunca aceito do corpo da requisição.
// O connect token vale 30 minutos; o SDK renova a API key (2h) sozinho.

/** Lê as credenciais da Pluggy; falha fechada com erro claro sem elas. */
function pluggyCredentials(): { clientId: string; clientSecret: string } {
  const clientId = process.env.PLUGGY_CLIENT_ID ?? "";
  const clientSecret = process.env.PLUGGY_CLIENT_SECRET ?? "";
  if (!clientId || !clientSecret) {
    throw httpError(
      503,
      "Integração com a Pluggy não configurada no servidor (faltam PLUGGY_CLIENT_ID / PLUGGY_CLIENT_SECRET)."
    );
  }
  return { clientId, clientSecret };
}

function pluggyClient(clientId: string, clientSecret: string): PluggyClient {
  return new PluggyClient({ clientId, clientSecret });
}

/**
 * POST /api/pluggy/connect-token — gera um connect token para o widget.
 * O token é criado para o usuário autenticado (clientUserId = auth.userId).
 * A checagem das credenciais acontece no handler (antes de qualquer
 * chamada ao SDK), então o servidor falha fechado sem elas mesmo com o
 * cliente mockado. A fábrica do cliente é injetável para teste.
 */
export function makeCreatePluggyConnectToken(
  createClient: (clientId: string, clientSecret: string) => PluggyClient = pluggyClient
): Handler {
  return async (auth) => {
    const { clientId, clientSecret } = pluggyCredentials();
    const pluggy = createClient(clientId, clientSecret);
    const { accessToken } = await pluggy.createConnectToken(undefined, {
      clientUserId: auth.userId,
    });
    return { entityType: "pluggy_item", entityId: null, result: { accessToken } };
  };
}
export const createPluggyConnectToken = makeCreatePluggyConnectToken();

export const savePluggyItemSchema = z.object({
  itemId: z.string().min(1),
  institutionName: z.string().min(1).max(200).optional(),
});

/**
 * POST /api/pluggy/items — persiste o itemId no onSuccess do widget.
 * O GET /v2/items não existe para contas do Meu Pluggy, então guardar o
 * itemId aqui é obrigatório — sem ele a conexão se perde. Upsert por
 * (user_id, item_id): reconectar atualiza em vez de duplicar.
 * Após gravar, busca o item na Pluggy para preencher o nome da
 * instituição e o vencimento da autorização (consent_expires_at);
 * se essa leitura falhar, grava sem eles e NÃO quebra a conexão.
 * Só inclui no upsert os campos que tem valor — para não apagar um nome
 * ou vencimento já conhecido quando a leitura da Pluggy falha.
 */
export function makeSavePluggyItem(
  createClient: (clientId: string, clientSecret: string) => PluggyClient = pluggyClient
): Handler {
  return async (auth, body) => {
    const { itemId, institutionName } = savePluggyItemSchema.parse(body ?? {});
    const { db, household, userId } = auth;
    const { clientId, clientSecret } = pluggyCredentials();
    let name: string | null = institutionName ?? null;
    let consentExpiresAt: string | null = null;
    try {
      const item = await createClient(clientId, clientSecret).fetchItem(itemId);
      name = item.connector?.name ?? name;
      consentExpiresAt = item.consentExpiresAt
        ? new Date(item.consentExpiresAt).toISOString()
        : null;
    } catch (err) {
      console.warn(
        "[pluggy] não consegui ler o item na Pluggy (salvo sem nome/vencimento):",
        err instanceof Error ? err.message : err
      );
    }
    const row: Record<string, unknown> = {
      user_id: userId,
      household_id: household.id,
      item_id: itemId,
      status: "active",
    };
    if (name) row.institution_name = name;
    if (consentExpiresAt) row.consent_expires_at = consentExpiresAt;
    const { data, error } = await db
      .from("pluggy_items")
      .upsert(row, { onConflict: "user_id,item_id" })
      .select("id")
      .single();
    if (error) throw httpError(400, "Não consegui salvar a conexão com o banco.");
    return {
      entityType: "pluggy_item",
      entityId: (data as { id?: string } | null)?.id ?? null,
      result: { ok: true, itemId, institutionName: name, consentExpiresAt },
    };
  };
}
export const savePluggyItem = makeSavePluggyItem();

/** GET /api/pluggy/items — lista os itens conectados do usuário. */
export const listPluggyItems: Handler = async (auth) => {
  const { data, error } = await auth.db
    .from("pluggy_items")
    .select("id,item_id,institution_name,status,consent_expires_at,last_synced_at,created_at")
    .eq("user_id", auth.userId)
    .order("created_at", { ascending: false });
  if (error) throw httpError(400, "Não consegui listar as conexões com o banco.");
  return { entityType: "pluggy_item", entityId: null, result: { items: data ?? [] } };
};

/** GET /api/pluggy/accounts — lista as contas sincronizadas do usuário. */
export const listPluggyAccounts: Handler = async (auth) => {
  const { data, error } = await auth.db
    .from("pluggy_accounts")
    .select("id,item_id,account_id,name,type,subtype,balance,currency,updated_at")
    .eq("user_id", auth.userId)
    .order("name", { ascending: true });
  if (error) throw httpError(400, "Não consegui listar as contas do banco.");
  return { entityType: "pluggy_item", entityId: null, result: { accounts: data ?? [] } };
};

/**
 * GET /api/pluggy/balances — saldos do banco para o bot (v1.33.2):
 * contas sincronizadas + vencimento da autorização do item ativo.
 * Leitura determinística, sem IA. Só o dono do item vê as próprias
 * contas (filtro por user_id, mesmo da listPluggyAccounts).
 */
export const getPluggyBalances: Handler = async (auth) => {
  const [acc, items] = await Promise.all([
    auth.db
      .from("pluggy_accounts")
      .select("id,item_id,account_id,name,type,subtype,balance,currency,updated_at")
      .eq("user_id", auth.userId)
      .order("name", { ascending: true }),
    auth.db
      .from("pluggy_items")
      .select("item_id,institution_name,status,consent_expires_at")
      .eq("user_id", auth.userId)
      .eq("status", "active")
      .order("created_at", { ascending: false })
      .limit(1),
  ]);
  if (acc.error) throw httpError(400, "Não consegui listar as contas do banco.");
  if (items.error) throw httpError(400, "Não consegui listar as conexões com o banco.");
  const item = (items.data ?? [])[0] as
    | { item_id: string; institution_name: string | null; status: string; consent_expires_at: string | null }
    | undefined;
  return {
    entityType: "pluggy_item",
    entityId: null,
    result: {
      accounts: acc.data ?? [],
      consentExpiresAt: item?.consent_expires_at ?? null,
      institutionName: item?.institution_name ?? null,
    },
  };
};

export const deletePluggyItemSchema = z.object({
  itemId: z.string().min(1),
});

/**
 * DELETE /api/pluggy/items — remove o itemId da nossa tabela. Isso NÃO
 * revoga a autorização na Pluggy: a revogação é no Meu Pluggy / app do
 * banco (o texto do botão no app avisa).
 */
export const deletePluggyItem: Handler = async (auth, body) => {
  const { itemId } = deletePluggyItemSchema.parse(body ?? {});
  const { error } = await auth.db
    .from("pluggy_items")
    .delete()
    .eq("user_id", auth.userId)
    .eq("item_id", itemId);
  if (error) throw httpError(400, "Não consegui remover a conexão com o banco.");
  return { entityType: "pluggy_item", entityId: null, result: { ok: true, itemId } };
};
