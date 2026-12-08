// Extrato/documento: extração 100% LOCAL e dedupe (v1.6).
// Nada aqui chama IA, rede ou banco. O texto extraído é mascarado
// (anonymize.ts) antes de ir ao Gemini, que só extrai a LISTA de
// transações. Os bytes do documento vivem só em memória e são
// descartados — nada é gravado em disco, Storage ou banco (só as
// transações confirmadas, depois, viram linhas em `transactions`).
import type { ParsedExpense } from "./parse.js";

export type DocumentKind = "pdf" | "csv" | "ofx" | "txt";

export const MAX_DOCUMENT_BYTES = 5 * 1024 * 1024; // 5 MB — protege a memória do serverless.

/** Descobre o tipo pelo mime do Telegram ou pela extensão do nome. */
export function detectDocumentKind(fileName = "", mimeType = ""): DocumentKind | null {
  const name = fileName.toLowerCase();
  const mime = mimeType.toLowerCase();
  if (name.endsWith(".pdf") || mime.includes("pdf")) return "pdf";
  if (name.endsWith(".csv") || mime.includes("csv")) return "csv";
  if (name.endsWith(".ofx") || mime.includes("ofx") || mime.includes("x-ofx")) return "ofx";
  if (name.endsWith(".txt") || mime.includes("text/plain")) return "txt";
  return null;
}

/** Decodifica texto tentando UTF-8 e caindo para latin1 (comum em CSV de banco). */
export function decodeText(buffer: Buffer): string {
  const utf8 = buffer.toString("utf8");
  // Se há o caractere de substituição, o arquivo provavelmente é latin1.
  if (utf8.includes("�")) return buffer.toString("latin1");
  return utf8;
}

// --- Normalização de datas e valores ---------------------------------------
const BR_DATE = /^(\d{2})\/(\d{2})\/(\d{4})$/;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const COMPACT_DATE = /^(\d{4})(\d{2})(\d{2})/;

/** "05/12/2026", "2026-12-05" ou "20261205" -> "2026-12-05". null se inválida. */
export function normalizeDate(raw: string): string | null {
  const s = raw.trim();
  let m = BR_DATE.exec(s);
  if (m) {
    const [, d, mo, y] = m;
    return validYmd(y, mo, d) ? `${y}-${mo}-${d}` : null;
  }
  m = ISO_DATE.exec(s);
  if (m) return validYmd(m[1], m[2], m[3]) ? s : null;
  m = COMPACT_DATE.exec(s);
  if (m) return validYmd(m[1], m[2], m[3]) ? `${m[1]}-${m[2]}-${m[3]}` : null;
  return null;
}

function validYmd(y: string, m: string, d: string): boolean {
  const date = new Date(`${y}-${m}-${d}T00:00:00Z`);
  return (
    !Number.isNaN(date.getTime()) &&
    date.getUTCFullYear() === Number(y) &&
    date.getUTCMonth() + 1 === Number(m) &&
    date.getUTCDate() === Number(d)
  );
}

/**
 * Lê um valor com sinal, tolerando formato BR ("-1.234,56", "R$ 45,90",
 * "+200.00", "-45.90"). Devolve null quando não é um número.
 */
export function parseStatementAmount(raw: string): number | null {
  if (typeof raw !== "string") return null;
  let s = raw.trim();
  if (!s || /[^0-9.,+\-−\sR$]/.test(s)) return null;
  const negative = s.startsWith("-") || s.startsWith("−");
  s = s
    .replace(/^[+-]\s*/, "")
    .replace(/^\s*R\$\s*/i, "")
    .replace(/\s+/g, "");
  const hasDot = s.includes(".");
  const hasComma = s.includes(",");
  if (hasDot && hasComma) {
    s = s.replace(/\./g, "").replace(",", ".");
  } else if (hasComma) {
    s = s.replace(",", ".");
  } else if (hasDot) {
    const parts = s.split(".");
    if (parts.length > 2) s = parts.join("");
    else if (parts[1].length === 3) s = parts.join("");
  }
  const n = Number(s);
  if (!Number.isFinite(n) || n === 0) return null;
  return Math.round(n * 100) / 100 * (negative ? -1 : 1);
}

