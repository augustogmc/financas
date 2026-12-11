/**
 * Bot do Telegram do Gerenciamento Financeiro (v1.2).
 *
 * Fluxo (MCP fora do caminho crítico — o bot fala direto com o back-end):
 *   Telegram (texto / foto / voz)
 *     -> Gemini (extrai o gasto como JSON estruturado)
 *     -> SALVA NA HORA no back-end, com o JWT do usuário
 *     -> botões inline [Corrigir] [Desfazer] por 30 minutos (v1.8.0)
 *     -> Supabase com RLS + linha em audit_logs (gravada pelo back-end)
 *
 * Cada chamada ao Gemini é registrada em POST /api/ai-usage (modelo,
 * tokens, custo estimado), para medir o custo de IA por usuário. Antes
 * de chamar o Gemini, o bot consulta GET /api/ai-usage do mês e recusa
 * se o teto mensal foi atingido; também respeita AI_DAILY_LIMIT, contado
 * em arquivo local (src/usage.ts).
 *
 * SEGURANÇA:
 * - Só responde ao chat TELEGRAM_CHAT_ID. Qualquer outro chat recebe
 *   recusa educada e é ignorado.
 * - O vínculo com o usuário do app é feito por `npm run link`: o refresh
 *   token do Supabase fica CIFRADO em TELEGRAM_LINKED_REFRESH_TOKEN_ENC
 *   e só é decifrado em memória, em runtime. O bot renova o JWT com
 *   refreshSession a cada operação e NUNCA guarda JWT em disco.
 * - NUNCA usamos service_role. O bot só chama o back-end com o JWT do
 *   usuário; o RLS isola os dados.
 * - A chave do Gemini e o token do bot vivem em variáveis de ambiente,
 *   nunca no código e nunca no git.
 *
 * PRIVACIDADE (v1.6): igual ao webhook — texto mascarado antes da IA,
 * foto por OCR local (nunca enviada), voz transcrita e descartada,
 * extrato com extração local + texto mascarado. Nenhum byte de imagem,
 * áudio ou documento é persistido: só em memória, descartado em seguida.
 *
 * v1.6.1: extrato COLADO como texto também importa (detector em
 * statement.ts — 3+ linhas com data + valor desviam para a importação);
 * erro transitório do Gemini (503/overloaded/429) ganha UMA tentativa
 * extra no gasto único e no extrato.
 */
import TelegramBot from "node-telegram-bot-api";
import { GoogleGenAI } from "@google/genai";
import { createClient } from "@supabase/supabase-js";
import { anonymizeText, buildExpenseContents } from "./anonymize.js";
import {
  deleteAccountRequestText,
  detectDeleteAccountRequest,
  detectQuery,
  detectSmallTalk,
  detectSplitRequest,
  formatQueryAnswer,
  humanFallbackText,
  missingValueText,
  smallTalkText,
  splitRequestText,
  type MonthQuery,
  type MonthTotals,
} from "./conversation.js";
import { accountExportFileName } from "./accountExport.js";
import { csvFileName } from "./csvExport.js";
import { withGeminiRetry } from "./geminiRetry.js";
import { decryptRefreshToken } from "./linkCrypto.js";
import { OcrUnavailable, ocrImage } from "./ocr.js";
import {
  SAVE_FIX_PREFIX,
  appendRecurrenceRow,
  applyFixPatch,
  buildFixCategoryKeyboard,
  buildFixFieldKeyboard,
  buildSavedKeyboard,
  buildSavedKeyboardWithKeep,
  buildSavedPlanKeyboard,
  fieldPrompt,
  isCategoryForExpense,
  isSaveStateExpired,
  parseFixValue,
  savedMessageText,
  savedOneLiner,
  savedPlanMessageText,
  type ExpenseSaveState,
  type FixPatch,
} from "./saveFix.js";
import {
  RECURRENCE_PREFIX,
  findRecurrenceForExpense,
  recurrenceCreatedText,
  recurrenceQuestionLine,
  type Recurrence,
} from "./recurrence.js";
import { parseInstallmentMention } from "./installments.js";
import {
  appendRadarLines,
  radarSaveAlerts,
  type RadarBudget,
  type RadarTransaction,
} from "./radar.js";
import {
  billsToRemind,
  formatBillsList,
  type FixedBill,
} from "./fixedBills.js";
import {
  formatProgress,
  type OnboardingProgress,
} from "./onboardingProgress.js";
import { DailyUsageStore } from "./usage.js";
import { estimateCostUsd } from "./pricing.js";
import {
  formatBRL,
  geminiPrompt,
  geminiStatementPrompt,
  geminiTranscribePrompt,
  parseExpenseJson,
  parseStatementJson,
  todayBrasilia,
  type ParsedExpense,
} from "./parse.js";
import {
  MAX_DOCUMENT_BYTES,
  MAX_PASTED_STATEMENT_CHARS,
  classifyTextMessage,
  detectDocumentKind,
  extractDocumentLines,
  formatImportSummaryDetailed,
} from "./statement.js";
import {
  applyFix,
  buildCategoryKeyboard,
  buildImportKeyboard,
  buildTypeKeyboard,
  missingFixes,
  txNeedsType,
} from "./importFix.js";

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`Defina ${name} no ambiente (ver .env.example).`);
    process.exit(1);
  }
  return value;
}

const TELEGRAM_BOT_TOKEN = requiredEnv("TELEGRAM_BOT_TOKEN");
const TELEGRAM_CHAT_ID = requiredEnv("TELEGRAM_CHAT_ID");
const BACKEND_URL = requiredEnv("BACKEND_URL").replace(/\/$/, "");
const SUPABASE_URL = requiredEnv("SUPABASE_URL");
const SUPABASE_ANON_KEY = requiredEnv("SUPABASE_ANON_KEY");
const GEMINI_API_KEY = requiredEnv("GEMINI_API_KEY");
const BOT_LINK_SECRET = requiredEnv("BOT_LINK_SECRET");
const LINKED_REFRESH_TOKEN_ENC = requiredEnv("TELEGRAM_LINKED_REFRESH_TOKEN_ENC");
const GEMINI_MODEL = process.env.GEMINI_MODEL ?? "gemini-3.5-flash-lite";
const AI_MONTHLY_CAP_USD = Number(process.env.AI_MONTHLY_CAP_USD ?? "1.00");
const AI_DAILY_LIMIT = Number(process.env.AI_DAILY_LIMIT ?? "20");
const TELEGRAM_WEBHOOK_URL = process.env.TELEGRAM_WEBHOOK_URL;
const PORT = Number(process.env.PORT ?? "8443");

if (BOT_LINK_SECRET.length < 16) {
  console.error("BOT_LINK_SECRET precisa ter ao menos 16 caracteres.");
  process.exit(1);
}

const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });

/** Uma chamada ao Gemini com UMA tentativa extra em erro transitório
 * (503, overloaded, UNAVAILABLE, 429). 400 e erros de parse não
 * retentam. Cada tentativa que devolve uso é registrada por quem chama. */
type GeminiContents = { text?: string; inlineData?: { mimeType: string; data: string } }[];
async function generateContentWithRetry(contents: GeminiContents) {
  return withGeminiRetry(() => ai.models.generateContent({ model: GEMINI_MODEL, contents }));
}

const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const dailyUsage = new DailyUsageStore();

// Refresh token decifrado UMA vez, em memória, na inicialização.
let refreshToken: string;
try {
  refreshToken = decryptRefreshToken(BOT_LINK_SECRET, LINKED_REFRESH_TOKEN_ENC);
} catch {
  console.error("Não consegui decifrar TELEGRAM_LINKED_REFRESH_TOKEN_ENC. Refaça o vínculo com `npm run link`.");
  process.exit(1);
}

// --- JWT do usuário (renovado sob demanda, nunca guardado em disco) -----
let cachedJwt: { token: string; expiresAtMs: number } | null = null;

async function getJwt(): Promise<string> {
  const now = Date.now();
  if (cachedJwt && cachedJwt.expiresAtMs - now > 60_000) return cachedJwt.token;
  const { data, error } = await supabase.auth.refreshSession({ refresh_token: refreshToken });
  if (error || !data.session) {
    throw new Error("Não consegui renovar o login. Refaça o vínculo com `npm run link`.");
  }
  cachedJwt = {
    token: data.session.access_token,
    expiresAtMs: (data.session.expires_at ?? 0) * 1000,
  };
  return cachedJwt.token;
}

// --- Chamadas ao back-end --------------------------------------------------
async function backendGetAiUsage(jwt: string, month: string) {
  const res = await fetch(`${BACKEND_URL}/api/ai-usage?month=${month}`, {
    headers: { Authorization: `Bearer ${jwt}` },
  });
  if (!res.ok) throw new Error(`GET /api/ai-usage falhou (${res.status}).`);
  return (await res.json()) as { month: string; calls: number; tokens_in: number; tokens_out: number; cost_usd: number; cap_usd: number };
}

