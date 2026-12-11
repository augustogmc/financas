/**
 * Bot do Telegram como webhook serverless (v1.4).
 *
 * Mesma lógica do bot de polling (telegram-bot/src/index.ts) — texto,
 * foto e voz -> Gemini -> SALVA NA HORA -> botões [Corrigir] [Desfazer]
 * (v1.8.0; antes havia confirmação antes de salvar) -> POST de
 * transação com o JWT do usuário -> Supabase com RLS + audit_logs —
 * adaptada para funções serverless, que não têm memória nem processo
 * persistente:
 *   - Telegram via fetch direto na Bot API (sem node-telegram-bot-api);
 *   - back-end chamado pelo núcleo compartilhado (./backend), sem HTTP
 *     interno e sem BACKEND_URL;
 *   - o gasto já salvo (para corrigir/desfazer por 30 minutos) vive na
 *     tabela telegram_pending (migração 0004), não num Map em memória;
 *   - o freio diário conta as linhas de ai_usage criadas hoje
 *     (countAiUsageToday), não um arquivo local — o arquivo não
 *     sobrevive entre invocações serverless;
 *   - o JWT é renovado do refresh token cifrado (linkCrypto) e guardado
 *     em cache de módulo apenas até expirar.
 *
 * VÍNCULO POR CHAT (v1.4, migração 0005): acabou o vínculo único por
 * env. Cada chat autorizado tem o próprio vínculo em telegram_links
 * (refresh token cifrado). O webhook resolve o vínculo pela função
 * get_telegram_link_by_chat(chat_id); sem vínculo, o bot explica como
 * vincular (app: Conta > Vincular Telegram, depois /vincular CÓDIGO)
 * e não processa gastos. O comando /vincular consome o código gerado
 * no app (consume_link_code) e grava o vínculo. As envs legadas
 * TELEGRAM_CHAT_ID e TELEGRAM_LINKED_REFRESH_TOKEN_ENC são ignoradas.
 *
 * CASAS (v1.4): o usuário vinculado pertence a uma casa. Quem só pode
 * consultar (can_add=false) pode usar /uso, mas o bot recusa criar
 * gastos — antes mesmo de gastar cota do Gemini.
 *
 * ONBOARDING (v1.5): ao vincular, o bot oferece configurar a conta em
 * 3 perguntas (renda, custos fixos, meta). O estado vive na tabela
 * telegram_onboarding (migração 0007) — passo atual + respostas em
 * jsonb — porque o webhook não tem memória. A máquina de estados é
 * pura e testável (telegram-bot/src/onboarding.ts); este arquivo só
 * orquestra: carrega o estado, aplica a transição, persiste e envia.
 * Enquanto o onboarding está ativo (qualquer passo exceto "welcome"),
 * texto/foto/voz NÃO são interpretados como gasto: texto responde à
 * pergunta atual e o resto recebe o pedido para concluir ou cancelar.
 * Nada é salvo em profiles/budgets/goals antes do "Salvar tudo" do
 * resumo — o salvamento passa por runAudited (saveOnboarding) com o
 * JWT do usuário. Quem só consulta não faz onboarding.
 *
 * PRIVACIDADE (v1.6): nada do que identifica o usuário vai para a IA.
 * - Texto: mascarado (telegram-bot/src/anonymize.ts — CPF, CNPJ,
 *   cartão, conta, telefone, e-mail, CEP, PIX, RG + e-mails da casa)
 *   antes de montar o `contents` do Gemini.
 * - Foto: NUNCA enviada ao Gemini. OCR local (tesseract.js) lê o
 *   cupom e só o texto mascarado segue. Se o OCR falhar, o bot pede
 *   o gasto como texto — nunca manda a imagem.
 * - Voz: vai ao Gemini SÓ para transcrever (áudio é biométrico e não
 *   dá para anonimizar antes da transcrição); o texto transcrito é
 *   mascarado antes de qualquer outro uso da IA. O buffer de áudio
 *   vive só em memória e é descartado logo após a transcrição.
 * - Documento/extrato (PDF, CSV, OFX, TXT): texto extraído 100%
 *   localmente, mascarado, e só então o texto mascarado vai ao Gemini
 *   para extrair a lista de transações. A importação só salva após
 *   confirmação, com dedupe (migração 0008: telegram_imports).
 * - Extrato COLADO como texto (v1.6.1): 3 ou mais linhas com data +
 *   valor são detectadas (looksLikeStatement, em
 *   telegram-bot/src/statement.ts) e desviadas para o mesmo fluxo de
 *   importação do documento. Texto grande demais vira pedido para
 *   enviar como arquivo.
 * - Extrato por FOTO (v1.6.3): depois do OCR + máscara, o texto é
 *   classificado — se for extrato, desvia para a importação; foto de
 *   cupom/nota única continua no fluxo de gasto único.
 * - Perguntar o que falta (v1.6.3): o resumo da importação mostra
 *   quantos lançamentos não puderam ser lidos e a seção "Falta
 *   informação" — itens sem tipo e/ou com categoria "Outros" ganham
 *   botões para definir o que falta (callbacks "imp_fix:*"). Só
 *   importa quando não faltar nada; o rascunho é atualizado por
 *   delete+reinsert (a tabela não tem política de update).
 * - MAIS HUMANO (v1.7, telegram-bot/src/conversation.ts — puro e
 *   determinístico, SEM chamada de IA): saudações ("oi", "bom dia")
 *   e agradecimentos recebem resposta de verdade; perguntas sobre o
 *   mês ("quanto gastei esse mês?", "qual meu saldo?", "quanto
 *   gastei com mercado esse mês?") são respondidas com os dados
 *   reais da casa via getMonthData (leitura com o JWT do usuário;
 *   viewer pode consultar); e o fallback antigo ("Não consegui
 *   extrair o valor...") sumiu — quando o texto não é gasto,
 *   extrato, saudação, pergunta, comando ou onboarding, o bot
 *   pergunta o que a pessoa queria. As mensagens principais
 * - VÍNCULO QUE NÃO DESCONECTA (v1.7.1, telegram-bot/src/refreshLock.ts
 *   + migração 0009): a renovação do JWT usa lock distribuído por chat
 *   (claim atômico no banco) — só uma instância serverless renova com
 *   o token armazenado por vez, porque o Supabase rotaciona o refresh
 *   token e revoga a família inteira se o token antigo for reutilizado
 *   (foi o que quebrou o vínculo em 2026-12-07). O token rotacionado é
 *   persistido pela RPC de complete (sem depender de JWT/RLS) e, em
 *   último caso, pelo upsert legado; falha ao persistir é registrada em
 *   voz alta e o vínculo nunca é apagado por falha de renovação.
 *   (confirmação, cancelamento, erros de foto/voz) ficaram mais
 *   curtas e conversacionais, sem mudar o sentido nem os botões.
 * - Retry (v1.6.1): erro transitório do Gemini (503, overloaded,
 *   UNAVAILABLE, 429) ganha UMA tentativa extra no gasto único e no
 *   extrato; 400 e erros de parse não são retentados. Cada tentativa
 *   que devolve uso é registrada em ai_usage.
 * - NENHUM byte de imagem, áudio ou documento é persistido: nada em
 *   Storage, nenhuma coluna com bytes, nenhum arquivo em disco, nada
 *   em logs. Só a informação extraída vira transação/meta/orçamento.
 * - Nomes soltos em texto livre ("paguei 50 pro João") NÃO são
 *   mascaráveis por regex — limite documentado no README.
 *
 * Regras reaproveitadas sem duplicar: parse e prompt do Gemini
 * (telegram-bot/src/parse.ts), preços (telegram-bot/src/pricing.ts) e
 * cifra do vínculo (telegram-bot/src/linkCrypto.ts).
 *
 * SEGURANÇA:
 * - A rota (src/app/api/telegram/webhook/route.ts) valida o header
 *   X-Telegram-Bot-Api-Secret-Token antes de chamar qualquer função
 *   daqui; sem o segredo, nada é processado.
 * - Só responde a chats com vínculo em telegram_links. Qualquer outro
 *   chat recebe só a explicação de como vincular.
 * - NUNCA usamos service_role. O bot só age com o JWT do usuário
 *   renovado do vínculo; o RLS isola os dados.
 * - Segredos só em variáveis de ambiente, nunca no código e nunca no
 *   git. Este módulo nunca chama process.exit.
 */
import { GoogleGenAI } from "@google/genai";
import { createClient } from "@supabase/supabase-js";
import { anonymizeText, buildExpenseContents } from "../../../telegram-bot/src/anonymize.js";
import { withGeminiRetry } from "../../../telegram-bot/src/geminiRetry.js";
import { decryptRefreshToken, encryptRefreshToken } from "../../../telegram-bot/src/linkCrypto.js";
import { OcrUnavailable, ocrImage } from "../../../telegram-bot/src/ocr.js";
import {
  geminiPrompt,
  geminiStatementPrompt,
  geminiTranscribePrompt,
  formatBRL,
  parseExpenseJson,
  parseStatementJson,
  todayBrasilia,
  type ParsedExpense,
} from "../../../telegram-bot/src/parse.js";
import { estimateCostUsd } from "../../../telegram-bot/src/pricing.js";
import {
  MAX_DOCUMENT_BYTES,
  MAX_PASTED_STATEMENT_CHARS,
  classifyTextMessage,
  detectDocumentKind,
  extractDocumentLines,
  formatImportSummaryDetailed,
} from "../../../telegram-bot/src/statement.js";
import {
  applyFix,
  buildCategoryKeyboard,
  buildImportKeyboard,
  buildTypeKeyboard,
  missingFixes,
  txNeedsType,
  type InlineButton,
} from "../../../telegram-bot/src/importFix.js";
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
} from "../../../telegram-bot/src/conversation.js";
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
  parseFixValue,
  savedMessageText,
  savedOneLiner,
  savedPlanMessageText,
  type ExpenseSaveState,
  type FixPatch,
} from "../../../telegram-bot/src/saveFix.js";
import {
  RECURRENCE_PREFIX,
  findRecurrenceForExpense,
  recurrenceCreatedText,
  recurrenceQuestionLine,
  type Recurrence,
} from "../../../telegram-bot/src/recurrence.js";
import { parseInstallmentMention } from "../../../telegram-bot/src/installments.js";
import {
  appendRadarLines,
  radarSaveAlerts,
  type RadarBudget,
  type RadarTransaction,
} from "../../../telegram-bot/src/radar.js";
import {
  formatProgress,
  type OnboardingProgress,
} from "../../../telegram-bot/src/onboardingProgress.js";
import {
  billsToRemind,
  formatBillsList,
  type FixedBill,
} from "../../../telegram-bot/src/fixedBills.js";
import { refreshJwtWithLock } from "../../../telegram-bot/src/refreshLock.js";
import {
  VIEWER_MSG,
  alreadyConfiguredText,
  applyOnboardingCallback,
  applyOnboardingText,
  buildSavePayload,
  isFullyConfigured,
  parseOnboardingRow,
  renderOnboardingStep,
  startOnboardingState,
  summaryText,
  welcomeOfferText,
  type OnboardingState,
} from "../../../telegram-bot/src/onboarding.js";
import {
  addTransaction,
  authenticate,
  claimTelegramRefreshLock,
  completeTelegramRefresh,
  consumeTelegramLinkCode,
  countAiUsageToday,
  createInstallmentPlan,
  createFixedBillFromRecurrence,
  currentMonth,
  deleteExpenseState,
  deleteImportDraft,
  deleteInstallmentPlan,
  deleteOnboardingState,
  deleteTransaction,
  exportAccountData,
  fetchTelegramLinkByChat,
  getExpenseState,
  getExportCsv,
  getGoalProgress,
  getImportDraft,
  getKnownIdentifiers,
  getMonthData,
  getMonthlyReport,
  getOnboardingContext,
  getOnboardingProgress,
  getOnboardingState,
  getPluggyBalances,
  getProjection,
  getRecurrences,
  importTransactions,
  listFixedBills,
  logAiUsage,
  markFixedBillPaid,
  monthAiUsageTotals,
  releaseTelegramRefreshLock,
  remindFixedBills,
  runAudited,
  saveExpenseState,
  saveImportDraft,
  saveOnboarding,
  saveOnboardingState,
  simulatePurchase,
  takeImportDraft,
  updateTransaction,
  type Authed,
  type TelegramLink,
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
  document?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number };
}

