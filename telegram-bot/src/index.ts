/**
 * Bot do Telegram do Gerenciamento Financeiro (v1.2).
 *
 * Fluxo (MCP fora do caminho crítico — o bot fala direto com o back-end):
 *   Telegram (texto / foto / voz)
 *     -> Gemini (extrai o gasto como JSON estruturado)
 *     -> Confirmação com botões inline (Confirmar / Cancelar)
 *     -> POST /api/transactions no back-end, com o JWT do usuário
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
 */
import TelegramBot from "node-telegram-bot-api";
import { GoogleGenAI } from "@google/genai";
import { createClient } from "@supabase/supabase-js";
import { decryptRefreshToken } from "./linkCrypto.js";
import { DailyUsageStore } from "./usage.js";
import { estimateCostUsd } from "./pricing.js";
import { expenseCategoriesForPrompt, formatExpense, parseExpenseJson, todayBrasilia, type ParsedExpense } from "./parse.js";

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
const GEMINI_MODEL = process.env.GEMINI_MODEL ?? "gemini-2.5-flash";
const AI_MONTHLY_CAP_USD = Number(process.env.AI_MONTHLY_CAP_USD ?? "1.00");
const AI_DAILY_LIMIT = Number(process.env.AI_DAILY_LIMIT ?? "20");
const TELEGRAM_WEBHOOK_URL = process.env.TELEGRAM_WEBHOOK_URL;
const PORT = Number(process.env.PORT ?? "8443");

if (BOT_LINK_SECRET.length < 16) {
  console.error("BOT_LINK_SECRET precisa ter ao menos 16 caracteres.");
  process.exit(1);
}

const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });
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
  return res.json() as Promise<{ id: string }>;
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

const pending = new Map<number, ParsedExpense>();

function isAllowed(chatId: number): boolean {
  return String(chatId) === TELEGRAM_CHAT_ID;
}

