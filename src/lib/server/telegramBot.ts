/**
 * Bot do Telegram como webhook serverless (v1.3).
 *
 * Mesma lógica do bot de polling (telegram-bot/src/index.ts) — texto,
 * foto e voz -> Gemini -> confirmação com botões inline -> POST de
 * transação com o JWT do usuário -> Supabase com RLS + audit_logs —
 * adaptada para funções serverless, que não têm memória nem processo
 * persistente:
 *   - Telegram via fetch direto na Bot API (sem node-telegram-bot-api);
 *   - back-end chamado pelo núcleo compartilhado (./backend), sem HTTP
 *     interno e sem BACKEND_URL;
 *   - o gasto aguardando confirmação vive na tabela telegram_pending
 *     (migração 0004), não num Map em memória;
 *   - o freio diário conta as linhas de ai_usage criadas hoje
 *     (countAiUsageToday), não um arquivo local — o arquivo não
 *     sobrevive entre invocações serverless;
 *   - o JWT é renovado do refresh token cifrado (linkCrypto) e guardado
 *     em cache de módulo apenas até expirar.
 *
 * Regras reaproveitadas sem duplicar: parse e prompt do Gemini
 * (telegram-bot/src/parse.ts), preços (telegram-bot/src/pricing.ts) e
 * cifra do vínculo (telegram-bot/src/linkCrypto.ts).
 *
 * SEGURANÇA:
 * - A rota (src/app/api/telegram/webhook/route.ts) valida o header
 *   X-Telegram-Bot-Api-Secret-Token antes de chamar qualquer função
 *   daqui; sem o segredo, nada é processado.
 * - Só responde ao chat TELEGRAM_CHAT_ID. Qualquer outro chat é
 *   ignorado (o /start recebe uma recusa educada, como no polling).
 * - NUNCA usamos service_role. O bot só age com o JWT do usuário
 *   renovado do vínculo; o RLS isola os dados.
 * - Segredos só em variáveis de ambiente, nunca no código e nunca no
 *   git. Este módulo nunca chama process.exit.
 */
import { GoogleGenAI } from "@google/genai";
import { createClient } from "@supabase/supabase-js";
import { decryptRefreshToken } from "../../../telegram-bot/src/linkCrypto.js";
import { estimateCostUsd } from "../../../telegram-bot/src/pricing.js";
import {
  formatExpense,
  geminiPrompt,
  parseExpenseJson,
  todayBrasilia,
  type ParsedExpense,
} from "../../../telegram-bot/src/parse.js";
import {
  addTransaction,
  authenticate,
  countAiUsageToday,
  logAiUsage,
  monthAiUsageTotals,
  runAudited,
  savePendingExpense,
  takePendingExpense,
  type Authed,
} from "./backend.js";