export interface TelegramCallbackQuery {
  id: string;
  data?: string;
  message?: { message_id: number; chat: { id: number } };
}

// --- Destino das mensagens (v1.31.0: chat no site) ------------------------
// O núcleo sempre falou só com o Telegram (sendMessage -> Bot API). O chat
// no site usa o MESMO núcleo, mas as respostas voltam como JSON em vez de
// irem para a Bot API: quando cfg.sink está presente, sendMessage,
// sendDocument e as edições despacham para ele; answerCallbackQuery e o
// "digitando" viram no-op. Nada muda no caminho do Telegram (sink ausente).
export interface BotSink {
  sendText(text: string, buttons?: InlineButton[][]): Promise<void>;
  sendDocument?(filename: string, content: string, caption: string, mime?: string): Promise<void>;
}

// --- Configuração (leitura preguiçosa; nada é exigido na importação) ------
interface BotConfig {
  botToken: string;
  geminiApiKey: string;
  botLinkSecret: string;
  geminiModel: string;
  aiMonthlyCapUsd: number;
  aiDailyLimit: number;
  /** Destino das respostas (só o chat no site define; Telegram não usa). */
  sink?: BotSink;
  /** Origem registrada em ai_usage: "telegram-bot" ou "web-chat". O
   * limite diário e o teto mensal são COMPARTILHADOS entre os dois canais
   * (countAiUsageToday/monthAiUsageTotals não filtram por origem). */
  usageSource?: string;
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
    geminiApiKey: required("GEMINI_API_KEY"),
    botLinkSecret: secret,
    geminiModel: process.env.GEMINI_MODEL ?? "gemini-3.5-flash-lite",
    aiMonthlyCapUsd: Number(process.env.AI_MONTHLY_CAP_USD ?? "1.00"),
    aiDailyLimit: Number(process.env.AI_DAILY_LIMIT ?? "20"),
  };
}

function supabaseUrl(): string {
  return process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
}

function supabaseAnonKey(): string {
  return process.env.SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "";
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
  // v1.31.0: chat no site — a resposta vai para o coletor em vez da Bot API.
  if (cfg.sink) {
    await cfg.sink.sendText(text, inlineKeyboard);
    return;
  }
  await telegramApi(cfg, "sendMessage", {
    chat_id: chatId,
    text,
    ...(inlineKeyboard
      ? { reply_markup: { inline_keyboard: inlineKeyboard.map((row) => row.map((b) => ({ text: b.text, callback_data: b.callback_data }))) } }
      : {}),
  });
}

async function sendChatAction(cfg: BotConfig, chatId: number, action: string): Promise<void> {
  if (cfg.sink) return; // sem "digitando" no chat no site.
  await telegramApi(cfg, "sendChatAction", { chat_id: chatId, action }).catch(() => undefined);
}

/** Envia um arquivo como documento (v1.24.0: exportação CSV; v1.25.0:
 * exportação JSON da conta). O Telegram exige multipart/form-data; o
 * fetch nativo com FormData monta o boundary sozinho. */
async function sendDocument(
  cfg: BotConfig,
  chatId: number,
  filename: string,
  content: string,
  caption: string,
  contentType = "text/csv"
): Promise<void> {
  // v1.31.0: chat no site — o arquivo volta no JSON para o painel oferecer o download.
  if (cfg.sink?.sendDocument) {
    await cfg.sink.sendDocument(filename, content, caption, contentType);
    return;
  }
  if (cfg.sink) throw new Error("O destino não aceita documentos.");
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("caption", caption);
  form.append("document", new Blob([content], { type: contentType }), filename);
  const res = await fetch(`https://api.telegram.org/bot${cfg.botToken}/sendDocument`, {
    method: "POST",
    body: form,
  });
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string };
  if (!res.ok || data.ok === false) {
    throw new Error(`Telegram sendDocument falhou (${res.status}): ${data.description ?? "erro desconhecido"}`);
  }
}

async function answerCallbackQuery(cfg: BotConfig, id: string): Promise<void> {
  if (cfg.sink) return; // sem confirmação de botão no chat no site.
  await telegramApi(cfg, "answerCallbackQuery", { callback_query_id: id }).catch(() => undefined);
}

async function downloadTelegramFile(cfg: BotConfig, fileId: string): Promise<Buffer> {
  const file = (await telegramApi(cfg, "getFile", { file_id: fileId })) as { file_path?: string };
  if (!file.file_path) throw new Error("Não consegui baixar o arquivo do Telegram.");
  const res = await fetch(`https://api.telegram.org/file/bot${cfg.botToken}/${file.file_path}`);
  if (!res.ok) throw new Error("Não consegui baixar o arquivo do Telegram.");
  return Buffer.from(await res.arrayBuffer());
}

const LINK_INSTRUCTIONS =
  "Para usar o bot, vincule sua conta do app:\n" +
  "1. No app, abra a aba Conta e toque em “Vincular Telegram”.\n" +
  "2. Envie aqui: /vincular CÓDIGO (o código vale 10 minutos).";

// --- JWT do usuário (renovado sob demanda, nunca guardado em disco) -------
// Cache por chat (a instância serverless pode atender vários chats).
// Guarda só o JWT e o refresh token em claro em memória, até expirar.
const jwtCache = new Map<number, { token: string; expiresAtMs: number; refreshToken: string }>();
// Renovações em andamento por chat NESTA instância: mensagens
// concorrentes compartilham UMA renovação em vez de disparar várias.
const refreshInFlight = new Map<
  number,
  Promise<{ token: string; expiresAtMs: number; refreshToken: string }>
>();

/**
 * Renovação direta SEM lock — usada SÓ pelo /vincular. Ali o token vem
 * do código recém-consumido (nunca usado para refresh) e o vínculo
 * ainda não existe no banco (o upsert que cria a linha vem depois), ou
 * seja: não há linha para travar nem token armazenado em disputa. O
 * token rotacionado é persistido pelo upsert do /vincular, como antes.
 */
