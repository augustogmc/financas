// Sincronização Pluggy (v1.33.1): importa transações e saldos do item
// MeuPluggy para o app — cron diário + botão manual na Conta.
//
// O motor é puro em relação ao back-end: não importa nada de
// backend.ts (para não criar ciclo) e recebe o cliente Supabase por
// injeção. Toda a escrita no banco passa pelas funções SECURITY DEFINER
// da migração 0016 (get_active_pluggy_items, upsert_pluggy_account,
// insert_pluggy_transaction, mark_pluggy_item_* e log_pluggy_sync) — é
// o único caminho do cron (sem JWT) para gravar, no mesmo padrão da
// get_due_fixed_bills (migração 0011).
//
// Transações vão pelo endpoint v2 (cursor) via fetchAllTransactions:
// o GET /transactions legado devolve 410 Gone (ENDPOINT_DEPRECATED)
// para aplicações criadas a partir de 02/06/2026 — a nossa é de
// 11/12/2026. O método legado fetchTransactions está @deprecated no
// SDK 0.98.0 e não pode mais ser usado.
//
// Escopo mínimo: só contas + transações. Não persiste identidade, CPF,
// agência/conta, crédito, empréstimos nem investimentos (owner e
// taxNumber da conta e paymentData da transação são descartados).
// Auditoria só com item_id e contagens — sem descrições nem valores.

import type { SupabaseClient } from "@supabase/supabase-js";
import { PluggyClient, type Account, type Item, type Transaction } from "pluggy-sdk";
import { DEFAULT_CATEGORIES, INCOME_CATEGORIES } from "../categories.js";

/** Só importar transações a partir da data da conexão (sem backfill). */
export const PLUGGY_SYNC_FROM = "2026-12-11";

/** Dias antes do vencimento da autorização para avisar no Telegram. */
export const PLUGGY_CONSENT_WARNING_DAYS = 30;

export interface PluggySyncItemResult {
  /** id da linha em pluggy_items (uuid). */
  itemId: string;
  /** item_id na Pluggy. */
  pluggyItemId: string;
  institutionName: string | null;
  imported: number;
  existing: number;
  skipped: number;
  accounts: number;
  status: "ok" | "error";
  error?: string;
  consentExpiresAt: string | null;
  warningSent: boolean;
}

export interface PluggySyncSummary {
  items: PluggySyncItemResult[];
  imported: number;
  existing: number;
  skipped: number;
  accounts: number;
  warnings: number;
}

export interface PluggySyncDeps {
  /** Cliente Supabase: anonClient() no cron, auth.db no manual. */
  db: SupabaseClient;
  /** Fábrica do cliente Pluggy (injetável para teste). */
  createClient?: (clientId: string, clientSecret: string) => PluggyClient;
  /** Token do bot; padrão: TELEGRAM_BOT_TOKEN. Sem ele, o aviso não sai. */
  telegramBotToken?: string;
  /** "Agora" (injetável para teste). */
  now?: Date;
  /** Manual: sincronizar só os itens deste usuário. */
  userIdFilter?: string;
}

interface PluggyItemRow {
  id: string;
  user_id: string;
  household_id: string;
  item_id: string;
  institution_name: string | null;
  status: string;
  consent_expires_at: string | null;
  chat_id: number | null;
}

/** Lê as credenciais da Pluggy; falha fechada com erro claro sem elas. */
function pluggyCredentials(): { clientId: string; clientSecret: string } {
  const clientId = process.env.PLUGGY_CLIENT_ID ?? "";
  const clientSecret = process.env.PLUGGY_CLIENT_SECRET ?? "";
  if (!clientId || !clientSecret) {
    throw new Error(
      "Integração com a Pluggy não configurada no servidor (faltam PLUGGY_CLIENT_ID / PLUGGY_CLIENT_SECRET)."
    );
  }
  return { clientId, clientSecret };
}

// --- Mapeamento de categoria -------------------------------------------------
//
// Nomes em inglês da categorização da Pluggy (docs.pluggy.ai, guia
// "Transaction Categorization", árvore de categorias). A chave é o nome
// da folha, em minúsculas. Sem mapeamento, o fallback é por tipo:
// despesa → "Diversos", receita → "Outros".