// --- Tipos mínimos do update do Telegram ----------------------------------
export interface TelegramUpdate {
  update_id?: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

export interface TelegramMessage {
  message_id: number;
  chat: { id: number; type?: string };
  text?: string;
  caption?: string;
  photo?: { file_id: string }[];
  voice?: { file_id: string };
}

export interface TelegramCallbackQuery {
  id: string;
  data?: string;
  message?: { chat: { id: number } };
}

// --- Configuração (leitura preguiçosa; nada é exigido na importação) ------
interface BotConfig {
  botToken: string;
  chatId: string;
  geminiApiKey: string;
  botLinkSecret: string;
  linkedRefreshTokenEnc: string;
  geminiModel: string;
  aiMonthlyCapUsd: number;
  aiDailyLimit: number;
}

function config(): BotConfig {
  const required = (name: string): string => {
    const value = process.env[name];
    if (!value) throw new Error(`Variável ${name} não configurada no servidor.`);
    return value;
  };
  const secret = required("BOT_LINK_SECRET");
  if (secret.length < 16) throw new Error("BOT_LINK_SECRET precisa ter ao menos 16 caracteres.");
  return {
    botToken: required("TELEGRAM_BOT_TOKEN"),
    chatId: required("TELEGRAM_CHAT_ID"),
    geminiApiKey: required("GEMINI_API_KEY"),
    botLinkSecret: secret,
    linkedRefreshTokenEnc: required("TELEGRAM_LINKED_REFRESH_TOKEN_ENC"),
    geminiModel: process.env.GEMINI_MODEL ?? "gemini-2.5-flash",
    aiMonthlyCapUsd: Number(process.env.AI_MONTHLY_CAP_USD ?? "1.00"),
    aiDailyLimit: Number(process.env.AI_DAILY_LIMIT ?? "20"),
  };
}

function supabaseUrl(): string {
  return process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
}

// --- Telegram Bot API (fetch direto) ---------------------------------------
async function telegramApi(cfg: BotConfig, method: string, body: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(`https://api.telegram.org/bot${cfg.botToken}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: unknown; description?: string };
  if (!res.ok || data.ok === false) {
    throw new Error(`Telegram ${method} falhou (${res.status}): ${data.description ?? "erro desconhecido"}`);
  }
  return data.result;
}

async function sendMessage(
  cfg: BotConfig,
  chatId: number,
  text: string,
  inlineKeyboard?: { text: string; callback_data: string }[][]
): Promise<void> {
  await telegramApi(cfg, "sendMessage", {
    chat_id: chatId,
    text,
    ...(inlineKeyboard
      ? { reply_markup: { inline_keyboard: inlineKeyboard.map((row) => row.map((b) => ({ text: b.text, callback_data: b.callback_data }))) } }
      : {}),
  });
}

async function sendChatAction(cfg: BotConfig, chatId: number, action: string): Promise<void> {
  await telegramApi(cfg, "sendChatAction", { chat_id: chatId, action }).catch(() => undefined);
}

async function answerCallbackQuery(cfg: BotConfig, id: string): Promise<void> {
  await telegramApi(cfg, "answerCallbackQuery", { callback_query_id: id }).catch(() => undefined);
}

async function downloadTelegramFile(cfg: BotConfig, fileId: string): Promise<Buffer> {
  const file = (await telegramApi(cfg, "getFile", { file_id: fileId })) as { file_path?: string };
  if (!file.file_path) throw new Error("Não consegui baixar o arquivo do Telegram.");
  const res = await fetch(`https://api.telegram.org/file/bot${cfg.botToken}/${file.file_path}`);
  if (!res.ok) throw new Error("Não consegui baixar o arquivo do Telegram.");
  return Buffer.from(await res.arrayBuffer());
}

// --- JWT do usuário (renovado sob demanda, nunca guardado em disco) -------
let cachedJwt: { token: string; expiresAtMs: number } | null = null;
let cachedRefreshToken: string | null = null;

async function getJwt(cfg: BotConfig): Promise<string> {
  const now = Date.now();
  if (cachedJwt && cachedJwt.expiresAtMs - now > 60_000) return cachedJwt.token;
  if (!cachedRefreshToken) {
    try {
      cachedRefreshToken = decryptRefreshToken(cfg.botLinkSecret, cfg.linkedRefreshTokenEnc);
    } catch {
      throw new Error("Não consegui decifrar o vínculo. Refaça o vínculo com `npm run link`.");
    }
  }
  const supabase = createClient(supabaseUrl(), process.env.SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "", {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await supabase.auth.refreshSession({ refresh_token: cachedRefreshToken });
  if (error || !data.session) {
    cachedJwt = null;
    throw new Error("Não consegui renovar o login. Refaça o vínculo com `npm run link`.");
  }
  cachedJwt = { token: data.session.access_token, expiresAtMs: (data.session.expires_at ?? 0) * 1000 };
  return cachedJwt.token;
}

function authHeader(jwt: string): string {
  return `Bearer ${jwt}`;
}

// --- Uso de IA --------------------------------------------------------------
async function logAiUsageFor(cfg: BotConfig, jwt: string, model: string, tokensIn: number, tokensOut: number): Promise<void> {
  const cost_usd = estimateCostUsd(model, tokensIn, tokensOut);
  const result = await runAudited(
    "ai_usage_log",
    authHeader(jwt),
    { source: "telegram-bot", model, tokens_in: tokensIn, tokens_out: tokensOut, cost_usd },
    {},
    logAiUsage
  );
  if (result.status === 429) {
    console.warn("Teto mensal de custo de IA atingido — uso não registrado.");
  } else if (result.status !== 200) {
    console.error(`POST /api/ai-usage falhou (${result.status}) — uso não registrado.`);
  }
}

// --- Fluxo do gasto ----------------------------------------------------------
async function handleExpenseInput(
  cfg: BotConfig,
  auth: Authed,
  jwt: string,
  chatId: number,
  parts: { text?: string; image?: Buffer; audio?: Buffer }
): Promise<void> {
  const today = todayBrasilia();

  // Freio diário (conta chamadas registradas em ai_usage hoje).
  const usedToday = await countAiUsageToday(auth.db, auth.userId);
  if (usedToday >= cfg.aiDailyLimit) {
    await sendMessage(cfg, chatId, `Limite diário de ${cfg.aiDailyLimit} leituras de IA atingido. Tente novamente amanhã.`);
    return;
  }

  // Teto mensal: consulta antes de gastar cota do Gemini.
  try {
    const month = today.slice(0, 7);
    const usage = await monthAiUsageTotals(auth.db, auth.userId, month);
    if (usage.cost_usd >= cfg.aiMonthlyCapUsd) {
      await sendMessage(
        cfg,
        chatId,
        `Teto mensal de custo de IA atingido (US$ ${cfg.aiMonthlyCapUsd.toFixed(2)} em ${month}). ` +
          `Uso até aqui: US$ ${Number(usage.cost_usd).toFixed(4)} em ${usage.calls} leituras.`
      );
      return;
    }
  } catch (err) {
    console.error("Falha ao consultar uso mensal:", err instanceof Error ? err.message : err);
    await sendMessage(cfg, chatId, "Não consegui verificar seu uso de IA agora. Tente novamente em instantes.");
    return;
  }

  await sendChatAction(cfg, chatId, "typing");

  const contents: { text?: string; inlineData?: { mimeType: string; data: string } }[] = [];
  if (parts.image) contents.push({ inlineData: { mimeType: "image/jpeg", data: parts.image.toString("base64") } });
  if (parts.audio) contents.push({ inlineData: { mimeType: "audio/ogg", data: parts.audio.toString("base64") } });
  contents.push({ text: `${geminiPrompt(today)}${parts.text ? `\nMensagem: ${parts.text}` : ""}` });

  let rawText = "";
  let tokensIn = 0;
  let tokensOut = 0;
  try {
    const ai = new GoogleGenAI({ apiKey: cfg.geminiApiKey });
    const response = await ai.models.generateContent({ model: cfg.geminiModel, contents });
    rawText = response.text ?? "";
    tokensIn = response.usageMetadata?.promptTokenCount ?? 0;
    tokensOut = response.usageMetadata?.candidatesTokenCount ?? 0;
  } catch (err) {
    console.error("Gemini falhou:", err instanceof Error ? err.message : err);
    await sendMessage(cfg, chatId, "A IA falhou ao ler isso. Tente novamente.");
    return;
  }

  // Registra o uso mesmo quando o parse falha — a chamada foi feita.
  await logAiUsageFor(cfg, jwt, cfg.geminiModel, tokensIn, tokensOut);

  const parsed = parseExpenseJson(rawText);
  if ("error" in parsed) {
    await sendMessage(cfg, chatId, parsed.error);
    return;
  }

  // A confirmação vive no Supabase (telegram_pending): o webhook não tem
  // memória entre invocações e o Confirmar pode cair noutra instância.
  await savePendingExpense(auth.db, auth.userId, chatId, parsed.expense);
  await sendMessage(cfg, chatId, `Entendi isso — confirma?\n\n${formatExpense(parsed.expense)}`, [
    [
      { text: "✅ Confirmar", callback_data: "confirm" },
      { text: "❌ Cancelar", callback_data: "cancel" },
    ],
  ]);
}

async function handleUsageCommand(cfg: BotConfig, auth: Authed, chatId: number): Promise<void> {
  const month = todayBrasilia().slice(0, 7);
  const usage = await monthAiUsageTotals(auth.db, auth.userId, month);
  await sendMessage(
    cfg,
    chatId,
    `Uso de IA em ${month}:\n${usage.calls} leituras\n${usage.tokens_in} tokens de entrada, ${usage.tokens_out} de saída\nCusto estimado: US$ ${Number(usage.cost_usd).toFixed(4)} (teto: US$ ${cfg.aiMonthlyCapUsd.toFixed(2)})`
  );
}

async function handleCallback(cfg: BotConfig, auth: Authed, jwt: string, query: TelegramCallbackQuery): Promise<void> {
  const chatId = query.message?.chat.id;
  if (chatId === undefined) return;
  await answerCallbackQuery(cfg, query.id);
  if (query.data === "cancel") {
    // Consome o rascunho pendente, se houver, e confirma o cancelamento.
    await takePendingExpense(auth.db, auth.userId, chatId);
    await sendMessage(cfg, chatId, "Cancelado, nada foi salvo.");
    return;
  }
  if (query.data !== "confirm") return;
  const expense: ParsedExpense | null = await takePendingExpense(auth.db, auth.userId, chatId);
  if (!expense) {
    await sendMessage(cfg, chatId, "Nada para confirmar — envie o gasto novamente (a confirmação expira em 30 minutos).");
    return;
  }
  const result = await runAudited("add_transaction", authHeader(jwt), expense as unknown as Record<string, unknown>, {}, addTransaction);
  if (result.status !== 200) {
    const body = result.json as { error?: string };
    await sendMessage(cfg, chatId, `Não consegui salvar: ${body.error ?? "erro desconhecido"}`);
    return;
  }
  await sendMessage(cfg, chatId, `Salvo! ✅\n\n${formatExpense(expense)}`);
}

// --- Entrada do webhook -------------------------------------------------------
function isAllowed(cfg: BotConfig, chatId: number): boolean {
  return String(chatId) === cfg.chatId;
}

/**
 * Processa um update do Telegram. A rota valida o secret do webhook
 * antes de chamar esta função. Erros de configuração/login devolvem
 * mensagens ao usuário quando possível; erros de rede do Telegram são
 * apenas logados (não há como responder).
 */
export async function handleTelegramUpdate(update: TelegramUpdate): Promise<void> {
  const cfg = config();

  if (update.callback_query) {
    const query = update.callback_query;
    const chatId = query.message?.chat.id;
    if (chatId === undefined || !isAllowed(cfg, chatId)) return;
    try {
      const jwt = await getJwt(cfg);
      const auth = await authenticate(authHeader(jwt));
      await handleCallback(cfg, auth, jwt, query);
    } catch (err) {
      console.error("Erro no callback_query:", err instanceof Error ? err.message : err);
    }
    return;
  }

  const msg = update.message;
  if (!msg) return;
  const chatId = msg.chat.id;
  if (!isAllowed(cfg, chatId)) {
    if (msg.text === "/start") {
      await sendMessage(cfg, chatId, "Este bot é privado e só responde ao dono.").catch(() => undefined);
    }
    return;
  }

  const text = msg.text ?? "";
  const command = text.startsWith("/") ? text.split(" ")[0].split("@")[0] : "";

  try {
    if (command === "/start") {
      await sendMessage(
        cfg,
        chatId,
        "Olá! Envie um gasto por texto, foto da nota ou áudio — por exemplo: “gastei 45 no mercado”.\n" +
          "Eu mostro o que entendi e só salvo depois que você confirmar.\n\n" +
          "Comandos: /uso — seu uso de IA no mês."
      );
      return;
    }
    if (command === "/ajuda") {
      await sendMessage(
        cfg,
        chatId,
        "Envie texto, foto ou voz com o gasto. Exemplos:\n• “gastei 45 no mercado”\n• foto do cupom fiscal\n• áudio: “recebi 200 de freelance”\n\nSempre confirmo antes de salvar. /uso mostra seu custo de IA no mês."
      );
      return;
    }

    const jwt = await getJwt(cfg);
    const auth = await authenticate(authHeader(jwt));

    if (command === "/uso") {
      await handleUsageCommand(cfg, auth, chatId);
      return;
    }
    if (command) return; // outro comando: ignora em silêncio.

    if (msg.photo?.length) {
      const largest = msg.photo[msg.photo.length - 1];
      const image = await downloadTelegramFile(cfg, largest.file_id);
      await handleExpenseInput(cfg, auth, jwt, chatId, { image, text: msg.caption });
    } else if (msg.voice) {
      const audio = await downloadTelegramFile(cfg, msg.voice.file_id);
      await handleExpenseInput(cfg, auth, jwt, chatId, { audio });
    } else if (msg.text) {
      await handleExpenseInput(cfg, auth, jwt, chatId, { text: msg.text });
    }
  } catch (err) {
    console.error("Erro ao processar update:", err instanceof Error ? err.message : err);
    await sendMessage(cfg, chatId, "Algo deu errado. Tente novamente.").catch(() => undefined);
  }
}
