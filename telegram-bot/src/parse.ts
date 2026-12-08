// Parse e formatação do gasto extraído pelo Gemini.
// Função pura e testável (tests/parse.test.ts) — não depende de
// Telegram, Gemini ou rede.
import { DEFAULT_CATEGORIES, INCOME_CATEGORIES, isValidCategory } from "./categories.js";

export interface ParsedExpense {
  type: "receita" | "despesa";
  description: string;
  amount: number;
  category: string;
  date: string; // YYYY-MM-DD
  /** v1.6.3 (só extrato): a IA não deixou claro o tipo — o usuário define antes de importar. */
  needsType?: boolean;
  /** v1.6.3 (só extrato): a categoria ficou no genérico do tipo — o usuário define antes de importar. */
  needsCategory?: boolean;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function todayBrasilia(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const n = Number(value.replace(",", "."));
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function validDate(value: unknown): string | null {
  if (typeof value !== "string" || !DATE_RE.test(value)) return null;
  const d = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? null : value;
}

/**
 * Valida o JSON devolvido pelo Gemini. Aceita objeto ou string com um
 * {...} embutido (o modelo às vezes devolve texto ao redor do JSON).
 * Categoria fora das listas do app vira o genérico do tipo ("Diversos"
 * para despesa, "Outros" para receita); data ausente/inválida
 * vira hoje. Devolve erro legível quando não dá para extrair o valor.
 */
export type ParseExpenseError = { error: string; code: "no_value" | "invalid" };

export function parseExpenseJson(input: unknown): { expense: ParsedExpense } | ParseExpenseError {
  let obj: unknown = input;
  if (typeof input === "string") {
    const match = input.match(/\{[\s\S]*\}/);
    if (!match) return { error: "Não encontrei um gasto nessa mensagem.", code: "invalid" };
    try {
      obj = JSON.parse(match[0]);
    } catch {
      return { error: "Não consegui ler a resposta da IA.", code: "invalid" };
    }
  }
  if (!obj || typeof obj !== "object") return { error: "Resposta da IA inválida.", code: "invalid" };
  const o = obj as Record<string, unknown>;

  const type = o.type === "receita" ? "receita" : o.type === "despesa" ? "despesa" : null;
  if (!type) return { error: "Não consegui identificar se é receita ou despesa.", code: "invalid" };

  const amount = asNumber(o.amount);
  if (amount === null || amount <= 0) {
    // v1.7: a mensagem antiga ("Não consegui extrair o valor...") não
    // é mais enviada ao usuário — o handler responde com
    // missingValueText() ou humanFallbackText(). O texto aqui é só
    // diagnóstico interno.
    return { error: "Sem valor — não consegui identificar o valor do gasto.", code: "no_value" };
  }

  const description = typeof o.description === "string" && o.description.trim()
    ? o.description.trim().slice(0, 200)
    : type === "receita" ? "Receita" : "Gasto";
  const rawCategory = typeof o.category === "string" ? o.category.trim() : "";
  const fallback = type === "receita" ? "Outros" : "Diversos";
  const category = isValidCategory(type, rawCategory) ? rawCategory : fallback;
  const date = validDate(o.date) ?? todayBrasilia();

  return { expense: { type, description, amount: Math.round(amount * 100) / 100, category, date } };
}

const brl = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });

/** Formata um valor em reais (pt-BR): 3500 -> "R$ 3.500,00". */
export function formatBRL(amount: number): string {
  return brl.format(amount);
}

/**
 * Lê um valor digitado pelo usuário no Telegram, com tolerância a
 * formato brasileiro: "3500", "3.500", "3.500,00", "R$ 3.500,50",
 * "3500,50", "45.5". Regras (convenção pt-BR):
 * - "R$" no início e espaços são ignorados;
 * - com ponto E vírgula, o ponto é milhar e a vírgula é decimal;
 * - só vírgula: vírgula é decimal ("3500,50" = 3500.50);
 * - só ponto: com 1 ou 2 dígitos depois é decimal ("45.5" = 45.5);
 *   com exatamente 3 dígitos depois é milhar ("3.500" = 3500);
 *   com vários pontos, todos são milhar ("1.250.000" = 1250000).
 * Devolve null quando não dá para extrair um valor positivo.
 */