// --- Parse local de CSV / OFX -----------------------------------------------
/** Quebra uma linha CSV respeitando aspas. */
function splitCsvLine(line: string, delimiter: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

/**
 * Converte CSV em linhas normalizadas "AAAA-MM-DD | descrição | valor"
 * (valor com sinal). Ignora cabeçalho e linhas sem data e valor. A
 * descrição é a concatenação dos campos de texto da linha.
 */
export function csvToLines(text: string): string[] {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return [];
  const delimiter = (lines[0].match(/;/g) ?? []).length >= (lines[0].match(/,/g) ?? []).length ? ";" : ",";
  const out: string[] = [];
  for (const line of lines) {
    const fields = splitCsvLine(line, delimiter);
    let date: string | null = null;
    let amount: number | null = null;
    const descParts: string[] = [];
    for (const f of fields) {
      const d = normalizeDate(f);
      if (d && !date) {
        date = d;
        continue;
      }
      const a = parseStatementAmount(f);
      if (a !== null && amount === null && /[0-9]/.test(f)) {
        amount = a;
        continue;
      }
      if (f) descParts.push(f);
    }
    if (date && amount !== null) {
      out.push(`${date} | ${descParts.join(" ").trim() || "Lançamento"} | ${amount.toFixed(2)}`);
    }
  }
  return out;
}

/**
 * Converte OFX em linhas normalizadas. O OFX já é estruturado
 * (<STMTTRN> com DTPOSTED, TRNAMT, NAME/MEMO), então o parse é
 * determinístico por regex — sem IA.
 */
export function ofxToLines(text: string): string[] {
  const out: string[] = [];
  const blocks = text.match(/<STMTTRN>[\s\S]*?(?=<STMTTRN>|<\/BANKTRANLIST>)/gi) ?? [];
  for (const block of blocks) {
    const dateRaw = /<DTPOSTED>\s*([0-9]{8})/i.exec(block)?.[1] ?? "";
    const amountRaw = /<TRNAMT>\s*([+-]?[0-9.,]+)/i.exec(block)?.[1] ?? "";
    const name = /<NAME>\s*([^<\r\n]*)/i.exec(block)?.[1]?.trim() ?? "";
    const memo = /<MEMO>\s*([^<\r\n]*)/i.exec(block)?.[1]?.trim() ?? "";
    const date = normalizeDate(dateRaw);
    const amount = parseStatementAmount(amountRaw);
    if (!date || amount === null) continue;
    const desc = [name, memo].filter(Boolean).join(" ").trim() || "Lançamento";
    out.push(`${date} | ${desc} | ${amount.toFixed(2)}`);
  }
  return out;
}

/** Extrai texto de PDF (pdf-parse, local). Devolve o texto cru. */
export async function extractPdfText(buffer: Buffer): Promise<string> {
  const { PDFParse } = await import("pdf-parse");
  const parser = new PDFParse({ data: buffer });
  try {
    const result = await parser.getText();
    return result.text ?? "";
  } finally {
    await parser.destroy().catch(() => undefined);
  }
}

/**
 * Extrai o texto/linhas de um documento para mascarar e enviar ao
 * Gemini. PDF: texto cru. CSV/OFX: linhas normalizadas. TXT: texto cru.
 */
export async function extractDocumentLines(kind: DocumentKind, buffer: Buffer): Promise<string[]> {
  if (kind === "pdf") {
    const text = await extractPdfText(buffer);
    return text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  }
  const text = decodeText(buffer);
  if (kind === "csv") return csvToLines(text);
  if (kind === "ofx") return ofxToLines(text);
  return text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}

// --- Detector de extrato colado como texto (v1.6.1) -------------------------
// O usuário cola o CSV do extrato direto como mensagem ("04/12/2026,
// -300.00,uuid,Transferência enviada pelo Pix - ..."). O fluxo de
// gasto único não serve para várias transações — o texto precisa ser
// desviado para o fluxo de importação de extrato. Detector puro e
// testável (tests/statement.test.ts).

/** Limite (estimado por caracteres) do extrato colado como texto. O
 * Telegram limita a mensagem a 4096 caracteres; a folga cobre texto
 * mascarado e eventuais aumentos do limite. Acima disso, o bot pede
 * para enviar como arquivo em vez de falhar. */
export const MAX_PASTED_STATEMENT_CHARS = 12_000;

/** Data BR (DD/MM ou DD/MM/AAAA) ou ISO (AAAA-MM-DD) dentro de uma linha. */
const STATEMENT_DATE_RE = /\b(?:\d{2}\/\d{2}(?:\/\d{4})?|\d{4}-\d{2}-\d{2})\b/;

/**
 * Valor monetário com 2 casas decimais, com sinal opcional e formato BR
 * ou internacional: "-300.00", "-233,73", "60.00", "1.234,56". Datas
 * ("04/12/2026") e UUIDs/contas ("6b12f954-7909-...", "1292000000572972315-2")
 * não casam: não têm separador decimal com 2 dígitos no fim.
 */
const STATEMENT_AMOUNT_RE = /[+-]?\d{1,3}(?:[.,]\d{3})*[.,]\d{2}\b/;

function isStatementLine(line: string): boolean {
  return STATEMENT_DATE_RE.test(line) && STATEMENT_AMOUNT_RE.test(line);
}

/**
 * O texto parece um extrato colado? Verdadeiro quando 3 ou mais linhas
 * combinam data + valor monetário (ex.: CSV "04/12/2026,-300.00,...").
 * Falso para gastos normais ("gastei 45 no mercado", "almoço 30") e
 * textos curtos — inclusive uma lista curta (1-2 linhas) com data e
 * valor, que continua indo para o fluxo de gasto único.
 */
export function looksLikeStatement(text: string): boolean {
  if (!text) return false;
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 3) return false;
  let hits = 0;
  for (const line of lines) {
    if (isStatementLine(line)) hits++;
    if (hits >= 3) return true;
  }
  return false;
}