const PLUGGY_CATEGORY_MAP: Record<string, string> = {
  // Renda
  salary: "Salário",
  retirement: "Outros",
  "entrepreneurial activities": "Freelance",
  "government aid": "Outros",
  "non-recurring income": "Outros",
  income: "Outros",
  "proceeds interests and dividends": "Outros",
  cashback: "Outros",
  // Moradia
  rent: "Moradia",
  houseware: "Moradia",
  housing: "Moradia",
  water: "Moradia",
  electricity: "Moradia",
  gas: "Moradia",
  utilities: "Moradia",
  "home insurance": "Moradia",
  // Alimentação
  groceries: "Alimentação",
  "eating out": "Alimentação",
  "food delivery": "Alimentação",
  "food and drinks": "Alimentação",
  // Transporte
  "taxi and ride-hailing": "Transporte",
  "public transportation": "Transporte",
  "car rental": "Transporte",
  bicycle: "Transporte",
  transportation: "Transporte",
  automotive: "Transporte",
  "gas stations": "Transporte",
  parking: "Transporte",
  "tolls and in-vehicle payment": "Transporte",
  "vehicle maintenance": "Transporte",
  "traffic tickets": "Transporte",
  "vehicle insurance": "Transporte",
  "bus tickets": "Transporte",
  // Saúde
  dentist: "Saúde",
  pharmacy: "Saúde",
  optometry: "Saúde",
  "hospital clinics and labs": "Saúde",
  healthcare: "Saúde",
  "health insurance": "Saúde",
  "gyms and fitness centers": "Saúde",
  "sports practice": "Saúde",
  wellness: "Saúde",
  "wellness and fitness": "Saúde",
  // Educação
  education: "Educação",
  "online courses": "Educação",
  university: "Educação",
  school: "Educação",
  kindergarten: "Educação",
  bookstore: "Educação",
  // Cuidados pessoais e vestuário
  clothing: "Cuidados pessoais e vestuário",
  // Lazer e entretenimento
  leisure: "Lazer e entretenimento",
  tickets: "Lazer e entretenimento",
  "stadiums and arenas": "Lazer e entretenimento",
  "landmarks and museums": "Lazer e entretenimento",
  "cinema, theater and concerts": "Lazer e entretenimento",
  lottery: "Lazer e entretenimento",
  "online bet": "Lazer e entretenimento",
  gambling: "Lazer e entretenimento",
  "airport and airlines": "Lazer e entretenimento",
  accommodation: "Lazer e entretenimento",
  "mileage programs": "Lazer e entretenimento",
  travel: "Lazer e entretenimento",
  // Tecnologia e assinaturas
  internet: "Tecnologia e assinaturas",
  mobile: "Tecnologia e assinaturas",
  tv: "Tecnologia e assinaturas",
  telecommunications: "Tecnologia e assinaturas",
  gaming: "Tecnologia e assinaturas",
  "video streaming": "Tecnologia e assinaturas",
  "music streaming": "Tecnologia e assinaturas",
  "digital services": "Tecnologia e assinaturas",
  // Impostos e taxas
  "income taxes": "Impostos e taxas",
  "taxes on investments": "Impostos e taxas",
  "tax on financial operations": "Impostos e taxas",
  taxes: "Impostos e taxas",
  "urban land and building tax": "Impostos e taxas",
  "vehicle ownership taxes and fees": "Impostos e taxas",
  // Dívidas e financiamentos
  "late payment and overdraft costs": "Dívidas e financiamentos",
  "interests charged": "Dívidas e financiamentos",
  loans: "Dívidas e financiamentos",
  financing: "Dívidas e financiamentos",
  "real estate financing": "Dívidas e financiamentos",
  "vehicle financing": "Dívidas e financiamentos",
  "student loan": "Dívidas e financiamentos",
  "loans and financing": "Dívidas e financiamentos",
  // Diversos (sem categoria melhor no app)
  donations: "Diversos",
  alimony: "Diversos",
  "blocked balances": "Diversos",
  "legal obligations": "Diversos",
  "bank fees": "Diversos",
  "account fees": "Diversos",
  "wire transfer fees and atm fees": "Diversos",
  "credit card fees": "Diversos",
  "life insurance": "Diversos",
  insurance: "Diversos",
  "online shopping": "Diversos",
  electronics: "Diversos",
  "pet supplies and vet": "Diversos",
  "kids and toys": "Diversos",
  "sports goods": "Diversos",
  "office supplies": "Diversos",
  shopping: "Diversos",
  services: "Diversos",
  "automatic investment": "Diversos",
  "fixed income": "Diversos",
  "mutual funds": "Diversos",
  "variable income": "Diversos",
  margin: "Diversos",
  pension: "Diversos",
  investments: "Diversos",
  transfers: "Diversos",
  "third-party transfers": "Diversos",
  "same person transfer": "Diversos",
  "transfer - boleto": "Diversos",
  "transfer - cash": "Diversos",
  "transfer - check": "Diversos",
  "transfer - doc": "Diversos",
  "transfer - foreign exchange": "Diversos",
  "transfer - internal": "Diversos",
  "transfer - pix": "Diversos",
  "transfer - ted": "Diversos",
  "credit card payment": "Diversos",
};

