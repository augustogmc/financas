/**
 * Backend do Gerenciamento Financeiro — camada entre os clientes e o Supabase.
 *
 * Fluxo desde a v1.2 (simplificação aprovada pelo Augusto — MCP fora do
 * caminho crítico):
 *   Bot do Telegram / Frontend -> Backend (este servidor, JWT do usuário)
 *        -> Supabase PostgREST (mesmo JWT) -> Postgres com RLS
 *   O servidor MCP (mcp-server/) continua no repo como ADAPTADOR OPCIONAL
 *   para clientes de IA compatíveis com o protocolo MCP: ele só chama
 *   estes mesmos endpoints, repassando o JWT. Nada no caminho crítico
 *   depende dele.
 *
 * SEGURANÇA:
 * - O backend valida o JWT com supabase.auth.getUser(token) e, para cada
 *   consulta, cria um cliente Supabase com esse MESMO token. O Postgres
 *   aplica o RLS com auth.uid() = id do usuário. Cada operação filtra
 *   explicitamente por user_id ALÉM do RLS.
 * - NUNCA usamos service_role, senha do Postgres ou conexão direta ao
 *   banco. Se SUPABASE_SERVICE_ROLE_KEY estiver definida, o servidor
 *   recusa iniciar (fail-closed).
 * - O frontend NÃO usa este backend: ele continua falando direto com o
 *   Supabase (anon + JWT). Este backend existe para as ações do bot do
 *   Telegram (e, opcionalmente, do MCP).
 *
 * AUDITORIA:
 * - Cada chamada autenticada grava UMA linha em public.audit_logs,
 *   inclusive quando a operação falha (status='error'). A linha é
 *   gravada com o mesmo JWT do usuário, então o RLS da tabela de
 *   auditoria vale (só o próprio usuário pode inserir/ver as suas).
 * - Chamadas sem JWT válido (401) não gravam linha: não há usuário a
 *   quem atribuir a ação. Ficam só no log do servidor.
 * - `arguments` nunca contém segredos: sanitizeArgs() remove campos
 *   com nome de token/senha/chave antes de gravar.
 * - audit_logs é append-only: a migração 0002 não cria políticas de
 *   update/delete, então nem o dono consegue alterar/apagar o log.
 *
 * MEDIÇÃO DE CUSTO DE IA (v1.2):
 * - POST /api/ai-usage grava UMA linha em public.ai_usage por chamada ao
 *   Gemini feita em nome do usuário (origem ex.: 'telegram-bot'), com
 *   modelo, tokens de entrada/saída e custo ESTIMADO em USD. O custo é
 *   estimado pelo chamador (tokens x preço do modelo); o backend valida
 *   com zod e soma o que recebe. ai_usage é append-only, igual a
 *   audit_logs (migração 0003).
 * - Antes de gravar, o POST recusa com 429 se o custo total do usuário
 *   no mês corrente já atingiu AI_MONTHLY_CAP_USD (env, padrão 1.00).
 *   A cota gratuita do Gemini é por projeto, compartilhada por todos os
 *   usuários — o teto por usuário existe para um usuário não esgotar a
 *   cota de todo mundo.
 * - GET /api/ai-usage?month=YYYY-MM devolve os totais do mês do usuário
 *   (chamadas, tokens_in, tokens_out, cost_usd). Leituras não geram
 *   linha de auditoria.
 */
import express, { type NextFunction, type Request, type Response } from "express";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
const PORT = Number(process.env.PORT ?? "3002");
// Teto mensal de custo de IA por usuário, em USD. O chamador (bot)
// estima o custo de cada chamada ao Gemini; quando o total do mês do
// usuário já atingiu o teto, POST /api/ai-usage recusa com 429.
const AI_MONTHLY_CAP_USD = Number(process.env.AI_MONTHLY_CAP_USD ?? "1.00");

if (process.env.SUPABASE_SERVICE_ROLE_KEY) {
  console.error(
    "ERRO DE SEGURANÇA: SUPABASE_SERVICE_ROLE_KEY está definida. " +
      "Este backend nunca deve usar service_role (ela contorna o RLS). " +
      "Remova a variável e reinicie."
  );
  process.exit(1);
}
if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
  console.error("Defina SUPABASE_URL e SUPABASE_ANON_KEY no ambiente (ver .env.example).");
  process.exit(1);
}

const anonClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const MONTH_RE = /^\d{4}-\d{2}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function currentMonth(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}
function monthRange(month: string): { start: string; end: string } {
  const [y, m] = month.split("-").map(Number);
  const start = `${month}-01`;
  const lastDay = new Date(y, m, 0).getDate();
  return { start, end: `${month}-${String(lastDay).padStart(2, "0")}` };
}

interface Authed {
  userId: string;
  db: SupabaseClient;
}

async function authenticate(req: Request): Promise<Authed> {
  const header = req.headers.authorization ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token) throw Object.assign(new Error("Falta o header Authorization: Bearer <JWT do Supabase>."), { status: 401 });
  const { data, error } = await anonClient.auth.getUser(token);
  if (error || !data.user) {
    throw Object.assign(new Error("JWT inválido ou expirado."), { status: 401 });
  }
  const db = createClient(SUPABASE_URL as string, SUPABASE_ANON_KEY as string, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
  return { userId: data.user.id, db };
}

// --- Auditoria ------------------------------------------------------------
// Redact: remove qualquer campo cujo nome pareça segredo, em qualquer nível.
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

interface AuditInput {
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
    // A auditoria falhou, mas a operação já aconteceu (ou falhou por
    // outro motivo). Não esconder: logar no servidor para investigação.
    console.error("Falha ao gravar audit_logs:", error.message, "| tool:", a.tool, "| user:", userId);
  }
}

// --- Validação (zod, mesmos limites do MCP) -------------------------------
const monthDataSchema = z.object({ month: z.string().regex(MONTH_RE).optional() });
const addTransactionSchema = z.object({
  type: z.enum(["receita", "despesa"]),
  description: z.string().min(1),
  amount: z.number().positive(),
  category: z.string().min(1),
  date: z.string().regex(DATE_RE),
});
const setBudgetSchema = z.object({
  category: z.string().min(1),
  monthly_limit: z.number().positive(),
  month: z.string().regex(MONTH_RE).optional(),
});
const addGoalSchema = z.object({
  title: z.string().min(1),
  target_amount: z.number().positive(),
  deadline: z.string().regex(DATE_RE).optional(),
});
const updateGoalSchema = z.object({ amount: z.number() });
const uuidParamSchema = z.object({ id: z.string().regex(UUID_RE) });
const aiUsageSchema = z.object({
  source: z.string().min(1),
  model: z.string().min(1),
  tokens_in: z.number().int().min(0),
  tokens_out: z.number().int().min(0),
  cost_usd: z.number().min(0),
});
const aiUsageQuerySchema = z.object({ month: z.string().regex(MONTH_RE).optional() });

type Handler = (
  auth: Authed,
  req: Request
) => Promise<{ entityType: string; entityId: string | null; result: unknown }>;

// Cada handler executa a operação e devolve o que auditar. O wrapper
// abaixo garante que TODA chamada autenticada gere uma linha de audit,
// com status success ou error.
function audited(tool: string, handler: Handler) {
  return async (req: Request, res: Response) => {
    let auth: Authed;
    try {
      auth = await authenticate(req);
    } catch (err) {
      const status = (err as { status?: number }).status ?? 401;
      // Sem usuário autenticado não há como gravar audit_logs com RLS.
      console.error(`[${tool}] não autenticado (${status}):`, (err as Error).message);
      res.status(status).json({ error: (err as Error).message });
      return;
    }
    const args = { ...(req.body ?? {}), ...(req.params ?? {}) };
    try {
      const { entityType, entityId, result } = await handler(auth, req);
      await writeAudit(auth.db, auth.userId, { tool, entityType, entityId, args, status: "success" });
      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Erro interno.";
      const status = (err as { status?: number }).status ?? 400;
      await writeAudit(auth.db, auth.userId, {
        tool, entityType: toolEntity(tool), entityId: entityIdFromArgs(args), args, status: "error", error: message,
      });
      res.status(status).json({ error: message });
    }
  };
}