/**
 * Roteamento de uma mensagem de texto: "statement" (extrato colado,
 * vai para a importação) ou "expense" (gasto único). O roteamento vive
 * aqui para ser testável; os dois bots (webhook e polling) usam a
 * mesma decisão.
 */
export function classifyTextMessage(text: string): "statement" | "expense" {
  return looksLikeStatement(text) ? "statement" : "expense";
}

// --- Dedupe (puro) ------------------------------------------------------------
export interface ExistingTransaction {
  date: string;
  amount: number;
  description: string;
}

function normalizeDescription(desc: string): string {
  return desc.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Separa os candidatos em novos e duplicados. Duplicado = mesma data,
 * mesmo valor e mesma descrição (normalizada) já existente na casa.
 */
export function dedupeCandidates(
  candidates: ParsedExpense[],
  existing: ExistingTransaction[]
): { unique: ParsedExpense[]; duplicates: ParsedExpense[] } {
  const seen = new Set(
    existing.map((e) => `${e.date}|${Number(e.amount).toFixed(2)}|${normalizeDescription(e.description)}`)
  );
  const unique: ParsedExpense[] = [];
  const duplicates: ParsedExpense[] = [];
  for (const c of candidates) {
    const key = `${c.date}|${Number(c.amount).toFixed(2)}|${normalizeDescription(c.description)}`;
    if (seen.has(key)) duplicates.push(c);
    else {
      seen.add(key);
      unique.push(c);
    }
  }
  return { unique, duplicates };
}

// --- Resumo para confirmação ---------------------------------------------------
const brl = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });

/** Resumo da importação: totais + lista (máx. 15 itens, com "e mais N"). */
export function formatImportSummary(transactions: ParsedExpense[]): string {
  const inTotal = transactions.filter((t) => t.type === "receita").reduce((s, t) => s + t.amount, 0);
  const outTotal = transactions.filter((t) => t.type === "despesa").reduce((s, t) => s + t.amount, 0);
  const shown = transactions.slice(0, 15);
  const lines = shown.map(
    (t) => `${t.date} ${t.type === "receita" ? "+" : "-"} ${brl.format(t.amount)} — ${t.description} (${t.category})`
  );
  if (transactions.length > shown.length) {
    lines.push(`… e mais ${transactions.length - shown.length} lançamento(s).`);
  }
  return (
    `Encontrei ${transactions.length} lançamento(s) no extrato:\n` +
    `Entradas: ${brl.format(inTotal)} · Saídas: ${brl.format(outTotal)}\n\n` +
    lines.join("\n")
  );
}

/**
 * Resumo da importação com o que falta (v1.6.3): além do resumo normal,
 * mostra quantos lançamentos não puderam ser lidos (`discarded`, que
 * não serão importados) e a seção "Falta informação" com os itens que
 * precisam de tipo e/ou categoria — numerados como no teclado de
 * correção (número = posição na lista, começando em 1). Itens sem tipo
 * aparecem com "?" em vez de "+" ou "-".
 */
export function formatImportSummaryDetailed(
  transactions: ParsedExpense[],
  discarded: number
): string {
  const inTotal = transactions
    .filter((t) => t.type === "receita" && !t.needsType)
    .reduce((s, t) => s + t.amount, 0);
  const outTotal = transactions
    .filter((t) => t.type === "despesa" && !t.needsType)
    .reduce((s, t) => s + t.amount, 0);
  const shown = transactions.slice(0, 15);
  const lines = shown.map((t) => {
    const sign = t.needsType ? "?" : t.type === "receita" ? "+" : "-";
    return `${t.date} ${sign} ${brl.format(t.amount)} — ${t.description} (${t.category})`;
  });
  if (transactions.length > shown.length) {
    lines.push(`… e mais ${transactions.length - shown.length} lançamento(s).`);
  }
  let text =
    `Encontrei ${transactions.length} lançamento(s) no extrato:\n` +
    `Entradas: ${brl.format(inTotal)} · Saídas: ${brl.format(outTotal)}\n\n` +
    lines.join("\n");
  if (discarded > 0) {
    text +=
      `\n\n⚠️ ${discarded} lançamento(s) não puderam ser lidos e não serão importados — ` +
      `lance-os um a um depois, se quiser.`;
  }
  const missing = transactions
    .map((t, i) => ({ t, i }))
    .filter(({ t }) => t.needsType || t.needsCategory || t.category === "Outros" || t.category === "Diversos");
  if (missing.length > 0) {
    text += `\n\n⚠️ Falta informação:`;
    for (const { t, i } of missing) {
      const what = [
        ...(t.needsType ? ["o tipo"] : []),
        ...(t.needsCategory || t.category === "Outros" || t.category === "Diversos" ? ["a categoria"] : []),
      ].join(" e ");
      text += `\n${i + 1}. ${t.date} — ${brl.format(t.amount)} ${t.description} (falta ${what})`;
    }
    text += `\nToque em cada item abaixo para completar.`;
  }
  return text;
}
