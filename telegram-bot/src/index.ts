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
  detectQuery,
  detectSmallTalk,
  formatQueryAnswer,
  humanFallbackText,
  missingValueText,
  smallTalkText,
  type MonthQuery,
  type MonthTotals,
} from "./conversation.js";
import { withGeminiRetry } from "./geminiRetry.js";
import { decryptRefreshToken } from "./linkCrypto.js";
import { OcrUnavailable, ocrImage } from "./ocr.js";
import { DailyUsageStore } from "./usage.js";
import { estimateCostUsd } from "./pricing.js";
import {
  formatExpense,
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
async function backendMonthData(jwt: string, month: string): Promise<MonthTotals> {
  const res = await fetch(`${BACKEND_URL}/api/month-data`, {
    method: "POST",
    headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
    body: JSON.stringify({ month }),
  });
  if (!res.ok) throw new Error(`POST /api/month-data falhou (${res.status}).`);
  const body = (await res.json()) as MonthTotals;
  return {
    totalReceitas: Number(body.totalReceitas ?? 0),
    totalDespesas: Number(body.totalDespesas ?? 0),
    byCategory: Array.isArray(body.byCategory) ? body.byCategory : [],
  };
}

/** Pergunta de consulta sobre o mês (v1.7): dados reais, sem IA. */
async function handleMonthQuery(chatId: number, query: MonthQuery): Promise<void> {
  const month = todayBrasilia().slice(0, 7);
  try {
    const jwt = await getJwt();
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
  return res.json() as Promise<{ id: string }>;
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

const pending = new Map<number, ParsedExpense>();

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

  pending.set(chatId, parsed.expense);
  await bot.sendMessage(chatId, `É isso? Confirma pra mim:\n\n${formatExpense(parsed.expense)}`, {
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
      "Eu mostro o que entendi e só salvo depois que você confirmar. Também respondo perguntas, como “quanto gastei esse mês?” ou “qual meu saldo?”.\n\n" +
      "Comandos: /uso — seu uso de IA no mês."
  );
});

bot.onText(/\/ajuda/, async (msg) => {
  if (!isAllowed(msg.chat.id)) return;
  await bot.sendMessage(
    msg.chat.id,
    "Envie texto, foto ou voz com o gasto. Exemplos:\n• “gastei 45 no mercado”\n• foto do cupom fiscal (leio a foto aqui mesmo, sem mandar para a IA)\n• áudio: “recebi 200 de freelance” (transcrevo e descarto o áudio)\n• extrato em PDF, CSV, OFX ou TXT — ou colado como texto, ou por foto — mostro a lista e só importo depois que você confirmar\n\nTambém respondo perguntas, como “quanto gastei esse mês?” ou “qual meu saldo?”.\n\nSempre confirmo antes de salvar. /uso mostra seu custo de IA no mês."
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
  const expense = pending.get(chatId);
  if (!expense) {
    await bot.sendMessage(chatId, "Nada para confirmar — pode mandar o gasto de novo?");
    return;
  }
  if (query.data === "cancel") {
    pending.delete(chatId);
    await bot.sendMessage(chatId, "Beleza, cancelei — nada foi salvo.");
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