/** Totais do mês (v1.7): POST /api/month-data devolve o `result` do getMonthData. */
async function backendMonthData(
  jwt: string,
  month: string
): Promise<MonthTotals & { transactions: RadarTransaction[] }> {
  const res = await fetch(`${BACKEND_URL}/api/month-data`, {
    method: "POST",
    headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
    body: JSON.stringify({ month }),
  });
  if (!res.ok) throw new Error(`POST /api/month-data falhou (${res.status}).`);
  const body = (await res.json()) as MonthTotals & {
    transactions?: RadarTransaction[];
    budgets?: RadarBudget[];
  };
  return {
    totalReceitas: Number(body.totalReceitas ?? 0),
    totalDespesas: Number(body.totalDespesas ?? 0),
    byCategory: Array.isArray(body.byCategory) ? body.byCategory : [],
    budgets: Array.isArray(body.budgets) ? body.budgets : [],
    transactions: Array.isArray(body.transactions) ? body.transactions : [],
  };
}

/** Projeção de saldo (v1.17.0): GET /api/projection devolve o `result` do getProjection. */
async function backendProjection(jwt: string): Promise<MonthTotals["projection"]> {
  const res = await fetch(`${BACKEND_URL}/api/projection`, {
    headers: { Authorization: `Bearer ${jwt}` },
  });
  if (!res.ok) throw new Error(`GET /api/projection falhou (${res.status}).`);
  return (await res.json()) as MonthTotals["projection"];
}

/** Recorrências (v1.19.0): GET /api/recurrences devolve o `result` do getRecurrences. */
async function backendRecurrences(jwt: string): Promise<Recurrence[]> {
  const res = await fetch(`${BACKEND_URL}/api/recurrences`, {
    headers: { Authorization: `Bearer ${jwt}` },
  });
  if (!res.ok) throw new Error(`GET /api/recurrences falhou (${res.status}).`);
  const body = (await res.json()) as unknown;
  return Array.isArray(body) ? (body as Recurrence[]) : [];
}

/** POST /api/fixed-bills (v1.19.0 — criar a conta fixa da recorrência). */
async function backendCreateFixedBill(
  jwt: string,
  bill: { name: string; amount: number; due_day: number; category: string }
): Promise<void> {
  const res = await fetch(`${BACKEND_URL}/api/fixed-bills`, {
    method: "POST",
    headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
    body: JSON.stringify(bill),
  });
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(body.error ?? `POST /api/fixed-bills falhou (${res.status}).`);
}

/** Simulação "posso comprar isso?" (v1.18.0): GET /api/simulate devolve o `result` do simulatePurchase. */
async function backendSimulate(jwt: string, amount: number, installments: number): Promise<MonthTotals["simulation"]> {
  const res = await fetch(`${BACKEND_URL}/api/simulate?amount=${amount}&installments=${installments}`, {
    headers: { Authorization: `Bearer ${jwt}` },
  });
  if (!res.ok) throw new Error(`GET /api/simulate falhou (${res.status}).`);
  return (await res.json()) as MonthTotals["simulation"];
}

/** Progresso das metas (v1.22.0): GET /api/goals/progress devolve o `result` do getGoalProgress. */
async function backendGoalProgress(jwt: string): Promise<MonthTotals["goalProgress"]> {
  const res = await fetch(`${BACKEND_URL}/api/goals/progress`, {
    headers: { Authorization: `Bearer ${jwt}` },
  });
  if (!res.ok) throw new Error(`GET /api/goals/progress falhou (${res.status}).`);
  return (await res.json()) as MonthTotals["goalProgress"];
}

/** v1.33.2: GET /api/pluggy/balances — saldos do banco para o bot. */
async function backendPluggyBalances(jwt: string): Promise<MonthTotals["pluggyBalances"]> {
  const res = await fetch(`${BACKEND_URL}/api/pluggy/balances`, {
    headers: { Authorization: `Bearer ${jwt}` },
  });
  if (!res.ok) throw new Error(`GET /api/pluggy/balances falhou (${res.status}).`);
  return (await res.json()) as MonthTotals["pluggyBalances"];
}

/** Relatório mensal (v1.23.0): GET /api/monthly-report devolve o `result` do getMonthlyReport. */
async function backendMonthlyReport(jwt: string, month: string): Promise<MonthTotals["monthlyReport"]> {
  const res = await fetch(`${BACKEND_URL}/api/monthly-report?month=${month}`, {
    headers: { Authorization: `Bearer ${jwt}` },
  });
  if (!res.ok) throw new Error(`GET /api/monthly-report falhou (${res.status}).`);
  return (await res.json()) as MonthTotals["monthlyReport"];
}

/** Exportação CSV (v1.24.0): GET /api/export devolve o CSV cru
 * (text/csv) e a contagem de lançamentos no header X-Lancamentos. */
async function backendExportCsv(jwt: string, month: string): Promise<{ csv: string; count: number }> {
  const res = await fetch(`${BACKEND_URL}/api/export?month=${month}`, {
    headers: { Authorization: `Bearer ${jwt}` },
  });
  if (!res.ok) throw new Error(`GET /api/export falhou (${res.status}).`);
  const csv = await res.text();
  return { csv, count: Number(res.headers.get("x-lancamentos") ?? "0") || 0 };
}

/** Exportação completa da conta (v1.25.0): GET /api/account/export
 * devolve o JSON cru da exportação (a rota entrega o documento
 * direto, não embrulhado). */
async function backendAccountExport(jwt: string): Promise<Record<string, unknown>> {
  const res = await fetch(`${BACKEND_URL}/api/account/export`, {
    headers: { Authorization: `Bearer ${jwt}` },
  });
  if (!res.ok) throw new Error(`GET /api/account/export falhou (${res.status}).`);
  return (await res.json()) as Record<string, unknown>;
}

/** Pergunta de consulta sobre o mês (v1.7): dados reais, sem IA. */
async function handleMonthQuery(chatId: number, query: MonthQuery): Promise<void> {
  const month = todayBrasilia().slice(0, 7);
  try {
    const jwt = await getJwt();
    // v1.17.0: projeção usa o getProjection (não o getMonthData).
    if (query.kind === "projection") {
      const projection = await backendProjection(jwt);
      const totals: MonthTotals = { totalReceitas: 0, totalDespesas: 0, byCategory: [], projection };
      await bot.sendMessage(chatId, formatQueryAnswer(query, month, totals));
      return;
    }
    // v1.18.0: simulação usa o /api/simulate (não o getMonthData).
    // Sem valor, o bot só pergunta quanto custa — sem chamar o back-end.
    if (query.kind === "simulate_purchase") {
      if (query.amount === null) {
        const totals: MonthTotals = { totalReceitas: 0, totalDespesas: 0, byCategory: [] };
        await bot.sendMessage(chatId, formatQueryAnswer(query, month, totals));
        return;
      }
      const simulation = await backendSimulate(jwt, query.amount, query.installments);
      const totals: MonthTotals = { totalReceitas: 0, totalDespesas: 0, byCategory: [], simulation };
      await bot.sendMessage(chatId, formatQueryAnswer(query, month, totals));
      return;
    }
    // v1.22.0: progresso das metas usa o /api/goals/progress (não o getMonthData).
    if (query.kind === "goal_progress") {
      const goalProgress = await backendGoalProgress(jwt);
      const totals: MonthTotals = { totalReceitas: 0, totalDespesas: 0, byCategory: [], goalProgress };
      await bot.sendMessage(chatId, formatQueryAnswer(query, month, totals));
      return;
    }
    // v1.23.0: relatório mensal usa o /api/monthly-report (não o
    // getMonthData) e respeita o mês nomeado na pergunta.
    if (query.kind === "monthly_report") {
      const reportMonth = query.month ?? month;
      const monthlyReport = await backendMonthlyReport(jwt, reportMonth);
      const totals: MonthTotals = { totalReceitas: 0, totalDespesas: 0, byCategory: [], monthlyReport };
      await bot.sendMessage(chatId, formatQueryAnswer(query, reportMonth, totals));
      return;
    }
    // v1.24.0: exportação CSV usa o /api/export (não o getMonthData)
    // e respeita o mês nomeado na pergunta. Envia o arquivo como
    // documento, com a legenda (contagem) no próprio documento.
    if (query.kind === "export_csv") {
      const exportMonth = query.month ?? month;
      const { csv, count } = await backendExportCsv(jwt, exportMonth);
      const totals: MonthTotals = { totalReceitas: 0, totalDespesas: 0, byCategory: [], exportCsv: { month: exportMonth, count } };
      await bot.sendDocument(chatId, Buffer.from(csv, "utf-8"), { caption: formatQueryAnswer(query, exportMonth, totals) }, { filename: csvFileName(exportMonth), contentType: "text/csv" });
      return;
    }
    // v1.33.2: saldos do banco usam o /api/pluggy/balances (não o getMonthData).
    if (query.kind === "pluggy_balances") {
      const pluggyBalances = await backendPluggyBalances(jwt);
      const totals: MonthTotals = { totalReceitas: 0, totalDespesas: 0, byCategory: [], pluggyBalances };
      await bot.sendMessage(chatId, formatQueryAnswer(query, month, totals));
      return;
    }
    // v1.25.0: exportação completa da conta usa o /api/account/export.
    // Envia o JSON como documento, com a legenda no próprio documento.
    if (query.kind === "export_account") {
      const data = await backendAccountExport(jwt);
      const totals: MonthTotals = { totalReceitas: 0, totalDespesas: 0, byCategory: [], exportAccount: { sections: Object.keys(data) } };
      await bot.sendDocument(chatId, Buffer.from(JSON.stringify(data, null, 2), "utf-8"), { caption: formatQueryAnswer(query, month, totals) }, { filename: accountExportFileName(), contentType: "application/json" });
      return;
    }
    const totals = await backendMonthData(jwt, month);
    await bot.sendMessage(chatId, formatQueryAnswer(query, month, totals));
  } catch (err) {
    console.error("Consulta ao mês falhou:", err instanceof Error ? err.message : err);
    await bot.sendMessage(chatId, "Não consegui consultar seus lançamentos agora. Pode tentar de novo em instantes?");
  }
}