export function parseAmount(input: string): number | null {
  if (typeof input !== "string") return null;
  let s = input.trim().replace(/^\s*R\$\s*/i, "").replace(/\s+/g, "");
  if (!s || /[^0-9.,]/.test(s)) return null;
  const hasDot = s.includes(".");
  const hasComma = s.includes(",");
  if (hasDot && hasComma) {
    s = s.replace(/\./g, "").replace(",", ".");
  } else if (hasComma) {
    s = s.replace(",", ".");
  } else if (hasDot) {
    const parts = s.split(".");
    if (parts.length > 2) {
      s = parts.join("");
    } else if (parts[1].length === 3 && parts[0].length >= 1 && parts[0].length <= 3) {
      s = parts.join("");
    }
    // Senão o ponto é decimal e fica como está.
  }
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * 100) / 100;
}

/**
 * Valida a LISTA de transações devolvida pelo Gemini para um extrato.
 * Aceita objeto {"transactions": [...]} ou string com o JSON embutido.
 * Limita a 200 lançamentos (o resto conta como descartado).
 *
 * Diferente do gasto único, o parse aqui é TOLERANTE e nunca esconde
 * o que não entendeu (v1.6.3):
 * - item sem valor válido -> descartado (conta em `discarded`);
 * - item sem tipo claro -> mantido com `needsType` (o usuário define
 *   [Receita]/[Despesa] antes de importar; o tipo "despesa" é só um
 *   placeholder de exibição até lá);
 * - categoria inválida ou genérica ("Outros"/"Diversos") -> mantido com
 *   `needsCategory` (o usuário escolhe a categoria antes de importar).
 * Data ausente/inválida vira hoje, como no gasto único.
 * Só há `{ error }` quando o JSON em si não dá para ler.
 */
export function parseStatementJson(
  input: unknown
): { transactions: ParsedExpense[]; discarded: number } | { error: string } {
  let obj: unknown = input;
  if (typeof input === "string") {
    const match = input.match(/\{[\s\S]*\}/);
    if (!match) return { error: "Não encontrei lançamentos nesse extrato." };
    try {
      obj = JSON.parse(match[0]);
    } catch {
      return { error: "Não consegui ler a resposta da IA sobre o extrato." };
    }
  }
  if (!obj || typeof obj !== "object") return { error: "Resposta da IA inválida." };
  const list = (obj as Record<string, unknown>).transactions;
  if (!Array.isArray(list)) {
    return { error: "Não encontrei lançamentos nesse extrato." };
  }
  const transactions: ParsedExpense[] = [];
  let discarded = Math.max(0, list.length - 200);
  for (const item of list.slice(0, 200)) {
    const parsed = parseStatementItem(item);
    if (parsed) transactions.push(parsed);
    else discarded++;
  }
  return { transactions, discarded };
}

/**
 * Parse tolerante de UM item do extrato. Devolve null só quando não
 * há valor válido — todo o resto vira lançamento com flags de correção.
 */
function parseStatementItem(item: unknown): ParsedExpense | null {
  if (!item || typeof item !== "object") return null;
  const o = item as Record<string, unknown>;
  const amount = asNumber(o.amount);
  if (amount === null || amount <= 0) return null;

  const needsType = o.type !== "receita" && o.type !== "despesa";
  const type: "receita" | "despesa" = needsType ? "despesa" : (o.type as "receita" | "despesa");
  const description = typeof o.description === "string" && o.description.trim()
    ? o.description.trim().slice(0, 200)
    : type === "receita" ? "Receita" : "Gasto";
  const rawCategory = typeof o.category === "string" ? o.category.trim() : "";
  const needsCategory = rawCategory === "Outros" || !isValidCategory(type, rawCategory);
  const category = needsCategory ? (type === "receita" ? "Outros" : "Diversos") : rawCategory;
  const date = validDate(o.date) ?? todayBrasilia();
  const expense: ParsedExpense = {
    type,
    description,
    amount: Math.round(amount * 100) / 100,
    category,
    date,
  };
  if (needsType) expense.needsType = true;
  if (needsCategory) expense.needsCategory = true;
  return expense;
}

