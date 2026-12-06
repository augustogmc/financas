/**
 * Servidor MCP do Gerenciamento Financeiro — Streamable HTTP.
 *
 * ADAPTADOR OPCIONAL desde a v1.2: o MCP está fora do caminho crítico.
 * O bot do Telegram e o frontend usam o back-end direto; este servidor
 * existe só para clientes de IA compatíveis com o protocolo MCP
 * (ex.: Claude Desktop) plugarem sem integração customizada.
 *
 * Fluxo quando usado (v1.1, mantido):
 *   IA -> MCP (POST /mcp, JWT do usuário) -> Backend (HTTP, mesmo JWT)
 *        -> Supabase PostgREST (mesmo JWT) -> Postgres com RLS
 *
 * O MCP NÃO toca mais as tabelas de dados diretamente. Ele só:
 *   1. valida o JWT com supabase.auth.getUser(token) (401 sem token válido);
 *   2. repassa o MESMO JWT ao backend (BACKEND_URL) em cada ferramenta;
 *   3. devolve ao cliente MCP o que o backend respondeu.
 * Toda a regra de negócio, o RLS e a AUDITORIA vivem no backend:
 * cada chamada autenticada do backend grava uma linha em audit_logs
 * (inclusive falhas). O MCP não grava auditoria — para não haver
 * duas fontes de verdade, o backend é a única origem do log.
 *
 * SEGURANÇA:
 * - A IA cliente NUNCA recebe acesso direto ao Supabase nem ao backend.
 *   Ela só chama estas 8 ferramentas, por HTTP, neste servidor.
 * - NUNCA usamos service_role, senha do Postgres ou qualquer credencial
 *   de banco aqui. Se SUPABASE_SERVICE_ROLE_KEY estiver definida no
 *   ambiente, o servidor recusa iniciar (fail-closed).
 * - O servidor é stateless (sem sessão MCP persistente): cada POST /mcp
 *   cria um transporte novo. Funciona em serverless e atrás de proxy.
 *
 * Protocolo MCP negociado: 2025-06-18 (com fallback 2025-03-26),
 * via @modelcontextprotocol/sdk.
 */
import express, { type NextFunction, type Request, type Response } from "express";
import { createClient } from "@supabase/supabase-js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

// ---------------------------------------------------------------------------
// Configuração — só placeholders em .env.example, nunca chaves reais no repo.
// ---------------------------------------------------------------------------
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
const BACKEND_URL = (process.env.BACKEND_URL ?? "http://localhost:3002").replace(/\/$/, "");
const PORT = Number(process.env.PORT ?? "3001");

if (process.env.SUPABASE_SERVICE_ROLE_KEY) {
  console.error(
    "ERRO DE SEGURANÇA: SUPABASE_SERVICE_ROLE_KEY está definida. " +
      "Este servidor nunca deve usar service_role (ela contorna o RLS). " +
      "Remova a variável e reinicie."
  );
  process.exit(1);
}
if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
  console.error("Defina SUPABASE_URL e SUPABASE_ANON_KEY no ambiente (ver .env.example).");
  process.exit(1);
}

// Cliente "público" (anon) — usado SÓ para validar o JWT do usuário.
// Nenhuma consulta de dados passa por ele.
const anonClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const MONTH_RE = /^\d{4}-\d{2}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function currentMonth(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

interface Authed {
  userId: string;
  token: string;
}

async function authenticate(req: Request): Promise<Authed> {
  const header = req.headers.authorization ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token) throw Object.assign(new Error("Falta o header Authorization: Bearer <JWT do Supabase>."), { status: 401 });
  const { data, error } = await anonClient.auth.getUser(token);
  if (error || !data.user) {
    throw Object.assign(new Error("JWT inválido ou expirado. Faça login novamente no frontend e use o token da sessão."), { status: 401 });
  }
  return { userId: data.user.id, token };
}

// --- Chamada ao backend ----------------------------------------------------
// O backend é a única origem de dados e de auditoria. O MCP repassa o
// JWT do usuário sem alterá-lo, para o backend validar e o RLS valer.
async function callBackend(auth: Authed, path: string, method: "GET" | "POST" | "PATCH" | "DELETE", body?: unknown): Promise<unknown> {
  let res: globalThis.Response;
  try {
    res = await fetch(`${BACKEND_URL}${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${auth.token}`,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (err) {
    throw new Error(`Backend indisponível em ${BACKEND_URL}: ${(err as Error).message}`);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { error?: string }).error ?? `Backend respondeu HTTP ${res.status}.`);
  }
  return data;
}