async function backendLogAiUsage(jwt: string, model: string, tokensIn: number, tokensOut: number): Promise<void> {
  const cost_usd = estimateCostUsd(model, tokensIn, tokensOut);
  const res = await fetch(`${BACKEND_URL}/api/ai-usage`, {
    method: "POST",
    headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
    body: JSON.stringify({ source: "telegram-bot", model, tokens_in: tokensIn, tokens_out: tokensOut, cost_usd }),
  });
  if (res.status === 429) {
    console.warn("Teto mensal de custo de IA atingido — uso não registrado.");
    return;
  }
  if (!res.ok) console.error(`POST /api/ai-usage falhou (${res.status}) — uso não registrado.`);
}

async function backendAddTransaction(jwt: string, expense: ParsedExpense) {
  const res = await fetch(`${BACKEND_URL}/api/transactions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
    body: JSON.stringify(expense),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `POST /api/transactions falhou (${res.status}).`);
  }
  // O back-end devolve a linha inserida (com o id da transação).
  return res.json() as Promise<{ id: string } & Record<string, unknown>>;
}

/** PATCH /api/transactions/:id (v1.8.0 — correção do bot). */
async function backendUpdateTransaction(jwt: string, id: string, patch: FixPatch): Promise<void> {
  const res = await fetch(`${BACKEND_URL}/api/transactions/${id}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `PATCH /api/transactions/${id} falhou (${res.status}).`);
  }
}

/** DELETE /api/transactions/:id (v1.8.0 — desfazer do bot). */
async function backendDeleteTransaction(jwt: string, id: string): Promise<void> {
  const res = await fetch(`${BACKEND_URL}/api/transactions/${id}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${jwt}` },
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `DELETE /api/transactions/${id} falhou (${res.status}).`);
  }
}