function geminiPrompt(today: string): string {
  return [
    "Você extrai gastos e receitas de uma mensagem, foto de nota/cupom ou áudio, em português.",
    "Responda SOMENTE com um JSON, sem texto ao redor:",
    '{"type": "receita" | "despesa", "description": "texto curto", "amount": 123.45, "category": "uma das categorias", "date": "AAAA-MM-DD"}',
    expenseCategoriesForPrompt(),
    `Hoje é ${today}. Se a data não estiver informada, use hoje.`,
    "Se não houver valor, devolva amount 0.",
  ].join("\n");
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

  // Freio diário local (o teto mensal que vale é o do back-end).
  if (dailyUsage.getCount(today, String(chatId)) >= AI_DAILY_LIMIT) {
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

  dailyUsage.increment(today, String(chatId));
  await bot.sendChatAction(chatId, "typing");

  const contents: { text?: string; inlineData?: { mimeType: string; data: string } }[] = [];
  if (parts.image) contents.push({ inlineData: { mimeType: "image/jpeg", data: parts.image.toString("base64") } });
  if (parts.audio) contents.push({ inlineData: { mimeType: "audio/ogg", data: parts.audio.toString("base64") } });
  contents.push({ text: `${geminiPrompt(today)}${parts.text ? `\nMensagem: ${parts.text}` : ""}` });

  let rawText = "";
  let tokensIn = 0;
  let tokensOut = 0;
  try {
    const response = await ai.models.generateContent({ model: GEMINI_MODEL, contents });
    rawText = response.text ?? "";
    tokensIn = response.usageMetadata?.promptTokenCount ?? 0;
    tokensOut = response.usageMetadata?.candidatesTokenCount ?? 0;
  } catch (err) {
    console.error("Gemini falhou:", err instanceof Error ? err.message : err);
    await bot.sendMessage(chatId, "A IA falhou ao ler isso. Tente novamente.");
    return;
  }

  // Registra o uso mesmo quando o parse falha — a chamada foi feita.
  await backendLogAiUsage(jwt, GEMINI_MODEL, tokensIn, tokensOut);

  const parsed = parseExpenseJson(rawText);
  if ("error" in parsed) {
    await bot.sendMessage(chatId, parsed.error);
    return;
  }

  pending.set(chatId, parsed.expense);
  await bot.sendMessage(chatId, `Entendi isso — confirma?\n\n${formatExpense(parsed.expense)}`, {
    reply_markup: {
      inline_keyboard: [
        [
          { text: "✅ Confirmar", callback_data: "confirm" },
          { text: "❌ Cancelar", callback_data: "cancel" },
        ],
      ],
    },
  });
}

bot.onText(/\/start/, async (msg) => {
  if (!isAllowed(msg.chat.id)) {
    await bot.sendMessage(msg.chat.id, "Este bot é privado e só responde ao dono.");
    return;
  }
  await bot.sendMessage(
    msg.chat.id,
    "Olá! Envie um gasto por texto, foto da nota ou áudio — por exemplo: “gastei 45 no mercado”.\n" +
      "Eu mostro o que entendi e só salvo depois que você confirmar.\n\n" +
      "Comandos: /uso — seu uso de IA no mês."
  );
});

bot.onText(/\/ajuda/, async (msg) => {
  if (!isAllowed(msg.chat.id)) return;
  await bot.sendMessage(
    msg.chat.id,
    "Envie texto, foto ou voz com o gasto. Exemplos:\n• “gastei 45 no mercado”\n• foto do cupom fiscal\n• áudio: “recebi 200 de freelance”\n\nSempre confirmo antes de salvar. /uso mostra seu custo de IA no mês."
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

bot.on("callback_query", async (query) => {
  const chatId = query.message?.chat.id;
  if (chatId === undefined) return;
  await bot.answerCallbackQuery(query.id).catch(() => undefined);
  if (!isAllowed(chatId)) return;
  const expense = pending.get(chatId);
  if (!expense) {
    await bot.sendMessage(chatId, "Nada para confirmar — envie o gasto novamente.");
    return;
  }
  if (query.data === "cancel") {
    pending.delete(chatId);
    await bot.sendMessage(chatId, "Cancelado, nada foi salvo.");
    return;
  }
  if (query.data !== "confirm") return;
  pending.delete(chatId);
  try {
    const jwt = await getJwt();
    await backendAddTransaction(jwt, expense);
    await bot.sendMessage(chatId, `Salvo! ✅\n\n${formatExpense(expense)}`);
  } catch (err) {
    await bot.sendMessage(chatId, `Não consegui salvar: ${err instanceof Error ? err.message : "erro desconhecido"}`);
  }
});

bot.on("message", async (msg) => {
  if (!isAllowed(msg.chat.id)) return;
  // Comandos são tratados pelos handlers onText acima.
  if (msg.text?.startsWith("/")) return;
  try {
    if (msg.photo?.length) {
      const largest = msg.photo[msg.photo.length - 1];
      const image = await downloadTelegramFile(largest.file_id);
      await handleExpenseInput(msg.chat.id, { image, text: msg.caption });
    } else if (msg.voice) {
      const audio = await downloadTelegramFile(msg.voice.file_id);
      await handleExpenseInput(msg.chat.id, { audio });
    } else if (msg.text) {
      await handleExpenseInput(msg.chat.id, { text: msg.text });
    }
  } catch (err) {
    console.error("Erro ao processar mensagem:", err instanceof Error ? err.message : err);
    await bot.sendMessage(msg.chat.id, "Algo deu errado. Tente novamente.").catch(() => undefined);
  }
});

bot.on("polling_error", (err) => {
  console.error("Erro de polling do Telegram:", err instanceof Error ? err.message : err);
});

console.log(
  `financas-telegram-bot ouvindo (${TELEGRAM_WEBHOOK_URL ? "webhook" : "polling"}), ` +
    `modelo ${GEMINI_MODEL}, back-end ${BACKEND_URL}.`
);
