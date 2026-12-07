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
 * Categoria fora das listas do app vira "Outros"; data ausente/inválida
 * vira hoje. Devolve erro legível quando não dá para extrair o valor.
 */
export function parseExpenseJson(input: unknown): { expense: ParsedExpense } | { error: string } {
  let obj: unknown = input;
  if (typeof input === "string") {
    const match = input.match(/\{[\s\S]*\}/);
    if (!match) return { error: "Não encontrei um gasto nessa mensagem." };
    try {
      obj = JSON.parse(match[0]);
    } catch {
      return { error: "Não consegui ler a resposta da IA." };
    }
  }
  if (!obj || typeof obj !== "object") return { error: "Resposta da IA inválida." };
  const o = obj as Record<string, unknown>;

  const type = o.type === "receita" ? "receita" : o.type === "despesa" ? "despesa" : null;
  if (!type) return { error: "Não consegui identificar se é receita ou despesa." };

  const amount = asNumber(o.amount);
  if (amount === null || amount <= 0) {
    return { error: "Não consegui extrair o valor. Envie novamente informando o valor, por exemplo: “gastei 45 no mercado”." };
  }

  const description = typeof o.description === "string" && o.description.trim()
    ? o.description.trim().slice(0, 200)
    : type === "receita" ? "Receita" : "Gasto";
  const rawCategory = typeof o.category === "string" ? o.category.trim() : "";
  const category = isValidCategory(type, rawCategory) ? rawCategory : "Outros";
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
  ].join("\n");
}