/** POST /api/installments (v1.13.0 — criar plano parcelado). */
async function backendCreateInstallmentPlan(
  jwt: string,
  input: { description: string; total_amount: number; installments: number; category: string; start_date: string }
): Promise<{ plan: { id: string }; transactions: { id: string; amount: number }[] }> {
  const res = await fetch(`${BACKEND_URL}/api/installments`, {
    method: "POST",
    headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const body = (await res.json().catch(() => ({}))) as {
    error?: string;
    plan?: { id: string };
    transactions?: { id: string; amount: number }[];
  };
  if (!res.ok) throw new Error(body.error ?? `POST /api/installments falhou (${res.status}).`);
  return { plan: body.plan as { id: string }, transactions: body.transactions ?? [] };
}

/** DELETE /api/installments/:id (v1.13.0 — desfazer o plano inteiro). */
async function backendDeleteInstallmentPlan(jwt: string, id: string): Promise<void> {
  const res = await fetch(`${BACKEND_URL}/api/installments/${id}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
    body: JSON.stringify({ all: true }),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `DELETE /api/installments/${id} falhou (${res.status}).`);
  }
}

/** GET /api/fixed-bills (v1.12.0 — contas fixas). */
async function backendListFixedBills(jwt: string): Promise<FixedBill[]> {
  const res = await fetch(`${BACKEND_URL}/api/fixed-bills`, {
    headers: { Authorization: `Bearer ${jwt}` },
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `GET /api/fixed-bills falhou (${res.status}).`);
  }
  const body = (await res.json()) as FixedBill[];
  return Array.isArray(body) ? body : [];
}

/** GET /api/onboarding/progress (v1.20.0 — checklist de configuração). */
async function backendGetOnboardingProgress(jwt: string): Promise<OnboardingProgress> {
  const res = await fetch(`${BACKEND_URL}/api/onboarding/progress`, {
    headers: { Authorization: `Bearer ${jwt}` },
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `GET /api/onboarding/progress falhou (${res.status}).`);
  }
  return (await res.json()) as OnboardingProgress;
}

/** POST /api/fixed-bills/:id/pay (v1.12.0 — marcar como paga). */
async function backendPayFixedBill(jwt: string, id: string): Promise<{ name: string; amount: number }> {
  const res = await fetch(`${BACKEND_URL}/api/fixed-bills/${id}/pay`, {
    method: "POST",
    headers: { Authorization: `Bearer ${jwt}` },
  });
  const body = (await res.json().catch(() => ({}))) as { error?: string; bill?: { name: string; amount: number } };
  if (!res.ok) throw new Error(body.error ?? `POST /api/fixed-bills/${id}/pay falhou (${res.status}).`);
  return { name: body.bill?.name ?? "", amount: Number(body.bill?.amount ?? 0) };
}

/** POST /api/fixed-bills/remind (v1.12.0 — testar lembrete). */
async function backendRemindFixedBills(jwt: string): Promise<number> {
  const res = await fetch(`${BACKEND_URL}/api/fixed-bills/remind`, {
    method: "POST",
    headers: { Authorization: `Bearer ${jwt}` },
  });
  const body = (await res.json().catch(() => ({}))) as { error?: string; bills?: number };
  if (!res.ok) throw new Error(body.error ?? `POST /api/fixed-bills/remind falhou (${res.status}).`);
  return Number(body.bills ?? 0);
}

async function backendImportTransactions(jwt: string, transactions: ParsedExpense[]) {
  const res = await fetch(`${BACKEND_URL}/api/transactions/import`, {
    method: "POST",
    headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
    body: JSON.stringify({ transactions }),
  });
  const body = (await res.json().catch(() => ({}))) as { error?: string; imported?: number; duplicates?: number; total?: number };
  if (!res.ok) throw new Error(body.error ?? `POST /api/transactions/import falhou (${res.status}).`);
  return body;
}

/**
 * Identificadores conhecidos (e-mails da casa) para mascarar antes da
 * IA. Melhor esforço: se o back-end não responder, segue só com maskText.
 */
async function backendGetKnownIdentifiers(jwt: string): Promise<string[]> {
  try {
    const res = await fetch(`${BACKEND_URL}/api/households/members`, {
      headers: { Authorization: `Bearer ${jwt}` },
    });
    if (!res.ok) return [];
    const body = (await res.json()) as { members?: { email?: string }[] };
    const emails = (body.members ?? []).map((m) => m.email ?? "").filter(Boolean);
    const out: string[] = [];
    for (const email of emails) {
      out.push(email);
      const local = email.split("@")[0] ?? "";
      if (local.length >= 4) out.push(local);
    }
    return out;
  } catch {
    return [];
  }
}

// --- Bot --------------------------------------------------------------------
const bot = TELEGRAM_WEBHOOK_URL
  ? new TelegramBot(TELEGRAM_BOT_TOKEN, { webHook: { port: PORT } })
  : new TelegramBot(TELEGRAM_BOT_TOKEN, { polling: true });

if (TELEGRAM_WEBHOOK_URL) {
  bot.setWebHook(TELEGRAM_WEBHOOK_URL).catch((err: unknown) => {
    console.error("Falha ao registrar webhook:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
}

// Gasto JÁ SALVO (v1.8.0): estado para corrigir/desfazer por 30 min.
// O webhook guarda o mesmo estado na tabela telegram_pending; aqui,
// bot de polling com um só usuário, fica num Map em memória.
const savedStates = new Map<number, ExpenseSaveState>();

/** Lê o estado do chat (null quando não há ou a janela passou). */
function getSavedState(chatId: number): ExpenseSaveState | null {
  const state = savedStates.get(chatId);
  if (!state) return null;
  if (isSaveStateExpired(state)) {
    savedStates.delete(chatId);
    return null;
  }
  return state;
}

function isAllowed(chatId: number): boolean {
  return String(chatId) === TELEGRAM_CHAT_ID;
}

async function downloadTelegramFile(fileId: string): Promise<Buffer> {
  const url = await bot.getFileLink(fileId);
  const res = await fetch(url);
  if (!res.ok) throw new Error("Não consegui baixar o arquivo do Telegram.");
  return Buffer.from(await res.arrayBuffer());
}

async function handleExpenseInput(
  chatId: number,
  parts: { text?: string; image?: Buffer; audio?: Buffer }
): Promise<void> {
  const today = todayBrasilia();
  const callsNeeded = parts.audio ? 2 : 1; // voz: transcrever + extrair.

  // Freio diário local (o teto mensal que vale é o do back-end).
  if (dailyUsage.getCount(today, String(chatId)) + callsNeeded > AI_DAILY_LIMIT) {
    await bot.sendMessage(chatId, `Limite diário de ${AI_DAILY_LIMIT} leituras de IA atingido. Tente novamente amanhã.`);
    return;
  }

  let jwt: string;
  try {
    jwt = await getJwt();
  } catch (err) {
    await bot.sendMessage(chatId, err instanceof Error ? err.message : "Erro de login.");
    return;
  }

  // Teto mensal: consulta antes de gastar cota do Gemini.
  try {
    const month = today.slice(0, 7);
    const usage = await backendGetAiUsage(jwt, month);
    if (usage.cost_usd >= AI_MONTHLY_CAP_USD) {
      await bot.sendMessage(
        chatId,
        `Teto mensal de custo de IA atingido (US$ ${AI_MONTHLY_CAP_USD.toFixed(2)} em ${month}). ` +
          `Uso até aqui: US$ ${Number(usage.cost_usd).toFixed(4)} em ${usage.calls} leituras.`
      );
      return;
    }
  } catch (err) {
    console.error("Falha ao consultar uso mensal:", err instanceof Error ? err.message : err);
    await bot.sendMessage(chatId, "Não consegui verificar seu uso de IA agora. Tente novamente em instantes.");
    return;
  }

  const identifiers = await backendGetKnownIdentifiers(jwt);
  await bot.sendChatAction(chatId, "typing");

  // Prepara o TEXTO MASCARADO — a única coisa que a extração vê.
  // Imagem e áudio NUNCA vão para o Gemini: foto passa por OCR local,
  // voz é transcrita e o texto transcrito é mascarado. Os buffers vivem
  // só em memória e são descartados em seguida.
  let maskedText = "";
  if (parts.audio) {
    let audio: Buffer | null = parts.audio;
    try {
      const response = await generateContentWithRetry([
        { inlineData: { mimeType: "audio/ogg", data: audio.toString("base64") } },
        { text: geminiTranscribePrompt() },
      ]);
      await backendLogAiUsage(
        jwt,
        GEMINI_MODEL,
        response.usageMetadata?.promptTokenCount ?? 0,
        response.usageMetadata?.candidatesTokenCount ?? 0
      );
      const transcript = (response.text ?? "").trim();
      if (!transcript || transcript === "[sem fala]") {
        await bot.sendMessage(chatId, "Não consegui ouvir nada nesse áudio. Pode me mandar o gasto como texto? Por exemplo: “gastei 45 no mercado”.");
        return;
      }
      maskedText = anonymizeText(transcript, identifiers);
    } catch (err) {
      console.error("Transcrição falhou:", err instanceof Error ? err.message : err);
      await bot.sendMessage(chatId, "Não consegui ouvir esse áudio. Pode mandar o gasto como texto?");
      return;
    } finally {
      audio = null;
    }
  } else if (parts.image) {
    let image: Buffer | null = parts.image;
    try {
      const ocrText = await ocrImage(image);
      const combined = [ocrText, parts.text ?? ""].filter(Boolean).join("\n");
      if (!combined.trim()) {
        await bot.sendMessage(chatId, "Não consegui ler nada nessa foto. Pode me mandar o gasto como texto? Por exemplo: “gastei 45 no mercado”.");
        return;
      }
      maskedText = anonymizeText(combined, identifiers);
    } catch (err) {
      if (err instanceof OcrUnavailable) {
        await bot.sendMessage(
          chatId,
          "Não consegui ler essa foto por aqui. Pode me mandar o gasto como texto? Por exemplo: “gastei 45 no mercado”."
        );
        return;
      }
      console.error("OCR falhou:", err instanceof Error ? err.message : err);
      await bot.sendMessage(chatId, "Não consegui ler essa foto. Pode mandar o gasto como texto?");
      return;
    } finally {
      image = null;
    }
  } else if (parts.text) {
    maskedText = anonymizeText(parts.text, identifiers);
  }
  if (!maskedText.trim()) {
    await bot.sendMessage(chatId, "Não entendi — pode me mandar o gasto como texto? Por exemplo: “gastei 45 no mercado”.");
    return;
  }

  // Foto de extrato (v1.6.3): o OCR leu vários lançamentos — desvia
  // para a importação em vez da extração de gasto único. O desvio vem
  // ANTES do incremento do uso diário (a importação conta a sua).
  // Foto de cupom/nota única não casa no detector e segue abaixo.
  if (parts.image && classifyTextMessage(maskedText) === "statement") {
    await handleStatementLines(chatId, jwt, maskedText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
    return;
  }

  dailyUsage.increment(today, String(chatId));
  if (callsNeeded === 2) dailyUsage.increment(today, String(chatId));

  let rawText = "";
  let tokensIn = 0;
  let tokensOut = 0;
  try {
    const response = await generateContentWithRetry(
      buildExpenseContents(geminiPrompt(today), maskedText)
    );
    rawText = response.text ?? "";
    tokensIn = response.usageMetadata?.promptTokenCount ?? 0;
    tokensOut = response.usageMetadata?.candidatesTokenCount ?? 0;
  } catch (err) {
    console.error("Gemini falhou:", err instanceof Error ? err.message : err);
    await bot.sendMessage(chatId, "Não consegui ler isso agora. Pode tentar de novo?");
    return;
  }

  // Registra o uso mesmo quando o parse falha — a chamada foi feita.
  await backendLogAiUsage(jwt, GEMINI_MODEL, tokensIn, tokensOut);

  const parsed = parseExpenseJson(rawText);
  if ("error" in parsed) {
    // v1.7: a frase pronta antiga ("Não consegui extrair o valor...")
    // não é mais enviada. Sem valor, pergunta o valor; sem entender
    // nada, pergunta o que a pessoa queria — em vez de repetir o erro.
    await bot.sendMessage(chatId, parsed.code === "no_value" ? missingValueText() : humanFallbackText());
    return;
  }

  // v1.13.0: parcelamento no texto ("comprei geladeira 1200 em 12x").
  // A contagem é determinística (sem IA); o resto vem do gasto extraído.
  const installments = parsed.expense.type === "despesa" ? parseInstallmentMention(maskedText) : null;
  if (installments !== null) {
    let created: { plan: { id: string }; transactions: { id: string; amount: number }[] };
    try {
      created = await backendCreateInstallmentPlan(jwt, {
        description: parsed.expense.description,
        total_amount: parsed.expense.amount,
        installments,
        category: parsed.expense.category,
        start_date: parsed.expense.date,
      });
    } catch (err) {
      await bot.sendMessage(chatId, `Não consegui salvar o parcelamento: ${err instanceof Error ? err.message : "erro desconhecido"}`);
      return;
    }
    const firstTx = created.transactions[0];
    const installmentExpense = {
      ...parsed.expense,
      amount: firstTx?.amount ?? Math.round((parsed.expense.amount / installments) * 100) / 100,
    };
    savedStates.set(chatId, {
      kind: "saved",
      transactionId: firstTx?.id ?? "",
      expense: installmentExpense,
      createdAtMs: Date.now(),
      installmentPlanId: created.plan.id,
      installmentsTotal: installments,
      installmentTotalAmount: parsed.expense.amount,
    });
    await bot.sendMessage(chatId, savedPlanMessageText(installmentExpense, installments, parsed.expense.amount), {
      reply_markup: { inline_keyboard: buildSavedPlanKeyboard() },
    });
    return;
  }

  // v1.8.0: salva na hora (com auditoria) e guarda o estado por
  // 30 minutos para corrigir ou desfazer. Sem confirmação prévia.
  let saved: { id: string };
  try {
    saved = await backendAddTransaction(jwt, parsed.expense);
  } catch (err) {
    await bot.sendMessage(chatId, `Não consegui salvar: ${err instanceof Error ? err.message : "erro desconhecido"}`);
    return;
  }
  savedStates.set(chatId, {
    kind: "saved",
    transactionId: saved.id,
    expense: parsed.expense,
    createdAtMs: Date.now(),
  });
  // v1.11a (radar): mesmos alertas do webhook; se a consulta falhar,
  // manda a mensagem simples sem quebrar o salvamento.
  let radarText = savedMessageText(parsed.expense);
  let radarKeyboard = buildSavedKeyboard();
  try {
    const monthData = await backendMonthData(jwt, todayBrasilia().slice(0, 7));
    const alerts = radarSaveAlerts(
      parsed.expense,
      { transactions: monthData.transactions, byCategory: monthData.byCategory, budgets: monthData.budgets ?? [] },
      saved.id,
      todayBrasilia()
    );
    radarText = appendRadarLines(radarText, alerts.lines);
    if (alerts.duplicate) radarKeyboard = buildSavedKeyboardWithKeep();
  } catch (err) {
    console.error("Radar falhou (seguindo sem alertas):", err instanceof Error ? err.message : err);
  }
  // v1.19.0 (recorrências): mesmos passos do webhook; se a consulta
  // falhar, manda a mensagem simples sem quebrar o salvamento.
  if (parsed.expense.type === "despesa") {
    try {
      const recs = await backendRecurrences(jwt);
      const match = findRecurrenceForExpense(recs, parsed.expense);
      if (match) {
        const baseText = radarText;
        radarText = `${baseText}\n\n${recurrenceQuestionLine()}`;
        radarKeyboard = appendRecurrenceRow(radarKeyboard);
        savedStates.set(chatId, {
          kind: "saved",
          transactionId: saved.id,
          expense: parsed.expense,
          createdAtMs: Date.now(),
          recurrence: match,
          savedText: baseText,
        });
      }
    } catch (err) {
      console.error("Recorrência falhou (seguindo sem pergunta):", err instanceof Error ? err.message : err);
    }
  }
  await bot.sendMessage(chatId, radarText, {
    reply_markup: { inline_keyboard: radarKeyboard },
  });
}

// --- Extrato (v1.6 documento, v1.6.1 texto colado) ----------------------------
// O fluxo é o MESMO para documento (PDF, CSV, OFX, TXT) e para extrato
// colado como texto: linhas -> texto mascarado -> Gemini extrai a LISTA
// -> resumo com [Importar tudo ✅] [Cancelar]. Nada é salvo antes da
// confirmação (rascunho em memória). Quem chama já verificou permissão
// e limites de IA.
const pendingImports = new Map<number, { transactions: ParsedExpense[]; discarded: number }>();

/** Texto + teclado do resumo da importação (v1.6.3). */
function importSummaryText(transactions: ParsedExpense[], discarded: number): string {
  const missing = missingFixes(transactions).length;
  const tail =
    missing > 0
      ? `\n\nToque em cada item abaixo para completar o que falta — só importo quando estiver tudo certo.`
      : `\n\nImportar tudo?`;
  return formatImportSummaryDetailed(transactions, discarded) + tail;
}

async function sendImportSummary(chatId: number, transactions: ParsedExpense[], discarded: number): Promise<void> {
  await bot.sendMessage(chatId, importSummaryText(transactions, discarded), {
    reply_markup: { inline_keyboard: buildImportKeyboard(transactions) },
  });
}

/** Tenta editar a mensagem do resumo no lugar; devolve false quando não
 * dá (mensagem antiga demais etc.) — o chamador manda uma nova. */
async function editImportSummary(
  chatId: number,
  messageId: number,
  transactions: ParsedExpense[],
  discarded: number
): Promise<boolean> {
  try {
    await bot.editMessageText(importSummaryText(transactions, discarded), {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: { inline_keyboard: buildImportKeyboard(transactions) },
    });
    return true;
  } catch {
    return false;
  }
}

/** Edita a mensagem do resumo para mostrar um teclado de escolha
 * (categoria/tipo); se a edição falhar, manda uma mensagem nova. */
async function editOrSendPicker(
  chatId: number,
  messageId: number | undefined,
  text: string,
  keyboard: { text: string; callback_data: string }[][]
): Promise<void> {
  if (messageId !== undefined) {
    try {
      await bot.editMessageText(text, {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: { inline_keyboard: keyboard },
      });
      return;
    } catch {
      // Mensagem antiga demais para editar — manda uma nova.
    }
  }
  await bot.sendMessage(chatId, text, { reply_markup: { inline_keyboard: keyboard } });
}

async function handleStatementLines(chatId: number, jwt: string, lines: string[]): Promise<void> {
  const identifiers = await backendGetKnownIdentifiers(jwt);
  await bot.sendChatAction(chatId, "typing");
  const maskedText = anonymizeText(lines.join("\n"), identifiers);
  if (!maskedText.trim()) {
    await bot.sendMessage(chatId, "Não encontrei texto nesse extrato. Envie outro extrato ou lance os gastos um a um como texto.");
    return;
  }

  dailyUsage.increment(todayBrasilia(), String(chatId));
  let rawText = "";
  try {
    const response = await generateContentWithRetry(
      buildExpenseContents(geminiStatementPrompt(todayBrasilia()), maskedText)
    );
    rawText = response.text ?? "";
    await backendLogAiUsage(
      jwt,
      GEMINI_MODEL,
      response.usageMetadata?.promptTokenCount ?? 0,
      response.usageMetadata?.candidatesTokenCount ?? 0
    );
  } catch (err) {
    console.error("Gemini falhou no extrato:", err instanceof Error ? err.message : err);
    await bot.sendMessage(chatId, "Não consegui ler esse extrato agora. Pode tentar de novo?");
    return;
  }

  const parsed = parseStatementJson(rawText);
  if ("error" in parsed) {
    await bot.sendMessage(chatId, parsed.error);
    return;
  }
  // Extrato sem nenhum lançamento válido (v1.6.3): pergunta o que foi
  // enviado em vez do erro seco — e não salva nada.
  if (parsed.transactions.length === 0) {
    await bot.sendMessage(
      chatId,
      `Não encontrei lançamentos nesse extrato — era um extrato mesmo?` +
        (parsed.discarded > 0 ? ` Não consegui ler ${parsed.discarded} lançamento(s).` : "") +
        ` Envie como arquivo PDF, CSV, OFX ou TXT, ou cole o texto do extrato.`
    );
    return;
  }
  pendingImports.set(chatId, { transactions: parsed.transactions, discarded: parsed.discarded });
  await sendImportSummary(chatId, parsed.transactions, parsed.discarded);
}

// PDF, CSV, OFX ou TXT: extração 100% local, texto mascarado, e só então
// o texto mascarado vai ao Gemini para extrair a lista. O rascunho vive
// em memória (Map); nada é salvo antes da confirmação.
async function handleDocumentInput(
  chatId: number,
  doc: { file_id: string; file_name?: string; mime_type?: string; file_size?: number }
): Promise<void> {
  const today = todayBrasilia();
  const kind = detectDocumentKind(doc.file_name ?? "", doc.mime_type ?? "");
  if (!kind) {
    await bot.sendMessage(chatId, "Esse formato não é aceito. Envie o extrato como PDF, CSV, OFX ou TXT.");
    return;
  }
  if (doc.file_size !== undefined && doc.file_size > MAX_DOCUMENT_BYTES) {
    await bot.sendMessage(chatId, "Esse arquivo é grande demais (limite de 5 MB). Envie um extrato menor.");
    return;
  }
  if (dailyUsage.getCount(today, String(chatId)) + 1 > AI_DAILY_LIMIT) {
    await bot.sendMessage(chatId, `Limite diário de ${AI_DAILY_LIMIT} leituras de IA atingido. Tente novamente amanhã.`);
    return;
  }
  let jwt: string;
  try {
    jwt = await getJwt();
  } catch (err) {
    await bot.sendMessage(chatId, err instanceof Error ? err.message : "Erro de login.");
    return;
  }
  try {
    const month = today.slice(0, 7);
    const usage = await backendGetAiUsage(jwt, month);
    if (usage.cost_usd >= AI_MONTHLY_CAP_USD) {
      await bot.sendMessage(
        chatId,
        `Teto mensal de custo de IA atingido (US$ ${AI_MONTHLY_CAP_USD.toFixed(2)} em ${month}). ` +
          `Uso até aqui: US$ ${Number(usage.cost_usd).toFixed(4)} em ${usage.calls} leituras.`
      );
      return;
    }
  } catch (err) {
    console.error("Falha ao consultar uso mensal:", err instanceof Error ? err.message : err);
    await bot.sendMessage(chatId, "Não consegui verificar seu uso de IA agora. Tente novamente em instantes.");
    return;
  }

  let buffer: Buffer | null = null;
  let lines: string[];
  try {
    buffer = await downloadTelegramFile(doc.file_id);
    if (buffer.length > MAX_DOCUMENT_BYTES) {
      await bot.sendMessage(chatId, "Esse arquivo é grande demais (limite de 5 MB). Envie um extrato menor.");
      return;
    }
    lines = await extractDocumentLines(kind, buffer);
  } catch (err) {
    console.error("Falha ao ler o documento:", err instanceof Error ? err.message : err);
    await bot.sendMessage(chatId, "Não consegui ler esse arquivo — confere se é um PDF, CSV, OFX ou TXT válido e tenta de novo?");
    return;
  } finally {
    buffer = null; // bytes do documento descartados: nunca persistidos.
  }
  if (!lines.length) {
    await bot.sendMessage(chatId, "Não encontrei texto nesse arquivo. Envie outro extrato ou lance os gastos um a um como texto.");
    return;
  }
  await handleStatementLines(chatId, jwt, lines);
}

// Extrato COLADO como mensagem de texto (v1.6.1): o texto já está em
// memória, sem arquivo — mascara e segue o mesmo fluxo do documento.
// O Telegram limita a mensagem a 4096 caracteres; acima da estimativa
// o bot pede o arquivo em vez de falhar.
async function handlePastedStatementInput(chatId: number, text: string): Promise<void> {
  if (text.length > MAX_PASTED_STATEMENT_CHARS) {
    await bot.sendMessage(
      chatId,
      "Esse extrato colado é grande demais para eu ler por aqui. Envie o extrato como arquivo (PDF, CSV, OFX ou TXT) que eu importo tudo."
    );
    return;
  }
  const today = todayBrasilia();
  if (dailyUsage.getCount(today, String(chatId)) + 1 > AI_DAILY_LIMIT) {
    await bot.sendMessage(chatId, `Limite diário de ${AI_DAILY_LIMIT} leituras de IA atingido. Tente novamente amanhã.`);
    return;
  }
  let jwt: string;
  try {
    jwt = await getJwt();
  } catch (err) {
    await bot.sendMessage(chatId, err instanceof Error ? err.message : "Erro de login.");
    return;
  }
  try {
    const month = today.slice(0, 7);
    const usage = await backendGetAiUsage(jwt, month);
    if (usage.cost_usd >= AI_MONTHLY_CAP_USD) {
      await bot.sendMessage(
        chatId,
        `Teto mensal de custo de IA atingido (US$ ${AI_MONTHLY_CAP_USD.toFixed(2)} em ${month}). ` +
          `Uso até aqui: US$ ${Number(usage.cost_usd).toFixed(4)} em ${usage.calls} leituras.`
      );
      return;
    }
  } catch (err) {
    console.error("Falha ao consultar uso mensal:", err instanceof Error ? err.message : err);
    await bot.sendMessage(chatId, "Não consegui verificar seu uso de IA agora. Tente novamente em instantes.");
    return;
  }
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  await handleStatementLines(chatId, jwt, lines);
}

bot.onText(/\/start/, async (msg) => {
  if (!isAllowed(msg.chat.id)) {
    await bot.sendMessage(msg.chat.id, "Este bot é privado e só responde ao dono.");
    return;
  }
  await bot.sendMessage(
    msg.chat.id,
    "Olá! Envie um gasto por texto, foto da nota ou áudio — por exemplo: “gastei 45 no mercado”. Também aceito o extrato em PDF, CSV, OFX ou TXT — ou colado como texto, ou por foto.\n" +
      "Eu salvo na hora e você pode corrigir ou desfazer depois. Também respondo perguntas, como “quanto gastei esse mês?” ou “qual meu saldo?”.\n\n" +
      "Comandos: /uso — seu uso de IA no mês."
  );
});

bot.onText(/\/ajuda/, async (msg) => {
  if (!isAllowed(msg.chat.id)) return;
  await bot.sendMessage(
    msg.chat.id,
    "Envie texto, foto ou voz com o gasto. Exemplos:\n• “gastei 45 no mercado”\n• foto do cupom fiscal (leio a foto aqui mesmo, sem mandar para a IA)\n• áudio: “recebi 200 de freelance” (transcrevo e descarto o áudio)\n• extrato em PDF, CSV, OFX ou TXT — ou colado como texto, ou por foto — mostro a lista e só importo depois que você confirmar\n\nTambém respondo perguntas, como “quanto gastei esse mês?” ou “qual meu saldo?”.\n\nSalvo o gasto na hora — dá para corrigir ou desfazer em até 30 minutos. /uso mostra seu custo de IA no mês."
  );
});

bot.onText(/\/uso/, async (msg) => {
  if (!isAllowed(msg.chat.id)) {
    await bot.sendMessage(msg.chat.id, "Este bot é privado e só responde ao dono.");
    return;
  }
  try {
    const jwt = await getJwt();
    const usage = await backendGetAiUsage(jwt, todayBrasilia().slice(0, 7));
    await bot.sendMessage(
      msg.chat.id,
      `Uso de IA em ${usage.month}:\n${usage.calls} leituras\n${usage.tokens_in} tokens de entrada, ${usage.tokens_out} de saída\nCusto estimado: US$ ${Number(usage.cost_usd).toFixed(4)} (teto: US$ ${Number(usage.cap_usd).toFixed(2)})`
    );
  } catch (err) {
    await bot.sendMessage(msg.chat.id, err instanceof Error ? err.message : "Erro ao consultar o uso.");
  }
});

bot.onText(/\/contas/, async (msg) => {
  if (!isAllowed(msg.chat.id)) return;
  try {
    const jwt = await getJwt();
    const bills = await backendListFixedBills(jwt);
    const today = todayBrasilia();
    const due = billsToRemind(bills, today);
    const keyboard = due.map((b) => [{ text: `Pagar ${b.name} (${formatBRL(Number(b.amount))})`, callback_data: `fb:pay:${b.id}` }]);
    if (bills.length > 0) keyboard.push([{ text: "🔔 Testar lembrete", callback_data: "fb:remind" }]);
    await bot.sendMessage(msg.chat.id, formatBillsList(bills, today), keyboard.length > 0 ? { reply_markup: { inline_keyboard: keyboard } } : undefined);
  } catch (err) {
    await bot.sendMessage(msg.chat.id, err instanceof Error ? err.message : "Erro ao listar as contas fixas.");
  }
});

bot.onText(/\/progresso/, async (msg) => {
  if (!isAllowed(msg.chat.id)) return;
  try {
    const jwt = await getJwt();
    const progress = await backendGetOnboardingProgress(jwt);
    // Legado não tem o fluxo /configurar — o texto do próximo passo
    // aponta para a aba do app, então não há botão aqui.
    await bot.sendMessage(msg.chat.id, formatProgress(progress));
  } catch (err) {
    await bot.sendMessage(msg.chat.id, err instanceof Error ? err.message : "Erro ao consultar seu progresso.");
  }
});

bot.onText(/\/cancelar/, async (msg) => {
  if (!isAllowed(msg.chat.id)) return;
  const state = getSavedState(msg.chat.id);
  if (state?.kind === "fixing") {
    savedStates.set(msg.chat.id, {
      kind: "saved",
      transactionId: state.transactionId,
      expense: state.expense,
      createdAtMs: state.createdAtMs,
    });
    await bot.sendMessage(msg.chat.id, "Saí da correção — o lançamento continua salvo.");
    return;
  }
  await bot.sendMessage(msg.chat.id, "Nada para cancelar.");
});

// Correção do que falta na importação (v1.6.3): callbacks "imp_fix:*".
// O rascunho vive no Map em memória; a mensagem do resumo é EDITADA
// no lugar (e reenviada se a edição falhar). Nada é importado enquanto
// faltar informação (guarda no import_confirm).
async function handleImportFixCallback(
  chatId: number,
  query: { data?: string; message?: { message_id: number } }
): Promise<void> {
  const messageId = query.message?.message_id;
  const draft = pendingImports.get(chatId);
  if (!draft) {
    await bot.sendMessage(chatId, "Nada para corrigir — envie o extrato novamente.");
    return;
  }
  const parts = (query.data ?? "").split(":");
  const action = parts[1] ?? "";
  const index = Number(parts[2]);
  const { transactions, discarded } = draft;

  if (action === "back") {
    if (messageId !== undefined) {
      const ok = await editImportSummary(chatId, messageId, transactions, discarded);
      if (!ok) await sendImportSummary(chatId, transactions, discarded);
    } else {
      await sendImportSummary(chatId, transactions, discarded);
    }
    return;
  }
  if (!Number.isInteger(index) || index < 0 || index >= transactions.length) return;
  const tx = transactions[index];
  const brlFmt = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
  const label = `${tx.date} — ${brlFmt.format(tx.amount)} ${tx.description}`;

  if (action === "cat") {
    if (txNeedsType(tx)) {
      await editOrSendPicker(chatId, messageId, `Definir o tipo de:\n${label}\n\nÉ receita ou despesa?`, buildTypeKeyboard(index));
      return;
    }
    await editOrSendPicker(chatId, messageId, `Definir a categoria de:\n${label}\n\nEscolha a categoria:`, buildCategoryKeyboard(index, tx.type));
    return;
  }
  if (action === "type") {
    await editOrSendPicker(chatId, messageId, `Definir o tipo de:\n${label}\n\nÉ receita ou despesa?`, buildTypeKeyboard(index));
    return;
  }
  if (action === "setcat" || action === "settype") {
    const value = parts.slice(3).join(":");
    const fixed =
      action === "setcat"
        ? applyFix(transactions, index, { kind: "category", category: value })
        : value === "receita" || value === "despesa"
          ? applyFix(transactions, index, { kind: "type", type: value })
          : null;
    if (!fixed) return; // escolha inválida: ignora em silêncio.
    pendingImports.set(chatId, { transactions: fixed, discarded });
    if (messageId !== undefined) {
      const ok = await editImportSummary(chatId, messageId, fixed, discarded);
      if (!ok) await sendImportSummary(chatId, fixed, discarded);
    } else {
      await sendImportSummary(chatId, fixed, discarded);
    }
    return;
  }
}

bot.on("callback_query", async (query) => {
  const chatId = query.message?.chat.id;
  if (chatId === undefined) return;
  await bot.answerCallbackQuery(query.id).catch(() => undefined);
  if (!isAllowed(chatId)) return;
  // Correção do que falta na importação (v1.6.3).
  if (query.data?.startsWith("imp_fix:")) {
    await handleImportFixCallback(chatId, query);
    return;
  }
  // Importação de extrato (v1.6).
  if (query.data === "import_cancel") {
    pendingImports.delete(chatId);
    await bot.sendMessage(chatId, "Importação cancelada, nada foi salvo.");
    return;
  }
  if (query.data === "import_confirm") {
    // Guarda (v1.6.3): sem importar enquanto faltar tipo/categoria —
    // protege também botões [Importar tudo] de resumos antigos.
    const peek = pendingImports.get(chatId);
    if (!peek) {
      await bot.sendMessage(chatId, "Nada para importar — pode mandar o extrato de novo?");
      return;
    }
    if (missingFixes(peek.transactions).length > 0) {
      await bot.sendMessage(chatId, `Ainda falta informação em ${missingFixes(peek.transactions).length} lançamento(s) — complete no resumo acima antes de importar.`);
      await sendImportSummary(chatId, peek.transactions, peek.discarded);
      return;
    }
    pendingImports.delete(chatId);
    try {
      const jwt = await getJwt();
      const r = await backendImportTransactions(jwt, peek.transactions);
      await bot.sendMessage(
        chatId,
        `Importado! ✅\n\n${r.imported ?? 0} lançamento(s) salvo(s)` +
          ((r.duplicates ?? 0) > 0 ? ` · ${r.duplicates} já existia(m) e foi(ram) ignorado(s) como duplicado(s)` : "") +
          ` (de ${r.total ?? peek.transactions.length} no extrato).`
      );
    } catch (err) {
      await bot.sendMessage(chatId, `Não consegui importar: ${err instanceof Error ? err.message : "erro desconhecido"}`);
    }
    return;
  }
  // Corrigir/desfazer o gasto salvo (v1.8.0).
  if (query.data?.startsWith(SAVE_FIX_PREFIX)) {
    await handleSaveFixCallback(chatId, query);
    return;
  }
  // Recorrência (v1.19.0): criar a conta fixa ou dispensar a pergunta.
  if (query.data?.startsWith(RECURRENCE_PREFIX)) {
    await handleRecurrenceCallback(chatId, query);
    return;
  }
  // Contas fixas (v1.12.0): pagar e testar lembrete.
  if (query.data?.startsWith("fb:")) {
    if (query.data === "fb:remind") {
      try {
        const jwt = await getJwt();
        const bills = await backendRemindFixedBills(jwt);
        await bot.sendMessage(chatId, bills > 0 ? "Lembrete enviado 👍" : "Nenhuma conta vencendo nos próximos 3 dias.");
      } catch (err) {
        await bot.sendMessage(chatId, err instanceof Error ? err.message : "Erro ao enviar o lembrete.");
      }
      return;
    }
    if (query.data.startsWith("fb:pay:")) {
      const id = query.data.slice("fb:pay:".length);
      try {
        const jwt = await getJwt();
        const paid = await backendPayFixedBill(jwt, id);
        await bot.sendMessage(chatId, `Pago ✅ — ${paid.name} ${formatBRL(paid.amount)} registrado como despesa em ${todayBrasilia().slice(0, 7)}.`);
      } catch (err) {
        await bot.sendMessage(chatId, err instanceof Error ? err.message : "Erro ao registrar o pagamento.");
      }
      return;
    }
  }
  // Botões do fluxo antigo (pré-v1.8.0): a confirmação não existe mais.
  if (query.data === "confirm" || query.data === "cancel") {
    const state = getSavedState(chatId);
    if (state) {
      await bot.sendMessage(chatId, "Esse botão é do fluxo antigo — o gasto mais recente já está salvo. Use Corrigir ou Desfazer na mensagem dele.");
    } else if (query.data === "cancel") {
      await bot.sendMessage(chatId, "Beleza, cancelei — nada foi salvo.");
    } else {
      await bot.sendMessage(chatId, "Esse pedido de confirmação expirou — pode mandar o gasto de novo?");
    }
    return;
  }
});

// --- Recorrência (v1.19.0) -------------------------------------------------
// Callbacks "rc:*": a pergunta de conta fixa do gasto salvo. [Criar
// conta fixa] cria a conta (auditada) e responde; [Não, obrigado]
// edita a mensagem removendo a pergunta. A sugestão vive no estado do
// gasto salvo no Map (30 minutos).
async function handleRecurrenceCallback(
  chatId: number,
  query: { data?: string; message?: { message_id: number } }
): Promise<void> {
  const data = query.data ?? "";
  const state = getSavedState(chatId);
  if (!state || state.kind !== "saved" || !state.recurrence) {
    await bot.sendMessage(chatId, "Essa sugestão já expirou — as recorrências estão na aba Contas fixas do app.");
    return;
  }
  const recurrence = state.recurrence;
  if (data === `${RECURRENCE_PREFIX}no`) {
    const text = state.savedText ?? savedMessageText(state.expense);
    const keyboard = state.installmentPlanId ? buildSavedPlanKeyboard() : buildSavedKeyboard();
    await editOrSendPicker(chatId, query.message?.message_id, text, keyboard);
    return;
  }
  if (data === `${RECURRENCE_PREFIX}create`) {
    try {
      const jwt = await getJwt();
      await backendCreateFixedBill(jwt, {
        name: recurrence.name,
        amount: recurrence.amount,
        due_day: recurrence.day,
        category: recurrence.category,
      });
    } catch (err) {
      await bot.sendMessage(chatId, `Não consegui criar a conta fixa: ${err instanceof Error ? err.message : "erro desconhecido"}`);
      return;
    }
    // Limpa a sugestão do estado: um segundo toque não recria a conta
    // (o back-end também recusa nome duplicado).
    const { recurrence: _dropped, savedText: _droppedText, ...rest } = state;
    savedStates.set(chatId, rest);
    await bot.sendMessage(chatId, recurrenceCreatedText(recurrence));
    return;
  }
}

// --- Corrigir/desfazer o gasto salvo (v1.8.0) ---------------------------
// Callbacks "sv:*": o gasto já foi salvo; o estado vive no Map por
// 30 minutos. [Desfazer] apaga a transação (auditado); [Corrigir]
// abre o menu de campos e cada valor novo atualiza a transação
// (auditado). /cancelar sai do modo de correção sem apagar.
async function handleSaveFixCallback(
  chatId: number,
  query: { data?: string; message?: { message_id: number } }
): Promise<void> {
  const data = query.data ?? "";
  const state = getSavedState(chatId);
  if (!state) {
    await bot.sendMessage(chatId, "O prazo para corrigir ou desfazer passou (30 minutos) — dá para editar ou excluir o lançamento pelo app.");
    return;
  }

  // Manter (v1.11a): confirma que o gasto duplicado suspeito é válido.
  // Não mexe no estado: Corrigir/Desfazer continuam valendo 30 minutos.
  if (data === `${SAVE_FIX_PREFIX}keep`) {
    await bot.sendMessage(chatId, "Beleza, mantive o lançamento 👍");
    return;
  }

  // Desfazer: apaga a transação salva.
  if (data === `${SAVE_FIX_PREFIX}undo`) {
    if (state.kind === "saved" && state.installmentPlanId) {
      try {
        const jwt = await getJwt();
        await backendDeleteInstallmentPlan(jwt, state.installmentPlanId);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "erro desconhecido";
        if (msg.includes("(404)")) {
          savedStates.delete(chatId);
          await bot.sendMessage(chatId, "Não encontrei mais esse plano — pode ter sido excluído no app.");
          return;
        }
        await bot.sendMessage(chatId, `Não consegui desfazer: ${msg}`);
        return;
      }
      savedStates.delete(chatId);
      await bot.sendMessage(chatId, "Pronto, desfiz — o plano parcelado foi apagado.");
      return;
    }
    try {
      const jwt = await getJwt();
      await backendDeleteTransaction(jwt, state.transactionId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "erro desconhecido";
      if (msg.includes("(404)")) {
        savedStates.delete(chatId);
        await bot.sendMessage(chatId, "Não encontrei mais esse lançamento — pode ter sido excluído no app.");
        return;
      }
      await bot.sendMessage(chatId, `Não consegui desfazer: ${msg}`);
      return;
    }
    savedStates.delete(chatId);
    await bot.sendMessage(chatId, "Pronto, desfiz — o lançamento foi apagado.");
    return;
  }

  // Concluir: volta ao resumo do gasto salvo (sai do modo de correção).
  if (data === `${SAVE_FIX_PREFIX}back`) {
    if (state.kind === "saved" && state.installmentPlanId) {
      await bot.sendMessage(chatId, savedPlanMessageText(state.expense, state.installmentsTotal ?? 0, state.installmentTotalAmount ?? state.expense.amount), {
        reply_markup: { inline_keyboard: buildSavedPlanKeyboard() },
      });
      return;
    }
    savedStates.set(chatId, {
      kind: "saved",
      transactionId: state.transactionId,
      expense: state.expense,
      createdAtMs: state.createdAtMs,
    });
    await bot.sendMessage(chatId, savedMessageText(state.expense), {
      reply_markup: { inline_keyboard: buildSavedKeyboard() },
    });
    return;
  }

  // Abrir o menu de campos a corrigir. Plano parcelado não corrige no
  // bot (v1.13.0): a correção é no app, na aba Parcelas.
  if (data === `${SAVE_FIX_PREFIX}fix`) {
    if (state.kind === "saved" && state.installmentPlanId) {
      await bot.sendMessage(chatId, "Para corrigir um plano parcelado, edite no app, na aba Parcelas. Por aqui dá para desfazer o plano inteiro.");
      return;
    }
    await bot.sendMessage(chatId, `O que você quer corrigir?\n\n${savedOneLiner(state.expense)}`, {
      reply_markup: { inline_keyboard: buildFixFieldKeyboard() },
    });
    return;
  }

  // Escolher o campo: pergunta o novo valor (categoria usa botões).
  if (data.startsWith(`${SAVE_FIX_PREFIX}field:`)) {
    const field = data.slice(`${SAVE_FIX_PREFIX}field:`.length);
    if (field !== "amount" && field !== "description" && field !== "category" && field !== "date") return;
    savedStates.set(chatId, {
      kind: "fixing",
      transactionId: state.transactionId,
      expense: state.expense,
      field,
      createdAtMs: state.createdAtMs,
    });
    if (field === "category") {
      await bot.sendMessage(chatId, fieldPrompt(field), {
        reply_markup: { inline_keyboard: buildFixCategoryKeyboard(state.expense.type) },
      });
    } else {
      await bot.sendMessage(chatId, fieldPrompt(field));
    }
    return;
  }

  // Aplicar a categoria escolhida nos botões.
  if (data.startsWith(`${SAVE_FIX_PREFIX}setcat:`)) {
    const category = data.slice(`${SAVE_FIX_PREFIX}setcat:`.length);
    if (!isCategoryForExpense(state.expense, category)) return; // escolha inválida: ignora.
    await applyFixAndShow(chatId, state, { category });
    return;
  }
}

/** Aplica um patch à transação salva (auditado) e mostra o registro atualizado. */
async function applyFixAndShow(chatId: number, state: ExpenseSaveState, patch: FixPatch): Promise<void> {
  try {
    const jwt = await getJwt();
    await backendUpdateTransaction(jwt, state.transactionId, patch);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "erro desconhecido";
    if (msg.includes("(404)")) {
      savedStates.delete(chatId);
      await bot.sendMessage(chatId, "Não encontrei mais esse lançamento — pode ter sido excluído no app.");
      return;
    }
    await bot.sendMessage(chatId, `Não consegui corrigir: ${msg}`);
    return;
  }
  const updated = applyFixPatch(state.expense, patch);
  savedStates.set(chatId, {
    kind: "saved",
    transactionId: state.transactionId,
    expense: updated,
    createdAtMs: state.createdAtMs,
  });
  await bot.sendMessage(chatId, savedMessageText(updated), {
    reply_markup: { inline_keyboard: buildSavedKeyboard() },
  });
}

/** Texto enviado enquanto corrige um campo: lê o novo valor e aplica. */
async function handleFixValue(chatId: number, state: ExpenseSaveState, text: string): Promise<void> {
  if (state.kind !== "fixing") return;
  if (state.field === "category") {
    await bot.sendMessage(chatId, fieldPrompt("category"), {
      reply_markup: { inline_keyboard: buildFixCategoryKeyboard(state.expense.type) },
    });
    return;
  }
  const parsed = parseFixValue(state.field, text, state.expense);
  if ("error" in parsed) {
    await bot.sendMessage(chatId, `${parsed.error}\n\nTente de novo — ou envie /cancelar para sair sem mudar nada.`);
    return;
  }
  await applyFixAndShow(chatId, state, parsed.patch);
}

bot.on("message", async (msg) => {
  if (!isAllowed(msg.chat.id)) return;
  // Comandos são tratados pelos handlers onText acima.
  if (msg.text?.startsWith("/")) return;
  try {
    // Correção de um gasto salvo (v1.8.0): o texto responde ao campo
    // em correção; foto/voz/documento pedem para concluir ou cancelar.
    const fixState = getSavedState(msg.chat.id);
    if (fixState?.kind === "fixing") {
      if (msg.text) {
        await handleFixValue(msg.chat.id, fixState, msg.text);
        return;
      }
      if (msg.photo?.length || msg.voice || msg.document) {
        await bot.sendMessage(msg.chat.id, "Você está corrigindo um lançamento — envie o novo valor (ou /cancelar para sair sem mudar nada).");
        return;
      }
    }
    if (msg.document) {
      await handleDocumentInput(msg.chat.id, msg.document);
    } else if (msg.photo?.length) {
      const largest = msg.photo[msg.photo.length - 1];
      const image = await downloadTelegramFile(largest.file_id);
      await handleExpenseInput(msg.chat.id, { image, text: msg.caption });
    } else if (msg.voice) {
      const audio = await downloadTelegramFile(msg.voice.file_id);
      await handleExpenseInput(msg.chat.id, { audio });
    } else if (msg.text) {
      // Papo (v1.7): saudação/agradecimento responde sem gastar IA.
      const smallTalk = detectSmallTalk(msg.text);
      if (smallTalk) {
        await bot.sendMessage(msg.chat.id, smallTalkText(smallTalk));
        return;
      }
      // Pergunta de consulta (v1.7): dados reais do mês, sem IA.
      const query = detectQuery(msg.text);
      if (query) {
        await handleMonthQuery(msg.chat.id, query);
        return;
      }
      // Dividir lançamento (v1.21.0): só no app, na aba Lançamentos.
      if (detectSplitRequest(msg.text)) {
        await bot.sendMessage(msg.chat.id, splitRequestText());
        return;
      }
      // Excluir conta (v1.25.0): só no app, na aba Conta — nunca pelo chat.
      if (detectDeleteAccountRequest(msg.text)) {
        await bot.sendMessage(msg.chat.id, deleteAccountRequestText());
        return;
      }
      // Extrato colado como texto (v1.6.1): 3+ linhas com data + valor
      // vão para a importação; o resto é gasto único.
      if (classifyTextMessage(msg.text) === "statement") {
        await handlePastedStatementInput(msg.chat.id, msg.text);
      } else {
        await handleExpenseInput(msg.chat.id, { text: msg.text });
      }
    }
  } catch (err) {
    console.error("Erro ao processar mensagem:", err instanceof Error ? err.message : err);
    await bot.sendMessage(msg.chat.id, "Ops, algo deu errado por aqui. Pode tentar de novo?").catch(() => undefined);
  }
});

bot.on("polling_error", (err) => {
  console.error("Erro de polling do Telegram:", err instanceof Error ? err.message : err);
});

console.log(
  `financas-telegram-bot ouvindo (${TELEGRAM_WEBHOOK_URL ? "webhook" : "polling"}), ` +
    `modelo ${GEMINI_MODEL}, back-end ${BACKEND_URL}.`
);