/**
 * Mapeia a categoria da Pluggy para a lista fixa do app. Sem mapeamento
 * (ou categoria nula — a Pluggy devolve null quando não tem o recurso de
 * categorização), o fallback é por tipo. Se o mapeamento cair numa
 * categoria do tipo errado (ex.: "Salário" numa despesa), cai no fallback.
 */
export function mapPluggyCategory(
  pluggyCategory: string | null | undefined,
  type: "receita" | "despesa"
): string {
  const key = (pluggyCategory ?? "").trim().toLowerCase();
  const mapped = key ? PLUGGY_CATEGORY_MAP[key] : undefined;
  if (mapped) {
    if (
      type === "receita" &&
      (INCOME_CATEGORIES as readonly string[]).includes(mapped)
    ) {
      return mapped;
    }
    if (
      type === "despesa" &&
      (DEFAULT_CATEGORIES as readonly string[]).includes(mapped)
    ) {
      return mapped;
    }
  }
  return type === "receita" ? "Outros" : "Diversos";
}

export interface MappedPluggyTransaction {
  type: "receita" | "despesa";
  description: string;
  amount: number;
  category: string;
  /** YYYY-MM-DD. */
  date: string;
  externalId: string;
}

function toISODate(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

/**
 * Mapeia uma transação da Pluggy para a linha de `transactions`.
 * Devolve null quando a transação deve ser ignorada: data anterior a
 * PLUGGY_SYNC_FROM ou valor zero. O tipo vem do campo `type` (DEBIT →
 * despesa, CREDIT → receita); sem ele, vale o sinal do valor. O valor
 * é sempre positivo (o `amount > 0` da tabela é check).
 */
export function mapPluggyTransaction(
  tx: Pick<Transaction, "id" | "date" | "description" | "type" | "amount" | "category">
): MappedPluggyTransaction | null {
  const date = toISODate(tx.date);
  if (!date || date < PLUGGY_SYNC_FROM) return null;
  const rawAmount = Number(tx.amount);
  if (!Number.isFinite(rawAmount) || rawAmount === 0) return null;
  const type: "receita" | "despesa" =
    tx.type === "CREDIT"
      ? "receita"
      : tx.type === "DEBIT"
        ? "despesa"
        : rawAmount < 0
          ? "despesa"
          : "receita";
  const amount = Math.round(Math.abs(rawAmount) * 100) / 100;
  if (amount <= 0) return null;
  const description = (tx.description ?? "").trim() || "Lançamento Pluggy";
  return {
    type,
    description,
    amount,
    category: mapPluggyCategory(tx.category ?? null, type),
    date,
    externalId: String(tx.id),
  };
}

// --- Erro real, nunca "Erro interno." genérico -------------------------------
//
// O SDK da Pluggy rejeita com o corpo do erro da API (objeto simples,
// não Error) — ex.: { code: "ENDPOINT_DEPRECATED", codeDescription:
// "This endpoint is deprecated. Use GET /v2/transactions..." }. O catch
// antigo fazia `err instanceof Error ? err.message : "Erro interno."`,
// por isso a auditoria da primeira sincronização real só dizia
// "Erro interno." e o motivo (410 Gone) nunca aparecia em lugar nenhum.

/**
 * Extrai a mensagem real de um valor rejeitado, mesmo quando não é
 * Error. Só cai em "Erro interno." quando não há nenhuma informação.
 */
export function pluggyErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message || "Erro interno.";
  if (typeof err === "string" && err.trim()) return err;
  if (err && typeof err === "object") {
    const o = err as Record<string, unknown>;
    const code = typeof o.code === "string" && o.code ? o.code : "";
    const status =
      typeof o.status === "number"
        ? String(o.status)
        : typeof o.statusCode === "number"
          ? String(o.statusCode)
          : "";
    const detail =
      (typeof o.message === "string" && o.message) ||
      (typeof o.codeDescription === "string" && o.codeDescription) ||
      "";
    const label = [code, status].filter(Boolean).join(" ");
    if (label && detail) return `Pluggy (${label}): ${detail}`;
    if (label) return `Pluggy (${label})`;
    if (detail) return detail;
  }
  return "Erro interno.";
}

// --- Motor da sincronização --------------------------------------------------

/** Erro de autorização na Pluggy (consentimento vencido/revogado). */
class PluggyAuthError extends Error {}