function toolEntity(tool: string): string {
  if (tool.includes("transaction")) return "transaction";
  if (tool.includes("budget")) return "budget";
  if (tool.includes("goal")) return "goal";
  return "month_data";
}
function entityIdFromArgs(args: Record<string, unknown>): string | null {
  return typeof args.id === "string" && UUID_RE.test(args.id) ? args.id : null;
}

// --- Operações (mesma lógica que o MCP tinha, agora no backend) ----------
const getMonthData: Handler = async (auth, req) => {
  const { month } = monthDataSchema.parse(req.body ?? {});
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
    ...b, spent: byCategory.get(b.category) ?? 0, over: (byCategory.get(b.category) ?? 0) > Number(b.monthly_limit),
  }));
  const saldoAcumulado = ((all.data ?? []) as { type: string; amount: number }[]).reduce(
    (s, t) => s + (t.type === "receita" ? Number(t.amount) : -Number(t.amount)), 0);
  return {
    entityType: "month_data", entityId: null,
    result: {
      month: m, transactions: tx.data ?? [], totalReceitas: receitas, totalDespesas: despesas,
      saldoMes: receitas - despesas, saldoAcumulado,
      byCategory: [...byCategory.entries()].map(([category, total]) => ({ category, total })),
      budgets, goals: gl.data ?? [],
    },
  };
};

const addTransaction: Handler = async (auth, req) => {
  const input = addTransactionSchema.parse(req.body ?? {});
  const { data, error } = await auth.db.from("transactions")
    .insert({ user_id: auth.userId, ...input }).select().single();
  if (error) throw new Error(error.message);
  return { entityType: "transaction", entityId: (data as { id: string }).id, result: data };
};

const deleteTransaction: Handler = async (auth, req) => {
  const { id } = uuidParamSchema.parse(req.params);
  const { error, count } = await auth.db.from("transactions").delete({ count: "exact" }).eq("id", id).eq("user_id", auth.userId);
  if (error) throw new Error(error.message);
  if (!count) throw Object.assign(new Error("Lançamento não encontrado ou não pertence a este usuário."), { status: 404 });
  return { entityType: "transaction", entityId: id, result: { deleted: id } };
};

const setBudget: Handler = async (auth, req) => {
  const input = setBudgetSchema.parse(req.body ?? {});
  const m = input.month ?? currentMonth();
  const { data, error } = await auth.db.from("budgets")
    .upsert({ user_id: auth.userId, category: input.category, monthly_limit: input.monthly_limit, month: m }, { onConflict: "user_id,category,month" })
    .select().single();
  if (error) throw new Error(error.message);
  return { entityType: "budget", entityId: (data as { id: string }).id, result: data };
};

const deleteBudget: Handler = async (auth, req) => {
  const { id } = uuidParamSchema.parse(req.params);
  const { error, count } = await auth.db.from("budgets").delete({ count: "exact" }).eq("id", id).eq("user_id", auth.userId);
  if (error) throw new Error(error.message);
  if (!count) throw Object.assign(new Error("Orçamento não encontrado ou não pertence a este usuário."), { status: 404 });
  return { entityType: "budget", entityId: id, result: { deleted: id } };
};

const addGoal: Handler = async (auth, req) => {
  const input = addGoalSchema.parse(req.body ?? {});
  const { data, error } = await auth.db.from("goals")
    .insert({ user_id: auth.userId, title: input.title, target_amount: input.target_amount, saved_amount: 0, deadline: input.deadline ?? null })
    .select().single();
  if (error) throw new Error(error.message);
  return { entityType: "goal", entityId: (data as { id: string }).id, result: data };
};

const updateGoal: Handler = async (auth, req) => {
  const { id } = uuidParamSchema.parse(req.params);
  const { amount } = updateGoalSchema.parse(req.body ?? {});
  const { data: goal, error: e1 } = await auth.db.from("goals").select("*").eq("id", id).eq("user_id", auth.userId).single();
  if (e1 || !goal) throw Object.assign(new Error("Meta não encontrada ou não pertence a este usuário."), { status: 404 });
  const saved = Math.max(0, Number((goal as { saved_amount: number }).saved_amount) + amount);
  const { data, error } = await auth.db.from("goals").update({ saved_amount: saved }).eq("id", id).eq("user_id", auth.userId).select().single();
  if (error) throw new Error(error.message);
  return { entityType: "goal", entityId: id, result: data };
};