async function refreshJwtDirect(
  refreshToken: string
): Promise<{ token: string; expiresAtMs: number; refreshToken: string }> {
  const supabase = createClient(supabaseUrl(), supabaseAnonKey(), {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await supabase.auth.refreshSession({ refresh_token: refreshToken });
  if (error || !data.session) {
    throw new Error("Não consegui renovar o login. Vincule novamente: /vincular com um código novo do app.");
  }
  return {
    token: data.session.access_token,
    expiresAtMs: (data.session.expires_at ?? 0) * 1000,
    refreshToken: data.session.refresh_token ?? refreshToken,
  };
}

/**
 * Renova o JWT do vínculo com lock distribuído (v1.7.1 — o lock vive em
 * telegram-bot/src/refreshLock.ts, as RPCs em backend.ts, migração 0009).
 * Só uma instância serverless renova com o token armazenado por vez:
 * sem isso, duas renovações paralelas com o mesmo token antigo fazem o
 * Supabase revogar a família de tokens e o vínculo quebra para sempre
 * (2026-12-07). A causa exata do Supabase vai para o log; o usuário
 * continua vendo só o pedido para vincular novamente.
 */
async function refreshJwt(
  cfg: BotConfig,
  chatId: number,
  userId: string
): Promise<{ token: string; expiresAtMs: number; refreshToken: string }> {
  const supabase = createClient(supabaseUrl(), supabaseAnonKey(), {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return refreshJwtWithLock({
    claimLock: (lockSeconds) => claimTelegramRefreshLock(chatId, lockSeconds),
    completeLock: (lockId, newEnc) => completeTelegramRefresh(chatId, lockId, newEnc),
    releaseLock: (lockId) => releaseTelegramRefreshLock(chatId, lockId).then(() => undefined),
    readStoredTokenEnc: async () => {
      const link = await fetchTelegramLinkByChat(chatId);
      return link?.refreshTokenEnc ?? null;
    },
    refreshSession: async (refreshToken) => {
      const { data, error } = await supabase.auth.refreshSession({ refresh_token: refreshToken });
      if (error || !data.session) {
        throw new Error(
          error
            ? `refreshSession falhou: ${error.message} (status ${error.status})`
            : "refreshSession não devolveu sessão."
        );
      }
      return {
        accessToken: data.session.access_token,
        expiresAtMs: (data.session.expires_at ?? 0) * 1000,
        nextRefreshToken: data.session.refresh_token ?? refreshToken,
      };
    },
    // Último recurso para persistir o token rotacionado (upsert com o
    // JWT novo + RLS) quando a RPC de complete falha.
    persistRotatedTokenLegacy: async (newEnc, accessToken) => {
      const authed = createClient(supabaseUrl(), supabaseAnonKey(), {
        auth: { persistSession: false, autoRefreshToken: false },
        global: { headers: { Authorization: `Bearer ${accessToken}` } },
      });
      const { error: upErr } = await authed.from("telegram_links").upsert(
        {
          chat_id: chatId,
          user_id: userId,
          refresh_token_enc: newEnc,
        },
        { onConflict: "chat_id" }
      );
      if (upErr) {
        console.error("Falha ao atualizar o vínculo rotacionado (legado):", upErr.message);
        return false;
      }
      return true;
    },
    decrypt: (enc) => decryptRefreshToken(cfg.botLinkSecret, enc),
    encrypt: (token) => encryptRefreshToken(cfg.botLinkSecret, token),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    logError: (message) => console.error(message),
    logWarn: (message) => console.warn(message),
  });
}

async function getJwt(cfg: BotConfig, chatId: number, link: TelegramLink): Promise<string> {
  const now = Date.now();
  const cached = jwtCache.get(chatId);
  if (cached && cached.expiresAtMs - now > 60_000) return cached.token;
  const inFlight = refreshInFlight.get(chatId);
  if (inFlight) {
    const entry = await inFlight;
    return entry.token;
  }
  const p = refreshJwt(cfg, chatId, link.userId);
  refreshInFlight.set(chatId, p);
  try {
    const entry = await p;
    jwtCache.set(chatId, entry);
    return entry.token;
  } catch (err) {
    jwtCache.delete(chatId);
    throw err;
  } finally {
    if (refreshInFlight.get(chatId) === p) refreshInFlight.delete(chatId);
  }
}

function authHeader(jwt: string): string {
  return `Bearer ${jwt}`;
}

/** Resolve o vínculo do chat e autentica. null = chat sem vínculo. */
async function getLinkedAuth(
  cfg: BotConfig,
  chatId: number
): Promise<{ jwt: string; auth: Authed } | null> {
  const link = await fetchTelegramLinkByChat(chatId);
  if (!link) return null;
  const jwt = await getJwt(cfg, chatId, link);
  const auth = await authenticate(authHeader(jwt));
  return { jwt, auth };
}

// --- Uso de IA --------------------------------------------------------------
async function logAiUsageFor(cfg: BotConfig, jwt: string, model: string, tokensIn: number, tokensOut: number): Promise<void> {
  const cost_usd = estimateCostUsd(model, tokensIn, tokensOut);
  const result = await runAudited(
    "ai_usage_log",
    authHeader(jwt),
    { source: cfg.usageSource ?? "telegram-bot", model, tokens_in: tokensIn, tokens_out: tokensOut, cost_usd },
    {},
    logAiUsage
  );
  if (result.status === 429) {
    console.warn("Teto mensal de custo de IA atingido — uso não registrado.");
  } else if (result.status !== 200) {
    console.error(`POST /api/ai-usage falhou (${result.status}) — uso não registrado.`);
  }
}

// --- Fluxo do gasto (v1.6: anonimizado) --------------------------------------
// Freios de IA (diário + teto mensal), reutilizados pelo gasto e pelo
// extrato. Devolve false (e já avisa o usuário) quando bloqueado.
// `callsNeeded`: a voz gasta 2 chamadas (transcrever + extrair).
async function aiLimitsOk(
  cfg: BotConfig,
  auth: Authed,
  chatId: number,
  callsNeeded = 1
): Promise<boolean> {
  const today = todayBrasilia();
  const usedToday = await countAiUsageToday(auth.db, auth.userId);
  if (usedToday + callsNeeded > cfg.aiDailyLimit) {
    await sendMessage(cfg, chatId, `Limite diário de ${cfg.aiDailyLimit} leituras de IA atingido. Tente novamente amanhã.`);
    return false;
  }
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
      return false;
    }
  } catch (err) {
    console.error("Falha ao consultar uso mensal:", err instanceof Error ? err.message : err);
    await sendMessage(cfg, chatId, "Não consegui verificar seu uso de IA agora. Tente novamente em instantes.");
    return false;
  }
  return true;
}

/** Uma chamada de TEXTO ao Gemini. Só texto já mascarado entra aqui.
 * Erro transitório (503/overloaded/429): UMA tentativa extra. */
async function callGeminiText(
  cfg: BotConfig,
  prompt: string,
  maskedText: string
): Promise<{ text: string; tokensIn: number; tokensOut: number }> {
  const ai = new GoogleGenAI({ apiKey: cfg.geminiApiKey });
  const response = await withGeminiRetry(() =>
    ai.models.generateContent({
      model: cfg.geminiModel,
      contents: buildExpenseContents(prompt, maskedText),
    })
  );
  return {
    text: response.text ?? "",
    tokensIn: response.usageMetadata?.promptTokenCount ?? 0,
    tokensOut: response.usageMetadata?.candidatesTokenCount ?? 0,
  };
}

/**
 * Transcreve um áudio (o ÚNICO uso de bytes de áudio na IA). O buffer é
 * descartado por quem chama, logo após esta chamada. Devolve o texto
 * transcrito — que ainda será MASCARADO antes de qualquer outro uso da IA.
 */
async function transcribeAudio(
  cfg: BotConfig,
  audio: Buffer
): Promise<{ text: string; tokensIn: number; tokensOut: number }> {
  const ai = new GoogleGenAI({ apiKey: cfg.geminiApiKey });
  const response = await withGeminiRetry(() =>
    ai.models.generateContent({
      model: cfg.geminiModel,
      contents: [
        { inlineData: { mimeType: "audio/ogg", data: audio.toString("base64") } },
        { text: geminiTranscribePrompt() },
      ],
    })
  );
  return {
    text: response.text ?? "",
    tokensIn: response.usageMetadata?.promptTokenCount ?? 0,
    tokensOut: response.usageMetadata?.candidatesTokenCount ?? 0,
  };
}

async function handleExpenseInput(
  cfg: BotConfig,
  auth: Authed,
  jwt: string,
  chatId: number,
  parts: { text?: string; image?: Buffer; audio?: Buffer }
): Promise<void> {
  // Quem só consulta não gasta cota do Gemini: recusa antes de tudo.
  if (auth.household.role !== "owner" && !auth.household.can_add) {
    await sendMessage(
      cfg,
      chatId,
      "Você só pode consultar esta casa — não pode adicionar lançamentos. Peça ao dono para liberar a adição."
    );
    return;
  }

  const today = todayBrasilia();
  const callsNeeded = parts.audio ? 2 : 1; // voz: transcrever + extrair.
  if (!(await aiLimitsOk(cfg, auth, chatId, callsNeeded))) return;

  // Identificadores conhecidos (e-mails da casa) para mascarar junto.
  const identifiers = await getKnownIdentifiers(auth);

  await sendChatAction(cfg, chatId, "typing");

  // Prepara o TEXTO MASCARADO — a única coisa que a extração vê.
  let maskedText = "";
  if (parts.audio) {
    // Voz: transcreve, descarta o áudio IMEDIATAMENTE, mascara o texto.
    // O áudio é biométrico e não pode ser anonimizado antes da
    // transcrição — vai ao Google só para transcrever e é descartado.
    let audio: Buffer | null = parts.audio;
    try {
      const t = await transcribeAudio(cfg, audio);
      await logAiUsageFor(cfg, jwt, cfg.geminiModel, t.tokensIn, t.tokensOut);
      const transcript = (t.text ?? "").trim();
      if (!transcript || transcript === "[sem fala]") {
        await sendMessage(cfg, chatId, "Não consegui ouvir nada nesse áudio. Pode me mandar o gasto como texto? Por exemplo: “gastei 45 no mercado”.");
        return;
      }
      maskedText = anonymizeText(transcript, identifiers);
    } catch (err) {
      console.error("Transcrição falhou:", err instanceof Error ? err.message : err);
      await sendMessage(cfg, chatId, "Não consegui ouvir esse áudio. Pode mandar o gasto como texto?");
      return;
    } finally {
      audio = null; // buffer descartado: nunca é gravado nem reutilizado.
    }
  } else if (parts.image) {
    // Foto: OCR LOCAL — a imagem nunca vai para o Gemini. Se o OCR
    // falhar, pede texto em vez de mandar a foto.
    let image: Buffer | null = parts.image;
    try {
      const ocrText = await ocrImage(image);
      const combined = [ocrText, parts.text ?? ""].filter(Boolean).join("\n");
      if (!combined.trim()) {
        await sendMessage(cfg, chatId, "Não consegui ler nada nessa foto. Pode me mandar o gasto como texto? Por exemplo: “gastei 45 no mercado”.");
        return;
      }
      maskedText = anonymizeText(combined, identifiers);
    } catch (err) {
      if (err instanceof OcrUnavailable) {
        await sendMessage(
          cfg,
          chatId,
          "Não consegui ler essa foto por aqui. Pode me mandar o gasto como texto? Por exemplo: “gastei 45 no mercado”."
        );
        return;
      }
      console.error("OCR falhou:", err instanceof Error ? err.message : err);
      await sendMessage(cfg, chatId, "Não consegui ler essa foto. Pode mandar o gasto como texto?");
      return;
    } finally {
      image = null; // buffer descartado: nunca é gravado nem reutilizado.
    }
  } else if (parts.text) {
    maskedText = anonymizeText(parts.text, identifiers);
  }
  if (!maskedText.trim()) {
    await sendMessage(cfg, chatId, "Não entendi — pode me mandar o gasto como texto? Por exemplo: “gastei 45 no mercado”.");
    return;
  }

  // Foto de extrato (v1.6.3): o OCR leu vários lançamentos — desvia
  // para a importação em vez da extração de gasto único. Foto de
  // cupom/nota única não casa no detector e segue abaixo, como antes.
  // (O limite de IA já foi verificado acima: a importação usa 1 chamada.)
  if (parts.image && classifyTextMessage(maskedText) === "statement") {
    await handleStatementLines(cfg, auth, jwt, chatId, maskedText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
    return;
  }

  let rawText = "";
  let tokensIn = 0;
  let tokensOut = 0;
  try {
    const r = await callGeminiText(cfg, geminiPrompt(today), maskedText);
    rawText = r.text;
    tokensIn = r.tokensIn;
    tokensOut = r.tokensOut;
  } catch (err) {
    console.error("Gemini falhou:", err instanceof Error ? err.message : err);
    await sendMessage(cfg, chatId, "Não consegui ler isso agora. Pode tentar de novo?");
    return;
  }

  // Registra o uso mesmo quando o parse falha — a chamada foi feita.
  await logAiUsageFor(cfg, jwt, cfg.geminiModel, tokensIn, tokensOut);

  const parsed = parseExpenseJson(rawText);
  if ("error" in parsed) {
    // v1.7: a frase pronta antiga ("Não consegui extrair o valor...")
    // não é mais enviada. Sem valor, pergunta o valor; sem entender
    // nada, pergunta o que a pessoa queria — em vez de repetir o erro.
    await sendMessage(cfg, chatId, parsed.code === "no_value" ? missingValueText() : humanFallbackText());
    return;
  }

  // v1.8.0: o bot SALVA o gasto na hora (com auditoria) e guarda o
  // estado em telegram_pending por 30 minutos, para corrigir ou
  // desfazer com os botões [Corrigir] [Desfazer]. Não há mais
  // confirmação antes de salvar no gasto único.
  if (auth.household.role !== "owner" && !auth.household.can_add) {
    await sendMessage(
      cfg,
      chatId,
      "Você só pode consultar esta casa — não pode adicionar lançamentos. Peça ao dono para liberar a adição."
    );
    return;
  }
  // v1.13.0: parcelamento no texto ("comprei geladeira 1200 em 12x").
  // A contagem é determinística (sem IA); o valor total, a descrição e
  // a categoria vêm do gasto extraído pelo Gemini. Só despesa parcela.
  const installments = parsed.expense.type === "despesa" ? parseInstallmentMention(maskedText) : null;
  if (installments !== null) {
    const planResult = await runAudited(
      "create_installment_plan",
      authHeader(jwt),
      {
        description: parsed.expense.description,
        total_amount: parsed.expense.amount,
        installments,
        category: parsed.expense.category,
        start_date: parsed.expense.date,
      },
      {},
      createInstallmentPlan
    );
    if (planResult.status !== 200) {
      const body = planResult.json as { error?: string };
      await sendMessage(cfg, chatId, `Não consegui salvar o parcelamento: ${body.error ?? "erro desconhecido"}`);
      return;
    }
    const created = planResult.json as { plan: { id: string }; transactions: { id: string; amount: number }[] };
    const firstTx = created.transactions[0];
    const installmentExpense = {
      ...parsed.expense,
      amount: firstTx?.amount ?? Math.round((parsed.expense.amount / installments) * 100) / 100,
    };
    try {
      await saveExpenseState(auth.db, auth.userId, chatId, {
        kind: "saved",
        transactionId: firstTx?.id ?? "",
        expense: installmentExpense,
        createdAtMs: Date.now(),
        installmentPlanId: created.plan.id,
        installmentsTotal: installments,
        installmentTotalAmount: parsed.expense.amount,
      });
    } catch (err) {
      console.error("Falha ao gravar o estado do plano parcelado:", err instanceof Error ? err.message : err);
    }
    await sendMessage(
      cfg,
      chatId,
      savedPlanMessageText(installmentExpense, installments, parsed.expense.amount),
      buildSavedPlanKeyboard()
    );
    return;
  }

  const result = await runAudited("add_transaction", authHeader(jwt), parsed.expense as unknown as Record<string, unknown>, {}, addTransaction);
  if (result.status !== 200) {
    const body = result.json as { error?: string };
    await sendMessage(cfg, chatId, `Não consegui salvar: ${body.error ?? "erro desconhecido"}`);
    return;
  }
  const saved = result.json as { id: string };
  try {
    await saveExpenseState(auth.db, auth.userId, chatId, {
      kind: "saved",
      transactionId: saved.id,
      expense: parsed.expense,
      createdAtMs: Date.now(),
    });
  } catch (err) {
    // O lançamento já foi salvo; sem o estado só perde o
    // corrigir/desfazer pelo bot (o app continua editando). Loga e segue.
    console.error("Falha ao gravar o estado do gasto salvo:", err instanceof Error ? err.message : err);
  }
  // v1.11a (radar): alertas determinísticos na hora de salvar — duplicada,
  // orçamento e ritmo de essenciais. Nunca quebra a resposta do salvamento:
  // se a consulta falhar, manda a mensagem simples.
  let radarText = savedMessageText(parsed.expense);
  let radarKeyboard = buildSavedKeyboard();
  try {
    const { result } = await getMonthData(auth, { month: currentMonth() }, {});
    const monthData = result as {
      transactions: RadarTransaction[];
      byCategory: { category: string; total: number }[];
      budgets: RadarBudget[];
    };
    const alerts = radarSaveAlerts(parsed.expense, monthData, saved.id, todayBrasilia());
    radarText = appendRadarLines(radarText, alerts.lines);
    if (alerts.duplicate) radarKeyboard = buildSavedKeyboardWithKeep();
  } catch (err) {
    console.error("Radar falhou (seguindo sem alertas):", err instanceof Error ? err.message : err);
  }
  // v1.19.0 (recorrências): se o gasto que acabou de entrar casa com
  // uma despesa que se repete todo mês e ainda não virou conta fixa, a
  // resposta ganha a pergunta de criar a conta fixa. Nunca quebra o
  // salvamento: se a consulta falhar, manda a mensagem simples.
  if (parsed.expense.type === "despesa") {
    try {
      const { result } = await getRecurrences(auth, {}, {});
      const match = findRecurrenceForExpense((result ?? []) as Recurrence[], parsed.expense);
      if (match) {
        const baseText = radarText;
        radarText = `${baseText}\n\n${recurrenceQuestionLine()}`;
        radarKeyboard = appendRecurrenceRow(radarKeyboard);
        await saveExpenseState(auth.db, auth.userId, chatId, {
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
  await sendMessage(cfg, chatId, radarText, radarKeyboard);
}

// --- Extrato (v1.6 documento, v1.6.1 texto colado, v1.6.3 foto) ---------
// O fluxo é o MESMO para documento (PDF, CSV, OFX, TXT), extrato colado
// como texto e foto de extrato: linhas -> texto mascarado -> Gemini
// extrai a LISTA -> resumo com o que falta + [Importar tudo ✅] /
// [Cancelar]. Nada é salvo antes da confirmação (rascunho em
// telegram_imports, com dedupe no Confirmar). Quem chama já verificou
// permissão (can_add) e limites de IA.
async function handleStatementLines(
  cfg: BotConfig,
  auth: Authed,
  jwt: string,
  chatId: number,
  lines: string[]
): Promise<void> {
  const identifiers = await getKnownIdentifiers(auth);
  await sendChatAction(cfg, chatId, "typing");

  const maskedText = anonymizeText(lines.join("\n"), identifiers);
  if (!maskedText.trim()) {
    await sendMessage(cfg, chatId, "Não encontrei texto nesse extrato. Pode mandar outro extrato ou lançar os gastos um a um como texto.");
    return;
  }
  let rawText = "";
  try {
    const r = await callGeminiText(cfg, geminiStatementPrompt(todayBrasilia()), maskedText);
    rawText = r.text;
    // Registra o uso mesmo quando o parse falha — a chamada foi feita.
    await logAiUsageFor(cfg, jwt, cfg.geminiModel, r.tokensIn, r.tokensOut);
  } catch (err) {
    console.error("Gemini falhou no extrato:", err instanceof Error ? err.message : err);
    await sendMessage(cfg, chatId, "Não consegui ler esse extrato agora. Pode tentar de novo?");
    return;
  }

  const parsed = parseStatementJson(rawText);
  if ("error" in parsed) {
    await sendMessage(cfg, chatId, parsed.error);
    return;
  }
  // Extrato sem nenhum lançamento válido (v1.6.3): pergunta o que foi
  // enviado em vez do erro seco — e não salva nada.
  if (parsed.transactions.length === 0) {
    await sendMessage(
      cfg,
      chatId,
      `Não encontrei lançamentos nesse extrato — era um extrato mesmo?` +
        (parsed.discarded > 0 ? ` Não consegui ler ${parsed.discarded} lançamento(s).` : "") +
        ` Envie como arquivo PDF, CSV, OFX ou TXT, ou cole o texto do extrato.`
    );
    return;
  }
  // Substitui um rascunho pendente, se houver: o upsert precisaria de
  // política de update (que a tabela não tem de propósito), então
  // apaga e insere de novo.
  try {
    await deleteImportDraft(auth.db, auth.userId, chatId);
  } catch {
    // Sem rascunho anterior, nada para apagar — segue normal.
  }
  await saveImportDraft(auth.db, auth.userId, chatId, {
    transactions: parsed.transactions,
    discarded: parsed.discarded,
  });
  await sendImportSummary(cfg, chatId, parsed.transactions, parsed.discarded);
}

/** Texto + teclado do resumo da importação (v1.6.3). */
function importSummaryText(transactions: ParsedExpense[], discarded: number): string {
  const missing = missingFixes(transactions).length;
  const tail =
    missing > 0
      ? `\n\nToque em cada item abaixo para completar o que falta — só importo quando estiver tudo certo.`
      : `\n\nImportar tudo?`;
  return formatImportSummaryDetailed(transactions, discarded) + tail;
}

function importSummaryKeyboard(transactions: ParsedExpense[]): InlineButton[][] {
  return buildImportKeyboard(transactions);
}

async function sendImportSummary(
  cfg: BotConfig,
  chatId: number,
  transactions: ParsedExpense[],
  discarded: number
): Promise<void> {
  await sendMessage(cfg, chatId, importSummaryText(transactions, discarded), importSummaryKeyboard(transactions));
}

/** Tenta editar a mensagem do resumo no lugar (correção imp_fix:);
 * devolve false quando não dá (mensagem antiga demais etc.) — o
 * chamador manda uma mensagem nova nesse caso. */
async function editImportSummary(
  cfg: BotConfig,
  chatId: number,
  messageId: number,
  transactions: ParsedExpense[],
  discarded: number
): Promise<boolean> {
  // v1.31.0: no chat no site não há mensagem para editar — manda uma nova.
  if (cfg.sink) {
    await sendMessage(cfg, chatId, importSummaryText(transactions, discarded), importSummaryKeyboard(transactions));
    return true;
  }
  try {
    await telegramApi(cfg, "editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text: importSummaryText(transactions, discarded),
      reply_markup: {
        inline_keyboard: importSummaryKeyboard(transactions).map((row) =>
          row.map((b) => ({ text: b.text, callback_data: b.callback_data }))
        ),
      },
    });
    return true;
  } catch {
    return false;
  }
}

// PDF, CSV, OFX ou TXT: texto extraído 100% localmente e descartado em
// seguida; o fluxo de importação é o mesmo do texto colado.
async function handleDocumentInput(
  cfg: BotConfig,
  auth: Authed,
  jwt: string,
  chatId: number,
  doc: { file_id: string; file_name?: string; mime_type?: string; file_size?: number }
): Promise<void> {
  if (auth.household.role !== "owner" && !auth.household.can_add) {
    await sendMessage(
      cfg,
      chatId,
      "Você só pode consultar esta casa — não pode importar extratos. Peça ao dono para liberar a adição."
    );
    return;
  }
  const kind = detectDocumentKind(doc.file_name ?? "", doc.mime_type ?? "");
  if (!kind) {
    await sendMessage(
      cfg,
      chatId,
      "Esse formato não é aceito. Envie o extrato como PDF, CSV, OFX ou TXT."
    );
    return;
  }
  if (doc.file_size !== undefined && doc.file_size > MAX_DOCUMENT_BYTES) {
    await sendMessage(cfg, chatId, "Esse arquivo é grande demais (limite de 5 MB). Envie um extrato menor.");
    return;
  }
  if (!(await aiLimitsOk(cfg, auth, chatId, 1))) return;

  // Baixa, extrai o texto LOCALMENTE e descarta o buffer em seguida.
  let buffer: Buffer | null = null;
  let lines: string[];
  try {
    buffer = await downloadTelegramFile(cfg, doc.file_id);
    if (buffer.length > MAX_DOCUMENT_BYTES) {
      await sendMessage(cfg, chatId, "Esse arquivo é grande demais (limite de 5 MB). Envie um extrato menor.");
      return;
    }
    lines = await extractDocumentLines(kind, buffer);
  } catch (err) {
    console.error("Falha ao ler o documento:", err instanceof Error ? err.message : err);
    await sendMessage(cfg, chatId, "Não consegui ler esse arquivo — confere se é um PDF, CSV, OFX ou TXT válido e tenta de novo?");
    return;
  } finally {
    buffer = null; // bytes do documento descartados: nunca persistidos.
  }
  if (!lines.length) {
    await sendMessage(cfg, chatId, "Não encontrei texto nesse arquivo. Envie outro extrato ou lance os gastos um a um como texto.");
    return;
  }
  await handleStatementLines(cfg, auth, jwt, chatId, lines);
}

// Extrato COLADO como mensagem de texto (v1.6.1): o texto já está em
// memória, sem arquivo — mascara e segue o mesmo fluxo do documento.
// O Telegram limita a mensagem a 4096 caracteres; acima da estimativa
// o bot pede o arquivo em vez de falhar.
async function handlePastedStatementInput(
  cfg: BotConfig,
  auth: Authed,
  jwt: string,
  chatId: number,
  text: string
): Promise<void> {
  if (auth.household.role !== "owner" && !auth.household.can_add) {
    await sendMessage(
      cfg,
      chatId,
      "Você só pode consultar esta casa — não pode importar extratos. Peça ao dono para liberar a adição."
    );
    return;
  }
  if (text.length > MAX_PASTED_STATEMENT_CHARS) {
    await sendMessage(
      cfg,
      chatId,
      "Esse extrato colado é grande demais para eu ler por aqui. Envie o extrato como arquivo (PDF, CSV, OFX ou TXT) que eu importo tudo."
    );
    return;
  }
  if (!(await aiLimitsOk(cfg, auth, chatId, 1))) return;
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  await handleStatementLines(cfg, auth, jwt, chatId, lines);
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

// --- Pergunta de consulta sobre o mês (v1.7) ---------------------------------
// Determinístico, sem IA: responde com os totais reais da casa no mês
// atual (getMonthData, leitura com o JWT do usuário e RLS — sem
// auditoria, como o /uso). Viewer pode consultar; nada é escrito.
async function handleMonthQuery(cfg: BotConfig, auth: Authed, chatId: number, query: MonthQuery): Promise<void> {
  const month = currentMonth();
  try {
    // v1.17.0: projeção usa o getProjection (não o getMonthData).
    if (query.kind === "projection") {
      const { result } = await getProjection(auth, {}, {});
      const totals: MonthTotals = { totalReceitas: 0, totalDespesas: 0, byCategory: [], projection: result as MonthTotals["projection"] };
      await sendMessage(cfg, chatId, formatQueryAnswer(query, month, totals));
      return;
    }
    // v1.18.0: simulação usa o simulatePurchase (não o getMonthData).
    // Sem valor, o bot só pergunta quanto custa — sem chamar o back-end.
    if (query.kind === "simulate_purchase") {
      if (query.amount === null) {
        const totals: MonthTotals = { totalReceitas: 0, totalDespesas: 0, byCategory: [] };
        await sendMessage(cfg, chatId, formatQueryAnswer(query, month, totals));
        return;
      }
      const { result } = await simulatePurchase(auth, { amount: query.amount, installments: query.installments }, {});
      const totals: MonthTotals = { totalReceitas: 0, totalDespesas: 0, byCategory: [], simulation: result as MonthTotals["simulation"] };
      await sendMessage(cfg, chatId, formatQueryAnswer(query, month, totals));
      return;
    }
    // v1.22.0: progresso das metas usa o getGoalProgress (não o getMonthData).
    if (query.kind === "goal_progress") {
      const { result } = await getGoalProgress(auth, {}, {});
      const totals: MonthTotals = { totalReceitas: 0, totalDespesas: 0, byCategory: [], goalProgress: result as MonthTotals["goalProgress"] };
      await sendMessage(cfg, chatId, formatQueryAnswer(query, month, totals));
      return;
    }
    // v1.23.0: relatório mensal usa o getMonthlyReport (não o
    // getMonthData) e respeita o mês nomeado na pergunta ("relatório
    // de novembro" -> novembro do ano atual; sem mês, o mês atual).
    if (query.kind === "monthly_report") {
      const reportMonth = query.month ?? currentMonth();
      const { result } = await getMonthlyReport(auth, { month: reportMonth }, {});
      const totals: MonthTotals = { totalReceitas: 0, totalDespesas: 0, byCategory: [], monthlyReport: result as MonthTotals["monthlyReport"] };
      await sendMessage(cfg, chatId, formatQueryAnswer(query, reportMonth, totals));
      return;
    }
    // v1.24.0: exportação CSV usa o getExportCsv (não o getMonthData)
    // e respeita o mês nomeado na pergunta ("exportar novembro" ->
    // novembro do ano atual; sem mês, o mês atual). Envia o arquivo
    // como documento + a legenda com a contagem.
    if (query.kind === "export_csv") {
      const exportMonth = query.month ?? currentMonth();
      const { result } = await getExportCsv(auth, { month: exportMonth }, {});
      const ex = result as { month: string; filename: string; count: number; csv: string };
      const totals: MonthTotals = { totalReceitas: 0, totalDespesas: 0, byCategory: [], exportCsv: { month: ex.month, count: ex.count } };
      await sendDocument(cfg, chatId, ex.filename, ex.csv, formatQueryAnswer(query, ex.month, totals));
      return;
    }
    // v1.33.2: saldos do banco usam o getPluggyBalances (não o getMonthData).
    if (query.kind === "pluggy_balances") {
      const { result } = await getPluggyBalances(auth, {}, {});
      const totals: MonthTotals = { totalReceitas: 0, totalDespesas: 0, byCategory: [], pluggyBalances: result as MonthTotals["pluggyBalances"] };
      await sendMessage(cfg, chatId, formatQueryAnswer(query, month, totals));
      return;
    }
    // v1.25.0: exportação completa da conta usa o exportAccountData
    // (não o getMonthData). Envia o JSON como documento + a legenda.
    if (query.kind === "export_account") {
      const { result } = await exportAccountData(auth, {}, {});
      const ex = result as { filename: string; data: Record<string, unknown> };
      const totals: MonthTotals = { totalReceitas: 0, totalDespesas: 0, byCategory: [], exportAccount: { sections: Object.keys(ex.data) } };
      await sendDocument(cfg, chatId, ex.filename, JSON.stringify(ex.data, null, 2), formatQueryAnswer(query, month, totals), "application/json");
      return;
    }
    const { result } = await getMonthData(auth, { month }, {});
    const totals = result as MonthTotals;
    await sendMessage(cfg, chatId, formatQueryAnswer(query, month, totals));
  } catch (err) {
    console.error("Consulta ao mês falhou:", err instanceof Error ? err.message : err);
    await sendMessage(cfg, chatId, "Não consegui consultar seus lançamentos agora. Pode tentar de novo em instantes?");
  }
}

// --- Onboarding (v1.5) ------------------------------------------------------
// A máquina de estados é pura (telegram-bot/src/onboarding.ts); aqui fica
// só a orquestração: carregar/persistir o estado no banco, enviar as
// mensagens e chamar o back-end auditado no "Salvar tudo".

/** Quem só consulta não configura a conta. */
function isViewer(auth: Authed): boolean {
  return auth.household.role !== "owner" && !auth.household.can_add;
}

async function loadOnboarding(auth: Authed, chatId: number): Promise<OnboardingState | null> {
  const row = await getOnboardingState(auth.db, auth.userId, chatId);
  if (!row) return null;
  return parseOnboardingRow(row.step, row.data);
}

async function persistOnboarding(auth: Authed, chatId: number, state: OnboardingState): Promise<void> {
  await saveOnboardingState(auth.db, auth.userId, chatId, state.step, state.data as unknown as Record<string, unknown>);
}

async function clearOnboarding(auth: Authed, chatId: number): Promise<void> {
  await deleteOnboardingState(auth.db, auth.userId, chatId);
}

/**
 * Renderiza o passo atual do onboarding (avançando sozinho quando um
 * passo já está satisfeito, ex.: todos os custos já têm limite na casa),
 * persiste o estado final e envia a mensagem com os botões.
 */
async function sendOnboardingStep(cfg: BotConfig, auth: Authed, chatId: number, state: OnboardingState): Promise<void> {
  const ctx = await getOnboardingContext(auth);
  const rendered = renderOnboardingStep(state, ctx, todayBrasilia());
  await persistOnboarding(auth, chatId, rendered.state);
  await sendMessage(cfg, chatId, rendered.text, rendered.keyboard);
}

async function handleOnboardingCallback(
  cfg: BotConfig,
  auth: Authed,
  jwt: string,
  chatId: number,
  query: TelegramCallbackQuery
): Promise<void> {
  await answerCallbackQuery(cfg, query.id);
  const data = query.data ?? "";
  const state = await loadOnboarding(auth, chatId);
  // O Começar precisa saber se já está tudo configurado.
  const ctx = data === "ob:start" ? await getOnboardingContext(auth) : null;
  const { state: next, effect } = applyOnboardingCallback(state, data, {
    canWrite: !isViewer(auth),
    ctx,
  });
  switch (effect.kind) {
    case "send_step":
      if (next) await sendOnboardingStep(cfg, auth, chatId, next);
      return;
    case "send_text":
      if (next) await persistOnboarding(auth, chatId, next);
      await sendMessage(cfg, chatId, effect.text, effect.keyboard);
      return;
    case "delete_and_send":
      await clearOnboarding(auth, chatId);
      await sendMessage(cfg, chatId, effect.text);
      return;
    case "save": {
      if (!next) return;
      const payload = buildSavePayload(next, todayBrasilia());
      const result = await runAudited(
        "onboarding_save",
        authHeader(jwt),
        payload as unknown as Record<string, unknown>,
        {},
        saveOnboarding
      );
      if (result.status !== 200) {
        const body = result.json as { error?: string };
        await sendMessage(
          cfg,
          chatId,
          `Não consegui salvar: ${body.error ?? "erro desconhecido"}\n\nSua configuração continua aqui — toque em Salvar tudo de novo ou envie /cancelar.`
        );
        return;
      }
      await clearOnboarding(auth, chatId);
      await sendMessage(
        cfg,
        chatId,
        `Tudo salvo! ✅\n\n${summaryText(next, todayBrasilia())}\n\nAgora é só enviar seus gastos por aqui — texto, foto ou voz.`
      );
      return;
    }
  }
}

/** /configurar — inicia, retoma de onde parou ou refaz a configuração. */
async function handleConfigureCommand(cfg: BotConfig, auth: Authed, chatId: number): Promise<void> {
  if (isViewer(auth)) {
    await sendMessage(cfg, chatId, VIEWER_MSG);
    return;
  }
  const state = await loadOnboarding(auth, chatId);
  // Fluxo no meio: retoma de onde parou, sem perder as respostas.
  if (state && state.step !== "welcome") {
    await sendOnboardingStep(cfg, auth, chatId, state);
    return;
  }
  const ctx = await getOnboardingContext(auth);
  if (isFullyConfigured(ctx)) {
    await sendMessage(cfg, chatId, alreadyConfiguredText(ctx), [
      [
        { text: "🔄 Refazer tudo", callback_data: "ob:redo" },
        { text: "Sair", callback_data: "ob:cancel" },
      ],
    ]);
    return;
  }
  await sendOnboardingStep(cfg, auth, chatId, startOnboardingState());
}

/** /cancelar — sai do modo de correção (o lançamento continua salvo) ou aborta o onboarding. */
async function handleCancelCommand(cfg: BotConfig, auth: Authed, chatId: number): Promise<void> {
  const fixState = await getExpenseState(auth.db, auth.userId, chatId);
  if (fixState?.kind === "fixing") {
    await saveExpenseState(auth.db, auth.userId, chatId, {
      kind: "saved",
      transactionId: fixState.transactionId,
      expense: fixState.expense,
      createdAtMs: fixState.createdAtMs,
    });
    await sendMessage(cfg, chatId, "Saí da correção — o lançamento continua salvo.");
    return;
  }
  const state = await loadOnboarding(auth, chatId);
  if (!state) {
    await sendMessage(cfg, chatId, "Nada para cancelar — você não está no meio de nenhuma configuração.");
    return;
  }
  await clearOnboarding(auth, chatId);
  await sendMessage(cfg, chatId, "Configuração cancelada, nada foi salvo. Envie /configurar quando quiser recomeçar.");
}

// --- Correção do que falta na importação (v1.6.3) ------------------------
// Callbacks "imp_fix:*": perguntar tipo/categoria de um lançamento do
// rascunho e aplicar a escolha. O rascunho é atualizado por
// delete+reinsert (a tabela não tem política de update de propósito).
// A mensagem do resumo é EDITADA no lugar; se a edição falhar, manda
// uma mensagem nova. Nada é importado enquanto faltar informação.
async function handleImportFixCallback(
  cfg: BotConfig,
  auth: Authed,
  chatId: number,
  query: TelegramCallbackQuery
): Promise<void> {
  const messageId = query.message?.message_id;
  const draft = await getImportDraft(auth.db, auth.userId, chatId);
  if (!draft) {
    await sendMessage(cfg, chatId, "Nada para corrigir — envie o extrato novamente (a confirmação expira em 30 minutos).");
    return;
  }
  if (auth.household.role !== "owner" && !auth.household.can_add) {
    await sendMessage(cfg, chatId, "Você só pode consultar esta casa — não pode importar extratos. Peça ao dono para liberar a adição.");
    return;
  }
  const parts = (query.data ?? "").split(":");
  const action = parts[1] ?? "";
  const index = Number(parts[2]);
  const { transactions, discarded } = draft;

  // Voltar ao resumo.
  if (action === "back") {
    if (messageId !== undefined) {
      const ok = await editImportSummary(cfg, chatId, messageId, transactions, discarded);
      if (!ok) await sendImportSummary(cfg, chatId, transactions, discarded);
    } else {
      await sendImportSummary(cfg, chatId, transactions, discarded);
    }
    return;
  }
  if (!Number.isInteger(index) || index < 0 || index >= transactions.length) return;
  const tx = transactions[index];
  const brlFmt = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
  const label = `${tx.date} — ${brlFmt.format(tx.amount)} ${tx.description}`;

  // Perguntar a categoria (se ainda falta o tipo, pede o tipo primeiro).
  if (action === "cat") {
    if (txNeedsType(tx)) {
      await editOrSendPicker(cfg, chatId, messageId, `Definir o tipo de:\n${label}\n\nÉ receita ou despesa?`, buildTypeKeyboard(index));
      return;
    }
    await editOrSendPicker(cfg, chatId, messageId, `Definir a categoria de:\n${label}\n\nEscolha a categoria:`, buildCategoryKeyboard(index, tx.type));
    return;
  }
  // Perguntar o tipo.
  if (action === "type") {
    await editOrSendPicker(cfg, chatId, messageId, `Definir o tipo de:\n${label}\n\nÉ receita ou despesa?`, buildTypeKeyboard(index));
    return;
  }
  // Aplicar a escolha e voltar ao resumo atualizado.
  if (action === "setcat" || action === "settype") {
    const value = parts.slice(3).join(":");
    const fixed =
      action === "setcat"
        ? applyFix(transactions, index, { kind: "category", category: value })
        : value === "receita" || value === "despesa"
          ? applyFix(transactions, index, { kind: "type", type: value })
          : null;
    if (!fixed) return; // escolha inválida: ignora em silêncio.
    try {
      await deleteImportDraft(auth.db, auth.userId, chatId);
    } catch {
      // Sem rascunho anterior, nada para apagar — segue normal.
    }
    await saveImportDraft(auth.db, auth.userId, chatId, { transactions: fixed, discarded });
    if (messageId !== undefined) {
      const ok = await editImportSummary(cfg, chatId, messageId, fixed, discarded);
      if (!ok) await sendImportSummary(cfg, chatId, fixed, discarded);
    } else {
      await sendImportSummary(cfg, chatId, fixed, discarded);
    }
    return;
  }
}

/** Edita a mensagem do resumo para mostrar um teclado de escolha
 * (categoria/tipo); se a edição falhar, manda uma mensagem nova. */
async function editOrSendPicker(
  cfg: BotConfig,
  chatId: number,
  messageId: number | undefined,
  text: string,
  keyboard: InlineButton[][]
): Promise<void> {
  // v1.31.0: no chat no site não há mensagem para editar — manda uma nova.
  if (cfg.sink) {
    await sendMessage(cfg, chatId, text, keyboard);
    return;
  }
  if (messageId !== undefined) {
    try {
      await telegramApi(cfg, "editMessageText", {
        chat_id: chatId,
        message_id: messageId,
        text,
        reply_markup: {
          inline_keyboard: keyboard.map((row) => row.map((b) => ({ text: b.text, callback_data: b.callback_data }))),
        },
      });
      return;
    } catch {
      // Mensagem antiga demais para editar — manda uma nova.
    }
  }
  await sendMessage(cfg, chatId, text, keyboard);
}

async function handleCallback(cfg: BotConfig, auth: Authed, jwt: string, query: TelegramCallbackQuery): Promise<void> {
  const chatId = query.message?.chat.id;
  if (chatId === undefined) return;
  await answerCallbackQuery(cfg, query.id);
  // Correção do que falta na importação (v1.6.3).
  if (query.data?.startsWith("imp_fix:")) {
    await handleImportFixCallback(cfg, auth, chatId, query);
    return;
  }
  // Corrigir/desfazer o gasto salvo (v1.8.0).
  if (query.data?.startsWith(SAVE_FIX_PREFIX)) {
    await handleSaveFixCallback(cfg, auth, jwt, chatId, query);
    return;
  }
  // Contas fixas (v1.12.0): pagar e testar lembrete.
  if (query.data?.startsWith("fb:")) {
    await handleFixedBillCallback(cfg, auth, chatId, query);
    return;
  }
  // Recorrência (v1.19.0): criar a conta fixa ou dispensar a pergunta.
  if (query.data?.startsWith(RECURRENCE_PREFIX)) {
    await handleRecurrenceCallback(cfg, auth, jwt, chatId, query);
    return;
  }
  // Importação de extrato (v1.6): confirmação do lote com dedupe.
  if (query.data === "import_cancel") {
    await deleteImportDraft(auth.db, auth.userId, chatId);
    await sendMessage(cfg, chatId, "Beleza, cancelei a importação — nada foi salvo.");
    return;
  }
  if (query.data === "import_confirm") {
    // Guarda (v1.6.3): sem importar enquanto faltar tipo/categoria —
    // protege também botões [Importar tudo] de resumos antigos.
    const peek = await getImportDraft(auth.db, auth.userId, chatId);
    if (!peek) {
      await sendMessage(cfg, chatId, "Nada para importar — pode mandar o extrato de novo? (A confirmação expira em 30 minutos.)");
      return;
    }
    const missing = missingFixes(peek.transactions);
    if (missing.length > 0) {
      await sendMessage(
        cfg,
        chatId,
        `Ainda falta informação em ${missing.length} lançamento(s) — complete no resumo acima antes de importar.`
      );
      await sendImportSummary(cfg, chatId, peek.transactions, peek.discarded);
      return;
    }
    if (auth.household.role !== "owner" && !auth.household.can_add) {
      await sendMessage(
        cfg,
        chatId,
        "Você só pode consultar esta casa — não pode importar extratos. Peça ao dono para liberar a adição."
      );
      return;
    }
    const draft = await takeImportDraft(auth.db, auth.userId, chatId);
    if (!draft) {
      await sendMessage(cfg, chatId, "Nada para importar — pode mandar o extrato de novo? (A confirmação expira em 30 minutos.)");
      return;
    }
    const result = await runAudited(
      "import_transactions",
      authHeader(jwt),
      { transactions: draft.transactions } as unknown as Record<string, unknown>,
      {},
      importTransactions
    );
    if (result.status !== 200) {
      const body = result.json as { error?: string };
      await sendMessage(cfg, chatId, `Não consegui importar: ${body.error ?? "erro desconhecido"}`);
      return;
    }
    const r = result.json as { imported?: number; duplicates?: number; total?: number };
    await sendMessage(
      cfg,
      chatId,
      `Importado! ✅\n\n${r.imported ?? 0} lançamento(s) salvo(s)` +
        ((r.duplicates ?? 0) > 0 ? ` · ${r.duplicates} já existia(m) e foi(ram) ignorado(s) como duplicado(s)` : "") +
        ` (de ${r.total ?? draft.transactions.length} no extrato).`
    );
    return;
  }
  if (query.data === "confirm" || query.data === "cancel") {
    // Botões do fluxo antigo (pré-v1.8.0): a confirmação não existe
    // mais — o gasto já é salvo na hora. Não apaga o estado novo.
    const state = await getExpenseState(auth.db, auth.userId, chatId);
    if (state) {
      await sendMessage(
        cfg,
        chatId,
        "Esse botão é do fluxo antigo — o gasto mais recente já está salvo. Use Corrigir ou Desfazer na mensagem dele."
      );
    } else if (query.data === "cancel") {
      await sendMessage(cfg, chatId, "Beleza, cancelei — nada foi salvo.");
    } else {
      await sendMessage(cfg, chatId, "Esse pedido de confirmação expirou — pode mandar o gasto de novo?");
    }
    return;
  }
}

// --- Corrigir/desfazer o gasto salvo (v1.8.0) ---------------------------
// Contas fixas (v1.12.0): /contas lista as contas com [Pagar] nas que
// vencem; fb:pay registra o pagamento (cria a despesa, auditado);
// fb:remind manda o lembrete na hora para a própria casa.
// Onboarding progressivo (v1.20.0): /progresso mostra o checklist de 5
// passos, determinístico e sem IA. O botão leva ao /configurar (callback
// "ob:start", o mesmo do "Começar" da oferta de onboarding) quando ainda
// falta algum passo.
async function handleProgressCommand(cfg: BotConfig, auth: Authed, chatId: number): Promise<void> {
  const { result } = await getOnboardingProgress(auth, {}, {});
  const progress = result as OnboardingProgress;
  const keyboard = progress.nextStep
    ? [[{ text: "⚙️ Configurar agora", callback_data: "ob:start" }]]
    : undefined;
  await sendMessage(cfg, chatId, formatProgress(progress), keyboard);
}

async function handleFixedBillsCommand(cfg: BotConfig, auth: Authed, chatId: number): Promise<void> {
  const { result } = await listFixedBills(auth, {}, {});
  const bills = (result ?? []) as FixedBill[];
  const today = todayBrasilia();
  const due = billsToRemind(bills, today);
  const keyboard: { text: string; callback_data: string }[][] = due.map((b) => [
    { text: `Pagar ${b.name} (${formatBRL(Number(b.amount))})`, callback_data: `fb:pay:${b.id}` },
  ]);
  if (bills.length > 0) keyboard.push([{ text: "🔔 Testar lembrete", callback_data: "fb:remind" }]);
  await sendMessage(cfg, chatId, formatBillsList(bills, today), keyboard.length > 0 ? keyboard : undefined);
}

async function handleFixedBillCallback(
  cfg: BotConfig,
  auth: Authed,
  chatId: number,
  query: TelegramCallbackQuery
): Promise<void> {
  const data = query.data ?? "";
  if (auth.household.role !== "owner" && !auth.household.can_add) {
    await sendMessage(
      cfg,
      chatId,
      "Você só pode consultar esta casa — não pode pagar contas fixas. Peça ao dono para liberar a adição."
    );
    return;
  }
  if (data === "fb:remind") {
    const { result } = await remindFixedBills(auth, {}, {});
    const bills = Number((result as { bills?: number }).bills ?? 0);
    await sendMessage(
      cfg,
      chatId,
      bills > 0 ? "Lembrete enviado 👍" : "Nenhuma conta vencendo nos próximos 3 dias."
    );
    return;
  }
  if (data.startsWith("fb:pay:")) {
    const id = data.slice("fb:pay:".length);
    try {
      const { result } = await markFixedBillPaid(auth, {}, { id });
      const r = result as { bill: { name: string; amount: number } };
      await sendMessage(
        cfg,
        chatId,
        `Pago ✅ — ${r.bill.name} ${formatBRL(Number(r.bill.amount))} registrado como despesa em ${todayBrasilia().slice(0, 7)}.`
      );
    } catch (err) {
      await sendMessage(cfg, chatId, err instanceof Error ? err.message : "Ops, algo deu errado por aqui.");
    }
    return;
  }
}

// Callbacks "rc:*" (v1.19.0): a pergunta de conta fixa do gasto salvo.
// [Criar conta fixa] cria a conta (auditada) e responde; [Não,
// obrigado] edita a mensagem removendo a pergunta. A sugestão vive no
// estado do gasto salvo em telegram_pending (30 minutos).
async function handleRecurrenceCallback(
  cfg: BotConfig,
  auth: Authed,
  jwt: string,
  chatId: number,
  query: TelegramCallbackQuery
): Promise<void> {
  const data = query.data ?? "";
  const state = await getExpenseState(auth.db, auth.userId, chatId);
  if (!state || state.kind !== "saved" || !state.recurrence) {
    await sendMessage(cfg, chatId, "Essa sugestão já expirou — as recorrências estão na aba Contas fixas do app.");
    return;
  }
  if (auth.household.role !== "owner" && !auth.household.can_add) {
    await sendMessage(
      cfg,
      chatId,
      "Você só pode consultar esta casa — não pode criar contas fixas. Peça ao dono para liberar a adição."
    );
    return;
  }
  const recurrence = state.recurrence;
  if (data === `${RECURRENCE_PREFIX}no`) {
    const text = state.savedText ?? savedMessageText(state.expense);
    const keyboard = state.installmentPlanId ? buildSavedPlanKeyboard() : buildSavedKeyboard();
    await editOrSendPicker(cfg, chatId, query.message?.message_id, text, keyboard);
    return;
  }
  if (data === `${RECURRENCE_PREFIX}create`) {
    const result = await runAudited(
      "create_fixed_bill",
      authHeader(jwt),
      { name: recurrence.name, amount: recurrence.amount, due_day: recurrence.day, category: recurrence.category },
      {},
      createFixedBillFromRecurrence
    );
    if (result.status !== 200) {
      const body = result.json as { error?: string };
      await sendMessage(cfg, chatId, `Não consegui criar a conta fixa: ${body.error ?? "erro desconhecido"}`);
      return;
    }
    // Limpa a sugestão do estado: um segundo toque não recria a conta
    // (o back-end também recusa nome duplicado).
    const { recurrence: _dropped, savedText: _droppedText, ...rest } = state;
    await saveExpenseState(auth.db, auth.userId, chatId, rest);
    await sendMessage(cfg, chatId, recurrenceCreatedText(recurrence));
    return;
  }
}

// Callbacks "sv:*": o gasto já foi salvo; o estado vive em
// telegram_pending por 30 minutos. [Desfazer] apaga a transação
// (auditado como delete_transaction); [Corrigir] abre o menu de campos
// e cada valor novo atualiza a transação (auditado como
// update_transaction). /cancelar sai do modo de correção sem apagar.
async function handleSaveFixCallback(
  cfg: BotConfig,
  auth: Authed,
  jwt: string,
  chatId: number,
  query: TelegramCallbackQuery
): Promise<void> {
  const data = query.data ?? "";
  const state = await getExpenseState(auth.db, auth.userId, chatId);
  if (!state) {
    await sendMessage(
      cfg,
      chatId,
      "O prazo para corrigir ou desfazer passou (30 minutos) — dá para editar ou excluir o lançamento pelo app."
    );
    return;
  }
  if (auth.household.role !== "owner" && !auth.household.can_add) {
    await sendMessage(
      cfg,
      chatId,
      "Você só pode consultar esta casa — não pode corrigir nem desfazer lançamentos. Peça ao dono para liberar a adição."
    );
    return;
  }

  // Manter (v1.11a): confirma que o gasto duplicado suspeito é válido.
  // Não mexe no estado: Corrigir/Desfazer continuam valendo 30 minutos.
  if (data === `${SAVE_FIX_PREFIX}keep`) {
    await sendMessage(cfg, chatId, "Beleza, mantive o lançamento 👍");
    return;
  }

  // Desfazer: apaga a transação salva — ou o plano parcelado inteiro
  // (v1.13.0), quando o estado é de um plano.
  if (data === `${SAVE_FIX_PREFIX}undo`) {
    if (state.kind === "saved" && state.installmentPlanId) {
      const result = await runAudited("delete_installment_plan", authHeader(jwt), { all: true }, { id: state.installmentPlanId }, deleteInstallmentPlan);
      if (result.status === 404) {
        await deleteExpenseState(auth.db, auth.userId, chatId);
        await sendMessage(cfg, chatId, "Não encontrei mais esse plano — pode ter sido excluído no app.");
        return;
      }
      if (result.status !== 200) {
        const body = result.json as { error?: string };
        await sendMessage(cfg, chatId, `Não consegui desfazer: ${body.error ?? "erro desconhecido"}`);
        return;
      }
      await deleteExpenseState(auth.db, auth.userId, chatId);
      await sendMessage(cfg, chatId, "Pronto, desfiz — o plano parcelado foi apagado.");
      return;
    }
    const result = await runAudited("delete_transaction", authHeader(jwt), {}, { id: state.transactionId }, deleteTransaction);
    if (result.status === 404) {
      await deleteExpenseState(auth.db, auth.userId, chatId);
      await sendMessage(cfg, chatId, "Não encontrei mais esse lançamento — pode ter sido excluído no app.");
      return;
    }
    if (result.status !== 200) {
      const body = result.json as { error?: string };
      await sendMessage(cfg, chatId, `Não consegui desfazer: ${body.error ?? "erro desconhecido"}`);
      return;
    }
    await deleteExpenseState(auth.db, auth.userId, chatId);
    await sendMessage(cfg, chatId, "Pronto, desfiz — o lançamento foi apagado.");
    return;
  }

  // Concluir: volta ao resumo do gasto salvo (sai do modo de correção).
  if (data === `${SAVE_FIX_PREFIX}back`) {
    if (state.kind === "saved" && state.installmentPlanId) {
      await sendMessage(
        cfg,
        chatId,
        savedPlanMessageText(state.expense, state.installmentsTotal ?? 0, state.installmentTotalAmount ?? state.expense.amount),
        buildSavedPlanKeyboard()
      );
      return;
    }
    const back: ExpenseSaveState = {
      kind: "saved",
      transactionId: state.transactionId,
      expense: state.expense,
      createdAtMs: state.createdAtMs,
    };
    await saveExpenseState(auth.db, auth.userId, chatId, back);
    await sendMessage(cfg, chatId, savedMessageText(state.expense), buildSavedKeyboard());
    return;
  }

  // Abrir o menu de campos a corrigir. Plano parcelado não corrige no
  // bot (v1.13.0): a correção é no app, na aba Parcelas.
  if (data === `${SAVE_FIX_PREFIX}fix`) {
    if (state.kind === "saved" && state.installmentPlanId) {
      await sendMessage(cfg, chatId, "Para corrigir um plano parcelado, edite no app, na aba Parcelas. Por aqui dá para desfazer o plano inteiro.");
      return;
    }
    await sendMessage(cfg, chatId, `O que você quer corrigir?\n\n${savedOneLiner(state.expense)}`, buildFixFieldKeyboard());
    return;
  }

  // Escolher o campo: pergunta o novo valor (categoria usa botões).
  if (data.startsWith(`${SAVE_FIX_PREFIX}field:`)) {
    const field = data.slice(`${SAVE_FIX_PREFIX}field:`.length);
    if (field !== "amount" && field !== "description" && field !== "category" && field !== "date") return;
    const fixing: ExpenseSaveState = {
      kind: "fixing",
      transactionId: state.transactionId,
      expense: state.expense,
      field,
      createdAtMs: state.createdAtMs,
    };
    await saveExpenseState(auth.db, auth.userId, chatId, fixing);
    if (field === "category") {
      await sendMessage(cfg, chatId, fieldPrompt(field), buildFixCategoryKeyboard(state.expense.type));
    } else {
      await sendMessage(cfg, chatId, fieldPrompt(field));
    }
    return;
  }

  // Aplicar a categoria escolhida nos botões.
  if (data.startsWith(`${SAVE_FIX_PREFIX}setcat:`)) {
    const category = data.slice(`${SAVE_FIX_PREFIX}setcat:`.length);
    if (!isCategoryForExpense(state.expense, category)) return; // escolha inválida: ignora.
    await applyFixAndShow(cfg, auth, jwt, chatId, state, { category });
    return;
  }
}

/** Aplica um patch à transação salva (auditado) e mostra o registro atualizado. */
async function applyFixAndShow(
  cfg: BotConfig,
  auth: Authed,
  jwt: string,
  chatId: number,
  state: ExpenseSaveState,
  patch: FixPatch
): Promise<void> {
  const result = await runAudited(
    "update_transaction",
    authHeader(jwt),
    patch as unknown as Record<string, unknown>,
    { id: state.transactionId },
    updateTransaction
  );
  if (result.status === 404) {
    await deleteExpenseState(auth.db, auth.userId, chatId);
    await sendMessage(cfg, chatId, "Não encontrei mais esse lançamento — pode ter sido excluído no app.");
    return;
  }
  if (result.status !== 200) {
    const body = result.json as { error?: string };
    await sendMessage(cfg, chatId, `Não consegui corrigir: ${body.error ?? "erro desconhecido"}`);
    return;
  }
  const updated = applyFixPatch(state.expense, patch);
  await saveExpenseState(auth.db, auth.userId, chatId, {
    kind: "saved",
    transactionId: state.transactionId,
    expense: updated,
    createdAtMs: state.createdAtMs,
  });
  await sendMessage(cfg, chatId, savedMessageText(updated), buildSavedKeyboard());
}

/** Texto enviado enquanto corrige um campo: lê o novo valor e aplica. */
async function handleFixValue(
  cfg: BotConfig,
  auth: Authed,
  jwt: string,
  chatId: number,
  state: ExpenseSaveState,
  text: string
): Promise<void> {
  if (state.kind !== "fixing") return;
  if (auth.household.role !== "owner" && !auth.household.can_add) {
    await sendMessage(
      cfg,
      chatId,
      "Você só pode consultar esta casa — não pode corrigir lançamentos. Peça ao dono para liberar a adição."
    );
    return;
  }
  if (state.field === "category") {
    await sendMessage(cfg, chatId, fieldPrompt("category"), buildFixCategoryKeyboard(state.expense.type));
    return;
  }
  const parsed = parseFixValue(state.field, text, state.expense);
  if ("error" in parsed) {
    await sendMessage(cfg, chatId, `${parsed.error}\n\nTente de novo — ou envie /cancelar para sair sem mudar nada.`);
    return;
  }
  await applyFixAndShow(cfg, auth, jwt, chatId, state, parsed.patch);
}

// --- Vínculo: /vincular CÓDIGO ----------------------------------------------
async function handleLinkCommand(cfg: BotConfig, chatId: number, code: string): Promise<void> {
  if (!code) {
    await sendMessage(cfg, chatId, "Use: /vincular CÓDIGO\n\nGere o código no app, na aba Conta > Vincular Telegram. O código vale 10 minutos.");
    return;
  }
  let link: TelegramLink;
  try {
    link = await consumeTelegramLinkCode(code.trim().toUpperCase());
  } catch {
    await sendMessage(cfg, chatId, "Código inválido ou expirado. Gere um código novo no app (Conta > Vincular Telegram) e tente de novo.");
    return;
  }
  let refreshToken: string;
  try {
    refreshToken = decryptRefreshToken(cfg.botLinkSecret, link.refreshTokenEnc);
  } catch {
    await sendMessage(cfg, chatId, "Não consegui ler o vínculo. Gere um código novo no app e tente de novo.");
    return;
  }
  // Renova o JWT com o token do código e grava o vínculo deste chat.
  // Se o Supabase rotacionar o refresh token, guarda o novo.
  // Direto (sem lock): o token é novo e o vínculo ainda não existe.
  let entry;
  try {
    entry = await refreshJwtDirect(refreshToken);
  } catch (err) {
    await sendMessage(cfg, chatId, err instanceof Error ? err.message : "Não consegui renovar o login.");
    return;
  }
  const authed = createClient(supabaseUrl(), supabaseAnonKey(), {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${entry.token}` } },
  });
  const { error } = await authed.from("telegram_links").upsert(
    {
      chat_id: chatId,
      user_id: link.userId,
      refresh_token_enc: encryptRefreshToken(cfg.botLinkSecret, entry.refreshToken),
    },
    { onConflict: "chat_id" }
  );
  if (error) {
    console.error("Falha ao gravar telegram_links:", error.message);
    await sendMessage(cfg, chatId, "Vinculei, mas não consegui gravar o vínculo. Tente novamente.");
    return;
  }
  await sendMessage(
    cfg,
    chatId,
    "Vinculado! ✅\n\nAgora envie um gasto por texto, foto da nota, áudio ou o extrato (PDF, CSV, OFX ou TXT) — por exemplo: “gastei 45 no mercado”. Eu salvo na hora e você pode corrigir ou desfazer depois. Também respondo perguntas sobre o mês, como “quanto gastei esse mês?”.\n\n" +
      "Comandos: /uso — seu uso de IA no mês. /configurar — configurar renda, custos fixos e meta. /contas — suas contas fixas e o que vence. /progresso — seu checklist de configuração."
  );
  // Oferece o onboarding (v1.5) na primeira vez que vincula — só para
  // quem pode adicionar; quem só consulta recebe a recusa ao tentar
  // Começar. Se a oferta falhar por qualquer motivo, o vínculo continua
  // válido e o /configurar oferece depois.
  try {
    const linked = await authenticate(authHeader(entry.token));
    if (linked.household.role === "owner" || linked.household.can_add) {
      const existing = await getOnboardingState(authed, link.userId, chatId);
      if (!existing) {
        await saveOnboardingState(authed, link.userId, chatId, "welcome", { fixedCosts: {} });
        await sendMessage(cfg, chatId, welcomeOfferText(), [
          [
            { text: "🚀 Começar", callback_data: "ob:start" },
            { text: "Depois", callback_data: "ob:later" },
          ],
        ]);
      }
    }
  } catch {
    // Sem a oferta o vínculo continua válido.
  }
}

// --- Entrada do webhook -------------------------------------------------------
/**
 * Processa um update do Telegram. A rota valida o secret do webhook
 * antes de chamar esta função. Erros de configuração/login devolvem
 * mensagens ao usuário quando possível; erros de rede do Telegram são
 * apenas logados (não há como responder).
 */
// --- Pipeline de TEXTO (v1.31.0) -------------------------------------------
// O mesmo fluxo do Telegram, sem foto/voz/documento: comandos, onboarding
// ativo, correção de gasto salvo, papo, consulta do mês, dividir, excluir
// conta, extrato colado e gasto único. O webhook chama via
// handleTelegramUpdate (que já tratou foto/voz/documento antes) e o chat
// no site chama direto — as respostas saem pelo sink quando presente.
async function handleTextInput(
  cfg: BotConfig,
  auth: Authed,
  jwt: string,
  chatId: number,
  text: string
): Promise<void> {
  const command = text.startsWith("/") ? text.split(" ")[0].split("@")[0] : "";

  if (command === "/vincular") {
    // No Telegram, /vincular é tratado antes e nunca chega aqui. No site
    // o usuário já está autenticado — não há nada para vincular.
    if (cfg.sink) {
      await sendMessage(cfg, chatId, "Você já está conectado por aqui — o chat usa a sua conta do app, não precisa vincular o Telegram.");
    }
    return;
  }
  if (command === "/start") {
    await sendMessage(
      cfg,
      chatId,
      cfg.sink
        ? "Olá! Envie um gasto por texto — por exemplo: “gastei 45 no mercado”. Eu salvo na hora e você pode corrigir ou desfazer depois. Também respondo perguntas, como “quanto gastei esse mês?” ou “qual meu saldo?”.\n\nComandos: /uso — seu uso de IA no mês. /configurar — configurar renda, custos fixos e meta. /contas — suas contas fixas e o que vence. /progresso — seu checklist de configuração."
        : "Olá! Envie um gasto por texto, foto da nota ou áudio — por exemplo: “gastei 45 no mercado”. Também aceito o extrato em PDF, CSV, OFX ou TXT — ou colado como texto, ou por foto.\n" +
            "Eu salvo na hora e você pode corrigir ou desfazer depois. Também respondo perguntas, como “quanto gastei esse mês?” ou “qual meu saldo?”.\n\n" +
            "Comandos: /uso — seu uso de IA no mês. /configurar — configurar renda, custos fixos e meta. /contas — suas contas fixas e o que vence. /progresso — seu checklist de configuração."
    );
    return;
  }
  if (command === "/ajuda") {
    await sendMessage(
      cfg,
      chatId,
      cfg.sink
        ? "Envie um gasto por texto. Exemplos:\n• “gastei 45 no mercado”\n• extrato colado como texto — mostro a lista e só importo depois que você confirmar\n\nTambém respondo perguntas, como “quanto gastei esse mês?” ou “qual meu saldo?”.\n\nSalvo o gasto na hora — dá para corrigir ou desfazer em até 30 minutos. /uso mostra seu custo de IA no mês. /contas mostra suas contas fixas e o que vence. /progresso mostra seu checklist de configuração.\n\n/configurar começa (ou refaz) a configuração da conta — renda, custos fixos e meta. /cancelar sai da configuração."
        : "Envie texto, foto ou voz com o gasto. Exemplos:\n• “gastei 45 no mercado”\n• foto do cupom fiscal (leio a foto aqui mesmo, sem mandar para a IA)\n• áudio: “recebi 200 de freelance” (transcrevo e descarto o áudio)\n• extrato em PDF, CSV, OFX ou TXT — ou colado como texto, ou por foto — mostro a lista e só importo depois que você confirmar\n\nTambém respondo perguntas, como “quanto gastei esse mês?” ou “qual meu saldo?”.\n\nSalvo o gasto na hora — dá para corrigir ou desfazer em até 30 minutos. /uso mostra seu custo de IA no mês. /contas mostra suas contas fixas e o que vence. /progresso mostra seu checklist de configuração.\n\n/configurar começa (ou refaz) a configuração da conta — renda, custos fixos e meta. /cancelar sai da configuração."
    );
    return;
  }
  if (command === "/uso") {
    await handleUsageCommand(cfg, auth, chatId);
    return;
  }
  if (command === "/configurar") {
    await handleConfigureCommand(cfg, auth, chatId);
    return;
  }
  if (command === "/cancelar") {
    await handleCancelCommand(cfg, auth, chatId);
    return;
  }
  if (command === "/contas") {
    await handleFixedBillsCommand(cfg, auth, chatId);
    return;
  }
  if (command === "/progresso") {
    await handleProgressCommand(cfg, auth, chatId);
    return;
  }
  // Comando desconhecido: no Telegram, ignora em silêncio; no site, cai
  // no fluxo de texto e responde "Não entendi" (mais útil que silêncio).
  if (command && !cfg.sink) return;

  // Onboarding ativo (qualquer passo exceto o convite inicial): o texto
  // responde à pergunta atual.
  const obState = await loadOnboarding(auth, chatId);
  if (obState && obState.step !== "welcome") {
    const { state: next, effect } = applyOnboardingText(obState, text);
    if (effect.kind === "send_step") await sendOnboardingStep(cfg, auth, chatId, next);
    else await sendMessage(cfg, chatId, effect.text);
    return;
  }

  // Correção de um gasto salvo (v1.8.0): o texto responde ao campo em correção.
  const fixState = await getExpenseState(auth.db, auth.userId, chatId);
  if (fixState?.kind === "fixing") {
    await handleFixValue(cfg, auth, jwt, chatId, fixState, text);
    return;
  }

  // Papo (v1.7): saudação/agradecimento responde sem gastar IA.
  const smallTalk = detectSmallTalk(text);
  if (smallTalk) {
    await sendMessage(cfg, chatId, smallTalkText(smallTalk));
    return;
  }
  // Pergunta de consulta (v1.7): dados reais do mês, sem IA.
  // Viewer pode consultar — só a escrita exige can_add.
  const query = detectQuery(text);
  if (query) {
    await handleMonthQuery(cfg, auth, chatId, query);
    return;
  }
  // Dividir lançamento (v1.21.0): só no app, na aba Lançamentos.
  if (detectSplitRequest(text)) {
    await sendMessage(cfg, chatId, splitRequestText());
    return;
  }
  // Excluir conta (v1.25.0): só no app, na aba Conta — nunca pelo chat.
  if (detectDeleteAccountRequest(text)) {
    await sendMessage(cfg, chatId, deleteAccountRequestText());
    return;
  }
  // Extrato colado como texto (v1.6.1): 3+ linhas com data + valor
  // vão para a importação; o resto é gasto único.
  if (classifyTextMessage(text) === "statement") {
    await handlePastedStatementInput(cfg, auth, jwt, chatId, text);
  } else {
    await handleExpenseInput(cfg, auth, jwt, chatId, { text });
  }
}

export async function handleTelegramUpdate(update: TelegramUpdate): Promise<void> {
  const cfg = config();

  if (update.callback_query) {
    const query = update.callback_query;
    const chatId = query.message?.chat.id;
    if (chatId === undefined) return;
    try {
      const linked = await getLinkedAuth(cfg, chatId);
      if (!linked) return; // sem vínculo, não há o que confirmar.
      // Botões do onboarding (prefixo "ob:") têm fluxo próprio.
      if (query.data?.startsWith("ob:")) {
        await handleOnboardingCallback(cfg, linked.auth, linked.jwt, chatId, query);
        return;
      }
      await handleCallback(cfg, linked.auth, linked.jwt, query);
    } catch (err) {
      console.error("Erro no callback_query:", err instanceof Error ? err.message : err);
      // v1.8.1: sem isso o botão falhava em silêncio — o usuário tocava
      // e nada acontecia. O caminho de mensagens já avisa com "Ops...".
      await sendMessage(cfg, chatId, "Ops, algo deu errado por aqui. Pode tentar de novo?").catch(() => undefined);
    }
    return;
  }

  const msg = update.message;
  if (!msg) return;
  const chatId = msg.chat.id;

  const text = msg.text ?? "";
  const command = text.startsWith("/") ? text.split(" ")[0].split("@")[0] : "";

  try {
    // /vincular funciona sem vínculo prévio — é ele que cria o vínculo.
    if (command === "/vincular") {
      const code = text.split(/\s+/)[1] ?? "";
      await handleLinkCommand(cfg, chatId, code);
      return;
    }

    const linked = await getLinkedAuth(cfg, chatId);
    if (!linked) {
      // Chat sem vínculo: só explica como vincular (não processa gastos).
      await sendMessage(cfg, chatId, `Este bot é só para pessoas autorizadas.\n\n${LINK_INSTRUCTIONS}`).catch(() => undefined);
      return;
    }
    const { jwt, auth } = linked;

    // Comandos (v1.31.0): mesmo pipeline de handleTextInput — comandos são
    // roteados antes do onboarding e da correção (ex.: /cancelar sai dos
    // dois), como antes. Sem mídia, o resto do texto segue abaixo.
    if (command) {
      await handleTextInput(cfg, auth, jwt, chatId, text);
      return;
    }

    // Onboarding ativo (qualquer passo exceto o convite inicial): o
    // texto responde à pergunta atual e foto/voz/documento não são
    // gastos — pede para concluir ou cancelar primeiro, sem perder a
    // mensagem.
    const obState = await loadOnboarding(auth, chatId);
    if (obState && obState.step !== "welcome") {
      if (msg.text) {
        const { state: next, effect } = applyOnboardingText(obState, msg.text);
        if (effect.kind === "send_step") await sendOnboardingStep(cfg, auth, chatId, next);
        else await sendMessage(cfg, chatId, effect.text);
        return;
      }
      if (msg.photo?.length || msg.voice || msg.document) {
        await sendMessage(
          cfg,
          chatId,
          "Você está no meio da configuração — conclua (ou envie /cancelar) para voltar a registrar gastos por foto, voz ou extrato."
        );
        return;
      }
    }

    // Correção de um gasto salvo (v1.8.0): o texto responde ao campo
    // em correção e foto/voz/documento não são gastos — pede para
    // concluir ou cancelar primeiro, sem perder o lançamento salvo.
    const fixState = await getExpenseState(auth.db, auth.userId, chatId);
    if (fixState?.kind === "fixing") {
      if (msg.text) {
        await handleFixValue(cfg, auth, jwt, chatId, fixState, msg.text);
        return;
      }
      if (msg.photo?.length || msg.voice || msg.document) {
        await sendMessage(
          cfg,
          chatId,
          "Você está corrigindo um lançamento — envie o novo valor (ou /cancelar para sair sem mudar nada)."
        );
        return;
      }
    }

    if (msg.document) {
      await handleDocumentInput(cfg, auth, jwt, chatId, msg.document);
    } else if (msg.photo?.length) {
      const largest = msg.photo[msg.photo.length - 1];
      const image = await downloadTelegramFile(cfg, largest.file_id);
      await handleExpenseInput(cfg, auth, jwt, chatId, { image, text: msg.caption });
    } else if (msg.voice) {
      const audio = await downloadTelegramFile(cfg, msg.voice.file_id);
      await handleExpenseInput(cfg, auth, jwt, chatId, { audio });
    } else if (msg.text) {
      // Texto: mesmo pipeline do chat no site (v1.31.0).
      await handleTextInput(cfg, auth, jwt, chatId, msg.text);
    }
  } catch (err) {
    console.error("Erro ao processar update:", err instanceof Error ? err.message : err);
    await sendMessage(cfg, chatId, "Ops, algo deu errado por aqui. Pode tentar de novo?").catch(() => undefined);
  }
}

// --- Chat no site (v1.31.0) -------------------------------------------------
// Mesmo assistente do Telegram, sem Telegram: a rota /api/chat/message
// autentica com o JWT do app e chama estas funções. As respostas voltam
// como JSON ({ text, buttons?, document? }) em vez de irem para a Bot API.
//
// Estado persistido (telegram_pending, telegram_onboarding, telegram_imports)
// é o mesmo do bot — a chave é o chat sintético abaixo, estável por usuário
// e NEGATIVO: nunca colide com um chat de usuário do Telegram (positivo) e
// separa o estado do site do estado do Telegram do mesmo usuário.
export interface WebChatMessage {
  text: string;
  buttons?: InlineButton[][];
  document?: { filename: string; content: string; mime: string };
}

export function webChatId(userId: string): number {
  let h = 0;
  for (let i = 0; i < userId.length; i++) h = (Math.imul(h, 31) + userId.charCodeAt(i)) | 0;
  return -Math.abs(h) - 1;
}

// Remove emoji do rótulo dos botões (a web não usa emoji desde a v1.28.0 —
// só o cromo da UI; o texto do assistente continua como no Telegram).
function cleanButtonLabel(text: string): string {
  return text
    .replace(/[\p{Extended_Pictographic}\uFE0F\u21A9\u21AA]/gu, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function collectSink(): { sink: BotSink; messages: WebChatMessage[] } {
  const messages: WebChatMessage[] = [];
  const sink: BotSink = {
    async sendText(text, buttons) {
      const clean = buttons?.map((row) =>
        row.map((b) => ({ text: cleanButtonLabel(b.text), callback_data: b.callback_data }))
      );
      messages.push({ text, buttons: clean });
    },
    async sendDocument(filename, content, caption, mime) {
      messages.push({ text: caption, document: { filename, content, mime: mime ?? "text/csv" } });
    },
  };
  return { sink, messages };
}

async function runWebChat(
  auth: Authed,
  jwt: string,
  run: (cfg: BotConfig, chatId: number) => Promise<void>
): Promise<WebChatMessage[]> {
  const { sink, messages } = collectSink();
  const cfg: BotConfig = { ...config(), sink, usageSource: "web-chat" };
  const chatId = webChatId(auth.userId);
  try {
    await run(cfg, chatId);
  } catch (err) {
    console.error("Erro no chat no site:", err instanceof Error ? err.message : err);
    messages.push({ text: "Ops, algo deu errado por aqui. Pode tentar de novo?" });
  }
  return messages;
}

/** Uma mensagem de texto do usuário no chat no site. */
export async function handleWebChatMessage(
  auth: Authed,
  jwt: string,
  text: string
): Promise<WebChatMessage[]> {
  return runWebChat(auth, jwt, (cfg, chatId) => handleTextInput(cfg, auth, jwt, chatId, text));
}

/** Um toque num botão de ação do painel (Corrigir/Desfazer etc.). O
 * `data` é o mesmo callback_data do Telegram; o fluxo é o mesmo. */
export async function handleWebChatAction(
  auth: Authed,
  jwt: string,
  data: string
): Promise<WebChatMessage[]> {
  return runWebChat(auth, jwt, async (cfg, chatId) => {
    const query: TelegramCallbackQuery = {
      id: `web-${Date.now()}`,
      data,
      message: { message_id: 0, chat: { id: chatId } },
    };
    if (data.startsWith("ob:")) {
      await handleOnboardingCallback(cfg, auth, jwt, chatId, query);
    } else {
      await handleCallback(cfg, auth, jwt, query);
    }
  });
}