// ---------------------------------------------------------------------------
// Ferramentas — mesmos nomes e mesmos esquemas de entrada da v1.0.
// Só mudou o destino: antes Supabase direto, agora o backend (auditável).
// ---------------------------------------------------------------------------
function buildServer(auth: Authed): McpServer {
  const server = new McpServer({ name: "financas-mcp", version: "1.1.0" });
  const text = (value: unknown) => ({
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  });

  server.registerTool(
    "get_month_data",
    {
      description:
        "Retorna lançamentos, totais do mês, saldo geral, orçamentos por categoria (com o gasto do mês) e metas de economia. Só vê os dados do usuário autenticado. A chamada é registrada em audit_logs pelo backend.",
      inputSchema: { month: z.string().regex(MONTH_RE, "Use YYYY-MM, exemplo: 2026-12").optional().describe("Mês no formato YYYY-MM. Padrão: mês atual.") },
    },
    async ({ month }) => text(await callBackend(auth, "/api/month-data", "POST", { month: month ?? currentMonth() }))
  );

  server.registerTool(
    "add_transaction",
    {
      description: "Adiciona um lançamento de receita ou despesa do usuário autenticado. A chamada é registrada em audit_logs pelo backend.",
      inputSchema: {
        type: z.enum(["receita", "despesa"]),
        description: z.string().min(1),
        amount: z.number().positive("amount deve ser maior que zero"),
        category: z.string().min(1),
        date: z.string().regex(DATE_RE, "Use YYYY-MM-DD"),
      },
    },
    async (input) => text(await callBackend(auth, "/api/transactions", "POST", input))
  );

  server.registerTool(
    "delete_transaction",
    {
      description: "Apaga um lançamento pelo id. Só apaga se for do usuário autenticado. A chamada é registrada em audit_logs pelo backend.",
      inputSchema: { id: z.string().uuid() },
    },
    async ({ id }) => text(await callBackend(auth, `/api/transactions/${id}`, "DELETE"))
  );

  server.registerTool(
    "set_budget",
    {
      description: "Define (ou atualiza) o limite mensal de gasto de uma categoria. A chamada é registrada em audit_logs pelo backend.",
      inputSchema: {
        category: z.string().min(1),
        monthly_limit: z.number().positive(),
        month: z.string().regex(MONTH_RE, "Use YYYY-MM").optional().describe("Padrão: mês atual."),
      },
    },
    async (input) => text(await callBackend(auth, "/api/budgets", "POST", input))
  );

  server.registerTool(
    "delete_budget",
    {
      description: "Remove o limite mensal de uma categoria. A chamada é registrada em audit_logs pelo backend.",
      inputSchema: { id: z.string().uuid() },
    },
    async ({ id }) => text(await callBackend(auth, `/api/budgets/${id}`, "DELETE"))
  );

  server.registerTool(
    "add_goal",
    {
      description: "Cria uma meta de economia com valor alvo e prazo opcional. A chamada é registrada em audit_logs pelo backend.",
      inputSchema: {
        title: z.string().min(1),
        target_amount: z.number().positive(),
        deadline: z.string().regex(DATE_RE, "Use YYYY-MM-DD").optional(),
      },
    },
    async (input) => text(await callBackend(auth, "/api/goals", "POST", input))
  );

  server.registerTool(
    "update_goal",
    {
      description:
        "Registra um aporte (amount positivo) ou retirada (amount negativo) numa meta. O guardado nunca fica abaixo de zero. A chamada é registrada em audit_logs pelo backend.",
      inputSchema: { id: z.string().uuid(), amount: z.number().describe("Positivo para guardar, negativo para retirar.") },
    },
    async ({ id, amount }) => text(await callBackend(auth, `/api/goals/${id}`, "PATCH", { amount }))
  );

  server.registerTool(
    "delete_goal",
    {
      description: "Apaga uma meta de economia pelo id. A chamada é registrada em audit_logs pelo backend.",
      inputSchema: { id: z.string().uuid() },
    },
    async ({ id }) => text(await callBackend(auth, `/api/goals/${id}`, "DELETE"))
  );

  return server;
}

// ---------------------------------------------------------------------------
// HTTP — Streamable HTTP (POST /mcp). GET /mcp não é suportado (sem SSE).
// ---------------------------------------------------------------------------
const app = express();
app.use(express.json({ limit: "1mb" }));

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "financas-mcp", version: "1.1.0", protocol: "2025-06-18", backend: BACKEND_URL });
});

app.get("/mcp", (_req, res) => {
  res.status(405).json({ error: "Use POST /mcp (Streamable HTTP). Este servidor não oferece SSE em GET." });
});

app.post("/mcp", async (req: Request, res: Response) => {
  let auth: Authed;
  try {
    auth = await authenticate(req);
  } catch (err) {
    const status = (err as { status?: number }).status ?? 401;
    res.status(status).json({ error: (err as Error).message });
    return;
  }
  // Stateless: um transporte novo por requisição; nada de sessão em memória.
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  const server = buildServer(auth);
  res.on("close", () => { void transport.close(); void server.close(); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("Erro MCP:", err);
    if (!res.headersSent) res.status(500).json({ error: "Erro interno no servidor MCP." });
  }
});

// Erros de JSON inválido etc.
app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  console.error(err);
  res.status(500).json({ error: "Erro interno." });
});

app.listen(PORT, () => {
  console.log(`financas-mcp ouvindo em http://localhost:${PORT}/mcp`);
  console.log(`Backend: ${BACKEND_URL} (toda ação MCP passa por ele e é auditada)`);
  console.log("Auth: Authorization: Bearer <JWT do usuário no Supabase Auth>. Sem service_role.");
});