const deleteGoal: Handler = async (auth, req) => {
  const { id } = uuidParamSchema.parse(req.params);
  const { error, count } = await auth.db.from("goals").delete({ count: "exact" }).eq("id", id).eq("user_id", auth.userId);
  if (error) throw new Error(error.message);
  if (!count) throw Object.assign(new Error("Meta não encontrada ou não pertence a este usuário."), { status: 404 });
  return { entityType: "goal", entityId: id, result: { deleted: id } };
};

// --- Medição de custo de IA ----------------------------------------------
// Totais de ai_usage do usuário num mês (filtro por created_at, não por
// coluna de mês — a tabela não tem coluna month).
function nextMonth(month: string): string {
  const [y, m] = month.split("-").map(Number);
  const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
  return next;
}

async function monthAiUsageTotals(db: SupabaseClient, userId: string, month: string) {
  const { data, error } = await db.from("ai_usage")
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

// POST /api/ai-usage — grava uma linha de uso de IA do usuário. Antes de
// gravar, recusa com 429 se o custo total do mês corrente já atingiu o
// teto AI_MONTHLY_CAP_USD.
const logAiUsage: Handler = async (auth, req) => {
  const input = aiUsageSchema.parse(req.body ?? {});
  const month = currentMonth();
  const totals = await monthAiUsageTotals(auth.db, auth.userId, month);
  if (totals.cost_usd >= AI_MONTHLY_CAP_USD) {
    throw Object.assign(
      new Error(`Teto mensal de custo de IA atingido (US$ ${AI_MONTHLY_CAP_USD.toFixed(2)} no mês ${month}).`),
      { status: 429 }
    );
  }
  const { data, error } = await auth.db.from("ai_usage")
    .insert({ user_id: auth.userId, ...input }).select().single();
  if (error) throw new Error(error.message);
  return { entityType: "ai_usage", entityId: (data as { id: string }).id, result: data };
};

// --- HTTP -----------------------------------------------------------------
const app = express();
app.use(express.json({ limit: "1mb" }));

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "financas-backend", version: "1.2.0", audit: "audit_logs", aiUsage: "ai_usage" });
});

// GET /api/ai-usage?month=YYYY-MM — totais de uso de IA do usuário no mês.
// Leitura autenticada; não gera linha de auditoria.
app.get("/api/ai-usage", async (req, res) => {
  let auth: Authed;
  try {
    auth = await authenticate(req);
  } catch (err) {
    const status = (err as { status?: number }).status ?? 401;
    res.status(status).json({ error: (err as Error).message });
    return;
  }
  try {
    const { month } = aiUsageQuerySchema.parse(req.query ?? {});
    const m = month ?? currentMonth();
    const totals = await monthAiUsageTotals(auth.db, auth.userId, m);
    res.json({ month: m, ...totals, cap_usd: AI_MONTHLY_CAP_USD });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Erro interno.";
    res.status(400).json({ error: message });
  }
});

app.post("/api/ai-usage", audited("ai_usage_log", logAiUsage));

app.post("/api/month-data", audited("get_month_data", getMonthData));
app.post("/api/transactions", audited("add_transaction", addTransaction));
app.delete("/api/transactions/:id", audited("delete_transaction", deleteTransaction));
app.post("/api/budgets", audited("set_budget", setBudget));
app.delete("/api/budgets/:id", audited("delete_budget", deleteBudget));
app.post("/api/goals", audited("add_goal", addGoal));
app.patch("/api/goals/:id", audited("update_goal", updateGoal));
app.delete("/api/goals/:id", audited("delete_goal", deleteGoal));

app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  console.error(err);
  res.status(500).json({ error: "Erro interno." });
});

app.listen(PORT, () => {
  console.log(`financas-backend ouvindo em http://localhost:${PORT}`);
  console.log("Origem das chamadas: bot do Telegram e, opcionalmente, o servidor MCP. Auth: Bearer <JWT do usuário>. Sem service_role.");
  console.log(`Teto mensal de custo de IA por usuário: US$ ${AI_MONTHLY_CAP_USD.toFixed(2)} (AI_MONTHLY_CAP_USD).`);
});