/**
 * Detecta erro de autorização no item: o guia do Meu Pluggy garante que
 * a autorização vencida volta com status LOGIN_ERROR e
 * error.code = USER_AUTHORIZATION_EXPIRED. O enum do SDK 0.98.0 não tem
 * esse código, então a comparação é por string solta.
 */
function isAuthError(item: Item): boolean {
  if (item.status === "LOGIN_ERROR") return true;
  const code = (item.error as { code?: unknown } | null)?.code;
  return code === "USER_AUTHORIZATION_EXPIRED";
}

async function sendTelegramMessage(
  token: string,
  chatId: number,
  text: string
): Promise<boolean> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text }),
    });
    if (!res.ok) {
      console.warn("[pluggy] aviso de vencimento não enviado:", res.status);
      return false;
    }
    return true;
  } catch (err) {
    console.warn(
      "[pluggy] falha ao enviar aviso de vencimento:",
      err instanceof Error ? err.message : err
    );
    return false;
  }
}

async function auditSync(
  db: SupabaseClient,
  item: PluggyItemRow,
  result: PluggySyncItemResult
): Promise<void> {
  const { error } = await db.rpc("log_pluggy_sync", {
    p_user_id: item.user_id,
    p_household_id: item.household_id,
    p_item_id: item.id,
    p_imported: result.imported,
    p_existing: result.existing,
    p_skipped: result.skipped,
    p_accounts: result.accounts,
    p_status: result.status === "ok" ? "success" : "error",
    p_error: result.error ?? null,
  });
  if (error) {
    console.warn("[pluggy] falha ao auditar sincronização:", error.message);
  }
}

async function syncOneItem(
  db: SupabaseClient,
  pluggy: PluggyClient,
  item: PluggyItemRow,
  now: Date,
  telegramToken: string
): Promise<PluggySyncItemResult> {
  const result: PluggySyncItemResult = {
    itemId: item.id,
    pluggyItemId: item.item_id,
    institutionName: item.institution_name ?? null,
    imported: 0,
    existing: 0,
    skipped: 0,
    accounts: 0,
    status: "ok",
    consentExpiresAt: item.consent_expires_at ?? null,
    warningSent: false,
  };
  try {
    const fetched = await pluggy.fetchItem(item.item_id);
    if (fetched.consentExpiresAt) {
      result.consentExpiresAt = new Date(fetched.consentExpiresAt).toISOString();
    }
    if (isAuthError(fetched)) {
      throw new PluggyAuthError(
        "Autorização vencida ou revogada na Pluggy — é preciso autorizar de novo no widget."
      );
    }
    const accounts = await pluggy.fetchAccounts(item.item_id);
    for (const account of accounts.results ?? []) {
      const { error: accError } = await db.rpc("upsert_pluggy_account", {
        p_item_id: item.id,
        p_account_id: account.id,
        p_name: account.name,
        p_type: account.type,
        p_subtype: (account as Account).subtype ?? null,
        p_balance: account.balance,
        p_currency: account.currencyCode ?? "BRL",
      });
      if (accError) {
        throw new Error(`Falha ao gravar conta da Pluggy: ${accError.message}`);
      }
      result.accounts += 1;
      // Endpoint v2 (cursor): o GET /transactions legado devolve 410 Gone
      // para aplicações criadas a partir de 02/06/2026 — a nossa é de
      // 11/12/2026. dateFrom é >= (não >), então pedir o corte direto;
      // o filtro em código por >= PLUGGY_SYNC_FROM fica como rede de
      // segurança (mapPluggyTransaction já descarta o resto).
      const transactions = await pluggy.fetchAllTransactions(account.id, {
        dateFrom: PLUGGY_SYNC_FROM,
      });
      for (const tx of transactions ?? []) {
        const mapped = mapPluggyTransaction(tx);
        if (!mapped) {
          result.skipped += 1;
          continue;
        }
        const { data: inserted, error: insError } = await db.rpc(
          "insert_pluggy_transaction",
          {
            p_item_id: item.id,
            p_type: mapped.type,
            p_description: mapped.description,
            p_amount: mapped.amount,
            p_category: mapped.category,
            p_date: mapped.date,
            p_external_id: mapped.externalId,
          }
        );
        if (insError) {
          throw new Error(`Falha ao gravar lançamento importado: ${insError.message}`);
        }
        if (inserted) result.imported += 1;
        else result.existing += 1;
      }
    }
    const { error: markError } = await db.rpc("mark_pluggy_item_synced", {
      p_item_id: item.id,
      p_status: "active",
      p_consent_expires_at: result.consentExpiresAt,
    });
    if (markError) {
      console.warn("[pluggy] falha ao marcar item sincronizado:", markError.message);
    }
    // Aviso de vencimento da autorização (menos de 30 dias, sem IA).
    if (result.consentExpiresAt && item.chat_id && telegramToken) {
      const expiresMs = new Date(result.consentExpiresAt).getTime();
      const diffMs = expiresMs - now.getTime();
      if (diffMs > 0 && diffMs < PLUGGY_CONSENT_WARNING_DAYS * 24 * 3600 * 1000) {
        const dateStr = new Date(result.consentExpiresAt).toLocaleDateString("pt-BR", {
          timeZone: "America/Sao_Paulo",
        });
        const name = result.institutionName ?? "Seu banco";
        const sent = await sendTelegramMessage(
          telegramToken,
          item.chat_id,
          `A autorização do banco ${name} no app de finanças vence em ${dateStr} (menos de 30 dias). Para continuar importando seus gastos, abra o app → Conta → Conectar banco e autorize de novo no widget (escolha MeuPluggy).`
        );
        result.warningSent = sent;
      }
    }
  } catch (err) {
    const message = pluggyErrorMessage(err);
    result.status = "error";
    result.error = message;
    // O motivo real precisa aparecer nos Runtime Logs da Vercel — a rota
    // manual não vê o erro do item (ele vira resumo), então logar aqui.
    console.error("[pluggy-sync]", message);
    if (err instanceof PluggyAuthError) {
      const { error: markError } = await db.rpc("mark_pluggy_item_error", {
        p_item_id: item.id,
        p_consent_expires_at: result.consentExpiresAt,
      });
      if (markError) {
        console.warn("[pluggy] falha ao marcar item com erro:", markError.message);
      }
    }
  }
  await auditSync(db, item, result);
  return result;
}