/**
 * Prompt para transcrever um áudio de voz (etapa 1 da voz). Só
 * transcrição: a extração do gasto acontece depois, a partir do texto
 * transcrito E MASCARADO.
 */
export function geminiTranscribePrompt(): string {
  return [
    "Transcreva este áudio em português, palavra por palavra.",
    "Responda SOMENTE com a transcrição, sem comentários e sem formatação.",
    "Se não houver fala compreensível, responda apenas: [sem fala]",
  ].join("\n");
}

/**
 * Prompt para extrair a LISTA de transações de um extrato já mascarado.
 * O texto que chega aqui nunca contém CPF, conta, e-mail ou outros
 * identificadores — eles foram mascarados antes. Mesmo assim, o prompt
 * reforça para o modelo não inventar nem repetir identificadores.
 */
export function geminiStatementPrompt(today: string): string {
  return [
    "Você extrai a lista de lançamentos de um extrato bancário em português.",
    "O texto já foi anonimizado: identificadores pessoais aparecem como [CPF], [CONTA], [E-MAIL] etc. — nunca os repita nem tente reconstruí-los.",
    "Responda SOMENTE com um JSON, sem texto ao redor:",
    '{"transactions": [{"type": "receita" | "despesa", "description": "texto curto e genérico", "amount": 123.45, "category": "uma das categorias", "date": "AAAA-MM-DD"}]}',
    expenseCategoriesForPrompt(),
    `Hoje é ${today}. Se a data não estiver informada, use hoje.`,
    "Use a descrição do lançamento como aparece no extrato (ex.: nome do estabelecimento), sem incluir nomes de pessoas, CPFs, contas ou e-mails.",
    "Se não houver nenhum lançamento com valor, devolva {\"transactions\": []}.",
  ].join("\n");
}

export function formatExpense(expense: ParsedExpense): string {
  const sign = expense.type === "receita" ? "+" : "-";
  return `${sign} ${brl.format(expense.amount)}\n${expense.description}\nCategoria: ${expense.category}\nData: ${expense.date}`;
}

export function expenseCategoriesForPrompt(): string {
  return `Despesas: ${DEFAULT_CATEGORIES.join(", ")}. Receitas: ${INCOME_CATEGORIES.join(", ")}.`;
}

/**
 * Prompt enviado ao Gemini para extrair o gasto. Fonte única do prompt:
 * o bot de polling (telegram-bot/src/index.ts) e o webhook serverless
 * (src/lib/server/telegramBot.ts) usam esta mesma função.
 */
export function geminiPrompt(today: string): string {
  return [
    "Você extrai gastos e receitas de uma mensagem, foto de nota/cupom ou áudio, em português.",
    "Responda SOMENTE com um JSON, sem texto ao redor:",
    '{"type": "receita" | "despesa", "description": "texto curto", "amount": 123.45, "category": "uma das categorias", "date": "AAAA-MM-DD"}',
    expenseCategoriesForPrompt(),
    `Hoje é ${today}. Se a data não estiver informada, use hoje.`,
    "Se não houver valor, devolva amount 0.",
    "Nunca repita nem invente nomes de pessoas, CPFs, contas, e-mails, telefones ou outros identificadores pessoais na resposta: a descrição deve ser genérica (ex.: 'Mercado', 'Uber', 'Salário').",
  ].join("\n");
}
