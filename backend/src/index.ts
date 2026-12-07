/**
 * Backend Express (modo local) — adaptador fino sobre o núcleo
 * compartilhado em src/lib/server/backend.ts.
 *
 * TODA a lógica (autenticação JWT, RLS via mesmo JWT, auditoria,
 * validação zod, teto de ai_usage) vive no núcleo; aqui só existe o
 * transporte HTTP do Express. Mude o núcleo e os dois modos (Express
 * local e rotas Next.js na Vercel) mudam juntos.
 *
 * Fluxo desde a v1.2: Bot do Telegram / MCP opcional -> este servidor,
 * com o JWT do usuário -> Supabase PostgREST (mesmo JWT) -> RLS.
 * Desde a v1.3 o padrão é o back-end serverless na Vercel (rotas
 * src/app/api/*); este servidor existe para validação local.
 *
 * SEGURANÇA: fail-closed na inicialização — recusa iniciar se
 * SUPABASE_SERVICE_ROLE_KEY estiver definida ou se SUPABASE_URL /
 * SUPABASE_ANON_KEY faltarem. Nunca usamos service_role.
 */
import express, { type NextFunction, type Request, type Response } from "express";
import {
  addGoal,
  addTransaction,
  deleteBudget,
  deleteGoal,
  deleteTransaction,
  getAiUsageTotals,
  getMonthData,
  health,
  logAiUsage,
  runAudited,
  setBudget,
  updateGoal,
  updateTransaction,
  type Handler,
} from "../../src/lib/server/backend.js";const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
const PORT = Number(process.env.PORT ?? "3002");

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

const app = express();
app.use(express.json({ limit: "1mb" }));

app.get("/health", (_req, res) => {
  res.json(health());
});

function audited(tool: string, handler: Handler) {
  return async (req: Request, res: Response) => {
    const result = await runAudited(
      tool,
      req.headers.authorization ?? null,
      (req.body ?? {}) as Record<string, unknown>,
      req.params as Record<string, string>,
      handler
    );
    res.status(result.status).json(result.json);
  };
}

// GET /api/ai-usage?month=YYYY-MM — leitura autenticada; não gera auditoria.
app.get("/api/ai-usage", async (req, res) => {
  const result = await getAiUsageTotals(
    req.headers.authorization ?? null,
    typeof req.query.month === "string" ? req.query.month : undefined
  );
  res.status(result.status).json(result.json);
});

app.post("/api/ai-usage", audited("ai_usage_log", logAiUsage));
app.post("/api/month-data", audited("get_month_data", getMonthData));
app.post("/api/transactions", audited("add_transaction", addTransaction));
app.delete("/api/transactions/:id", audited("delete_transaction", deleteTransaction));
app.patch("/api/transactions/:id", audited("update_transaction", updateTransaction));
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
  console.log("Núcleo compartilhado com as rotas Next.js (src/lib/server/backend.ts). Auth: Bearer <JWT do usuário>. Sem service_role.");
});