/**
 * Resposta da sincronização manual (v1.33.1): se algum item falhou, a
 * resposta sinaliza a falha — nunca "ok: true" com um item em erro.
 * A v1.33.0 devolvia ok: true mesmo com o item em erro, e a Conta
 * mostrava "Sincronizado" enquanto a auditoria dizia "Erro interno.".
 * O 502 cai no ramo de erro da Conta, que exibe a mensagem do item.
 * (Fica aqui, não na rota: o Next só aceita os exports padrão de rota
 * nos arquivos route.ts.)
 */
export function pluggySyncResponse(result: PluggySyncSummary): {
  status: number;
  body: Record<string, unknown>;
} {
  const failed = result.items.filter((i) => i.status === "error");
  if (failed.length > 0) {
    const error = failed
      .map((i) => `${i.institutionName ?? "Banco"}: ${i.error ?? "falha na sincronização"}`)
      .join(" ");
    return { status: 502, body: { ok: false, error, ...result } };
  }
  return { status: 200, body: { ok: true, ...result } };
}

/**
 * Sincroniza todos os itens ativos (cron) ou só os de um usuário
 * (manual, via userIdFilter). Um item com erro não quebra os demais.
 * Falha fechada sem as credenciais Pluggy — antes de qualquer chamada.
 */
export async function runPluggySync(deps: PluggySyncDeps): Promise<PluggySyncSummary> {
  const { clientId, clientSecret } = pluggyCredentials();
  const createClient =
    deps.createClient ??
    ((id: string, secret: string) => new PluggyClient({ clientId: id, clientSecret: secret }));
  const pluggy = createClient(clientId, clientSecret);
  const now = deps.now ?? new Date();
  const telegramToken = deps.telegramBotToken ?? process.env.TELEGRAM_BOT_TOKEN ?? "";

  const { data, error } = await deps.db.rpc("get_active_pluggy_items");
  if (error) {
    throw new Error(`Não consegui listar as conexões Pluggy: ${error.message}`);
  }
  const allItems = (data ?? []) as PluggyItemRow[];
  const targets = deps.userIdFilter
    ? allItems.filter((i) => i.user_id === deps.userIdFilter)
    : allItems;

  const summary: PluggySyncSummary = {
    items: [],
    imported: 0,
    existing: 0,
    skipped: 0,
    accounts: 0,
    warnings: 0,
  };
  for (const item of targets) {
    const result = await syncOneItem(deps.db, pluggy, item, now, telegramToken);
    summary.items.push(result);
    summary.imported += result.imported;
    summary.existing += result.existing;
    summary.skipped += result.skipped;
    summary.accounts += result.accounts;
    if (result.warningSent) summary.warnings += 1;
  }
  return summary;
}
