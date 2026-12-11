// Conversa do bot (v1.7): saudações, agradecimentos, perguntas de
// consulta sobre o mês e fallback — tudo DETERMINÍSTICO, sem chamada
// de IA (não gasta cota) e sem enviar nada do usuário para fora.
// Funções puras e testáveis (tests/conversation.test.ts) — não
// dependem de Telegram, Gemini ou rede.
//
// Ordem no dispatch (webhook e bot legado): saudação/agradecimento
// -> pergunta de consulta -> extrato -> gasto único. Durante o
// onboarding o texto continua respondendo à pergunta atual (a
// checagem de onboarding vem antes, no dispatch).
import { DEFAULT_CATEGORIES, isEssentialCategory } from "./categories.js";
import { accountExportCaption } from "./accountExport.js";
import { findGoalByName, goalProgressLine, type GoalProgressResult } from "./goalProgress.js";
import { parseInstallmentMention } from "./installments.js";
import { formatMonthlyReport, monthNameShort, type MonthlyReport } from "./monthlyReport.js";
import { formatBRL, parseAmount, todayBrasilia } from "./parse.js";
import { computeProjection, type ProjectionResult } from "./projection.js";
import { essentialsPaceLine } from "./radar.js";
import { computeSafeToSpend } from "./safeToSpend.js";
import type { SimulationResult } from "./simulation.js";

/** Minúsculas, sem acento, sem pontuação, espaços colapsados. */
export function normalizeText(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// --- Saudação / agradecimento -----------------------------------------------

export type SmallTalk = "greeting" | "thanks";

const GREETING_STARTERS = [
  "oi",
  "ola",
  "bom dia",
  "boa tarde",
  "boa noite",
  "e ai",
  "eae",
  "opa",
  "hey",
  "hello",
  "tudo bem",
  "tudo bom",
  "como vai",
  "como voce esta",
  "como vc esta",
];

const THANKS_WORDS = ["obrigado", "obrigada", "valeu", "brigado", "brigada", "agradecido", "agradecida"];

// Palavras que indicam que a mensagem NÃO é só papo: lançamento,
// consulta ou pergunta sobre valores — o papo não pode roubar essas.
const NOT_SMALL_TALK_RE = /(gastei|paguei|recebi|comprei|gasto|receita|despesa|extrato|importar|saldo|quanto|sobrou|tenho|ganhei)/;

/**
 * Detecta "oi", "bom dia", "tudo bem?", "obrigado" e variações curtas.
 * Só vale para mensagem curta, sem dígitos e sem verbo de lançamento
 * ou pergunta sobre valores — "oi, gastei 45" é gasto, não saudação.
 */
export function detectSmallTalk(text: string): SmallTalk | null {
  const n = normalizeText(text);
  if (!n || n.length > 80) return null;
  const words = n.split(" ");
  if (words.length > 6) return null;
  if (/\d/.test(n) || NOT_SMALL_TALK_RE.test(n)) return null;
  if (THANKS_WORDS.some((w) => words.includes(w))) return "thanks";
  if (GREETING_STARTERS.some((s) => n === s || n.startsWith(`${s} `))) return "greeting";
  return null;
}

/** Hora atual em Brasília (0-23), para a saudação do período do dia. */
export function currentHourBrasilia(date = new Date()): number {
  return Number(
    new Intl.DateTimeFormat("pt-BR", {
      timeZone: "America/Sao_Paulo",
      hour: "numeric",
      hour12: false,
    }).format(date)
  );
}

export function greetingText(hour?: number): string {
  const h = hour ?? currentHourBrasilia();
  const period = h >= 5 && h < 12 ? "Bom dia!" : h >= 12 && h < 18 ? "Boa tarde!" : "Boa noite!";
  return `${period} Posso registrar um gasto, importar um extrato ou te dizer quanto você gastou no mês. O que você precisa?`;
}

export function thanksText(): string {
  return "Por nada! Se precisar de mais alguma coisa, é só falar.";
}

export function smallTalkText(kind: SmallTalk, hour?: number): string {
  return kind === "thanks" ? thanksText() : greetingText(hour);
}

// --- Perguntas de consulta sobre o mês --------------------------------------

export type MonthQuery =
  | { kind: "month_spent" }
  | { kind: "month_income" }
  | { kind: "month_balance" }
  | { kind: "safe_to_spend" }
  | { kind: "projection" }
  | { kind: "simulate_purchase"; amount: number | null; installments: number; description: string | null }
  | { kind: "goal_progress"; goalName: string | null }
  | { kind: "monthly_report"; month: string | null }
  | { kind: "export_csv"; month: string | null }
  | { kind: "export_account" }
  | { kind: "pluggy_balances" }
  | { kind: "category_spent"; category: string };

/** Nome da meta citada depois do gatilho ("para a meta viagem teste"
 * -> "viagem teste"). Tira artigos e preposições do começo ("para",
 * "juntar para", "comprar um") e um valor no fim ("viagem de 10000"
 * -> "viagem"); devolve null quando não sobrou nada. */
function extractGoalName(rest: string): string | null {
  let s = rest.trim();
  for (;;) {
    const m = /^(juntar|para|pra|comprar|um|uma|o|a|os|as|de|do|da)\s+/.exec(s);
    if (!m) break;
    s = s.slice(m[0].length);
  }
  // Valor no fim é o preço/alvo, não parte do nome.
  s = s.replace(/\s+de\s+\d[\d.,]*\s*$/, "").replace(/\s+\d[\d.,]*\s*$/, "").trim();
  if (!s || s.length > 60) return null;
  return s;
}

/**
 * v1.22.0: detecção do progresso das metas — ANTES do guarda de
 * dígitos do detectQuery, porque "quanto preciso guardar por mês
 * para a viagem de 10000?" traz número. Casa com "quanto falta para
 * (a) (minha) meta (X)?", "quando chego na minha meta?", "quando vou
 * conseguir (juntar para) X?" e "quanto preciso guardar por mês
 * (para X)?". O nome citado (ou null) vai em `goalName`.
 */
export function detectGoalProgress(text: string): MonthQuery | null {
  const n = normalizeText(text);
  if (!n || n.length > 120) return null;
  let m = /quanto falta (?:para|pra|na|em) (?:a )?(?:minha )?meta\b\s*(.*)/.exec(n);
  if (m) return { kind: "goal_progress", goalName: extractGoalName(m[1]) };
  m = /quando (?:chego|vou chegar|chegarei) (?:na|em|a) (?:minha )?meta\b\s*(.*)/.exec(n);
  if (m) return { kind: "goal_progress", goalName: extractGoalName(m[1]) };
  m = /quando vou conseguir\b\s*(.*)/.exec(n);
  if (m) return { kind: "goal_progress", goalName: extractGoalName(m[1]) };
  m = /quanto preciso guardar por mes\b\s*(.*)/.exec(n);
  if (m) return { kind: "goal_progress", goalName: extractGoalName(m[1]) };
  return null;
}

/**
 * v1.23.0: detecção do relatório mensal em recibo — ANTES do guarda
 * de dígitos do detectQuery, como os demais detectores. Casa com
 * "relatório de dezembro", "relatório do mês", "meu relatório mensal",
 * "resumo do mês em recibo" e "quanto foi o mês?". Com mês nomeado
 * (janeiro..dezembro) devolve aquele mês do ano atual; sem mês, null
 * (o bot usa o mês atual). "deste mês"/"do mês" também é o mês atual.
 *
 * v1.25.0: os nomes são normalizados (sem acento), porque o texto já
 * chega normalizado — "relatório de março" vira "relatorio de marco"
 * e o "março" com acento nunca casaria (bug latente da v1.23.0).
 */
const REPORT_MONTH_NAMES = [
  "janeiro",
  "fevereiro",
  "março",
  "abril",
  "maio",
  "junho",
  "julho",
  "agosto",
  "setembro",
  "outubro",
  "novembro",
  "dezembro",
];

const MONTH_NAMES_NORM = REPORT_MONTH_NAMES.map((m) => normalizeText(m));

export function detectMonthlyReport(text: string): MonthQuery | null {
  const n = normalizeText(text);
  if (!n || n.length > 120) return null;
  if (!(/\brelatorio\b/.test(n) || /\brecibo\b/.test(n) || /quanto foi o mes\b/.test(n))) return null;
  const year = todayBrasilia().slice(0, 4);
  for (let i = 0; i < MONTH_NAMES_NORM.length; i++) {
    if (new RegExp(`\\b${MONTH_NAMES_NORM[i]}\\b`).test(n)) {
      return { kind: "monthly_report", month: `${year}-${String(i + 1).padStart(2, "0")}` };
    }
  }
  return { kind: "monthly_report", month: null };
}

/**
 * v1.24.0: detecção da exportação CSV — ANTES do guarda de dígitos
 * do detectQuery, como os demais detectores. Casa com "exportar
 * dezembro", "exportar csv", "exportar o mês", "baixar csv" e "me
 * manda o csv de dezembro". Com mês nomeado (janeiro..dezembro)
 * devolve aquele mês do ano atual; sem mês, null (o bot usa o mês
 * atual). Os nomes são normalizados (sem acento), porque o texto já
 * chega normalizado — "março" vira "marco" e o "março" com acento
 * nunca casaria.
 */
const EXPORT_MONTH_NAMES = MONTH_NAMES_NORM;

export function detectExportCsv(text: string): MonthQuery | null {
  const n = normalizeText(text);
  if (!n || n.length > 120) return null;
  if (
    !(
      /\bexportar\b/.test(n) ||
      /\bbaixar csv\b/.test(n) ||
      /\bme manda o csv\b/.test(n) ||
      /\bmanda o csv\b/.test(n) ||
      /\benvia o csv\b/.test(n) ||
      /\benviar csv\b/.test(n)
    )
  ) {
    return null;
  }
  const year = todayBrasilia().slice(0, 4);
  for (let i = 0; i < EXPORT_MONTH_NAMES.length; i++) {
    if (new RegExp(`\\b${EXPORT_MONTH_NAMES[i]}\\b`).test(n)) {
      return { kind: "export_csv", month: `${year}-${String(i + 1).padStart(2, "0")}` };
    }
  }
  return { kind: "export_csv", month: null };
}

/** Legenda do arquivo CSV enviado no chat (app e bot usam o mesmo texto). */
export function exportCsvCaption(month: string, count: number): string {
  const name = monthNameShort(month);
  if (count <= 0) return `Aqui está o CSV de ${name} — o mês não tem lançamentos.`;
  return `Aqui está o CSV de ${name} — ${count} ${count === 1 ? "lançamento" : "lançamentos"}.`;
}

/**
 * v1.25.0: detecção da exportação completa dos dados da conta — ANTES
 * do detectExportCsv no detectQuery, porque "exportar meus dados"
 * contém "exportar" e cairia no CSV. Casa com "exportar meus dados",
 * "exportar todos os meus dados", "baixar meus dados" e "me manda
 * meus dados". Não é mensal: o arquivo é sempre o JSON completo.
 */
export function detectExportAccount(text: string): MonthQuery | null {
  const n = normalizeText(text);
  if (!n || n.length > 120) return null;
  if (
    /\bexportar (todos os )?meus dados\b/.test(n) ||
    /\bexportar todos os dados\b/.test(n) ||
    /\bbaixar meus dados\b/.test(n) ||
    /\bme manda meus dados\b/.test(n) ||
    /\bmanda meus dados\b/.test(n)
  ) {
    return { kind: "export_account" };
  }
  return null;
}

/**
 * v1.17.0: detecção da projeção de saldo — ANTES do guarda de dígitos
 * do detectQuery, porque "quanto vou ter em 3 meses?" tem número.
 * Casa com "projeção de saldo", "projetar meu saldo", "quanto vou
 * ter em 3/6/12 meses?", "quanto terei em X meses?" e "quanto vou ter?".
 */
export function detectProjection(text: string): MonthQuery | null {
  const n = normalizeText(text);
  if (!n || n.length > 120) return null;
  if (/projecao|projetar/.test(n)) return { kind: "projection" };
  if (/quanto (vou ter|terei|ter) em \d+ meses/.test(n)) return { kind: "projection" };
  if (/quanto (vou ter|terei)/.test(n)) return { kind: "projection" };
  return null;
}

export interface SimulationRequest {
  /** Preço extraído, ou null quando a pergunta não trouxe valor. */
  amount: number | null;
  installments: number;
  /** Descrição da compra ("celular"), só para exibir de volta. */
  description: string | null;
}

/**
 * Maior número do texto cru que não é a contagem de parcelas: "12x",
 * "12 vezes", "12 parcelas" e "12 meses" são ignorados — o preço é o
 * maior dos demais ("posso comprar 2 celulares de 1000?" -> 1000).
 * Entende formato brasileiro ("2.500,00", "2.500", "2500,50").
 */
export function extractSimulationAmount(raw: string): number | null {
  const re = /(\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d+(?:,\d{1,2})?|\d+\.\d{1,2})/g;
  let best: number | null = null;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    const after = raw.slice(re.lastIndex).trimStart().toLowerCase();
    if (/^(x\b|vezes\b|parcelas?\b|meses\b)/.test(after)) continue;
    const v = parseAmount(m[1]);
    if (v !== null && (best === null || v > best)) best = v;
  }
  return best;
}

/**
 * A descrição é o que vem entre o gatilho e o preço: "posso comprar
 * um celular de 2000" -> "celular"; "cabe uma geladeira de 1500 em
 * 10x" -> "geladeira". Quantidade inicial ("2 celulares") é pulada.
 * Devolve null quando não há descrição (ex.: "simular compra de
 * R$ 2500 em 6x").
 */
export function extractSimulationDescription(n: string): string | null {
  const s = n.replace(/^(posso comprar|simular compra|simula compra|cabe comprar|cabe)\s+/, "");
  const words = s.split(" ");
  const out: string[] = [];
  for (const w of words) {
    if (w === "de" || w === "por" || w === "em" || w === "r" || /^\d/.test(w)) {
      if (out.length === 0 && /^\d+$/.test(w)) continue; // quantidade ("2 celulares")
      break;
    }
    out.push(w);
  }
  const desc = out
    .join(" ")
    .replace(/^(um|uma|o|a|os|as|esse|essa|este|esta)\s+/, "")
    .trim();
  if (!desc || desc.length > 40) return null;
  return desc;
}

/**
 * v1.18.0: detecção da simulação "posso comprar isso?" — ANTES do
 * guarda de dígitos do detectQuery, como a projeção, porque a pergunta
 * traz o valor. Casa com "posso comprar um celular de 2000?",
 * "cabe uma geladeira de 1500 em 10x?", "cabe comprar um carro de
 * 50000?", "simular compra de R$ 2500 em 6x". Sem valor, devolve
 * amount null e o bot pergunta "Quanto custa?".
 */
export function detectSimulation(text: string): SimulationRequest | null {
  const n = normalizeText(text);
  if (!n || n.length > 120) return null;
  if (!/(?:\bposso comprar\b|\bcabe\b|\bsimular compra\b|\bsimula compra\b)/.test(n)) return null;
  const installments = parseInstallmentMention(text) ?? 1;
  return {
    amount: extractSimulationAmount(text),
    installments,
    description: extractSimulationDescription(n),
  };
}

/** Apelidos que o usuário usa ao perguntar por categoria — ex.:
 * "quanto gastei no mercado esse mês?" casa com Alimentação, mesmo
 * que "mercado" não seja o nome da categoria. */
const CATEGORY_ALIASES: Record<string, string[]> = {
  "Alimentação": ["mercado", "supermercado", "feira", "padaria", "restaurante", "delivery"],
  "Moradia": ["aluguel", "condominio", "iptu", "luz", "energia", "agua", "gas", "internet"],
  "Transporte": ["combustivel", "gasolina", "ipva", "seguro", "carro", "onibus", "metro", "uber", "estacionamento"],
  "Saúde": ["consulta", "exame", "medicamento", "remedio", "terapia", "dentista", "plano de saude"],
  "Educação": ["faculdade", "curso", "idioma", "livro", "mensalidade"],
  "Cuidados pessoais e vestuário": ["roupa", "calcado", "higiene", "cosmetico", "salao", "barbearia", "academia"],
  "Lazer e entretenimento": ["lazer", "cinema", "show", "viagem", "passeio", "hobby", "streaming", "jogo"],
  "Tecnologia e assinaturas": ["tecnologia", "celular", "software", "assinatura"],
  "Impostos e taxas": ["imposto", "taxa", "anuidade"],
  "Dívidas e financiamentos": ["cartao", "fatura", "emprestimo", "financiamento", "consorcio"],
  "Diversos": ["presente", "doacao", "pet"],
};

const CATEGORIES_NORM = DEFAULT_CATEGORIES.map((name) => ({
  name,
  norms: [normalizeText(name), ...(CATEGORY_ALIASES[name] ?? [])],
}));

/**
 * Detecta perguntas sobre o mês atual. Só vale para mensagem curta e
 * SEM dígitos — com valor ("gastei 45 no mercado") é lançamento, não
 * pergunta. Exemplos que casam: "quanto gastei esse mês?",
 * "quando já gastei esse mês?", "quanto ganhei esse mês?",
 * "qual meu saldo?", "quanto gastei com mercado esse mês?".
 * Devolve null para qualquer outra coisa (o fluxo segue normal).
 */
export function detectQuery(text: string): MonthQuery | null {
  // v1.17.0: projeção primeiro — tem dígito ("em 3 meses?") e o
  // guarda abaixo rejeitaria qualquer mensagem com número.
  const projection = detectProjection(text);
  if (projection) return projection;

  // v1.18.0: simulação também primeiro — tem dígito (o preço) e o
  // guarda abaixo rejeitaria qualquer mensagem com número.
  const simulation = detectSimulation(text);
  if (simulation) {
    return {
      kind: "simulate_purchase",
      amount: simulation.amount,
      installments: simulation.installments,
      description: simulation.description,
    };
  }

  // v1.22.0: progresso das metas também primeiro — pode trazer
  // dígito ("quanto preciso guardar por mês para a viagem de 10000?").
  const goalProgress = detectGoalProgress(text);
  if (goalProgress) return goalProgress;

  // v1.23.0: relatório mensal também primeiro — "relatório de
  // dezembro" não tem dígito, mas o detector é específico e não pode
  // ser roubado por uma pergunta de gasto do mês.
  const monthlyReport = detectMonthlyReport(text);
  if (monthlyReport) return monthlyReport;

  // v1.24.0: exportação CSV também primeiro — "exportar dezembro"
  // não tem dígito, mas o detector é específico e não pode ser
  // roubado por uma pergunta de gasto do mês.
  //
  // v1.25.0: exportação completa dos dados ANTES do CSV — "exportar
  // meus dados" contém "exportar" e cairia no detector do CSV.
  const exportAccount = detectExportAccount(text);
  if (exportAccount) return exportAccount;

  const exportCsv = detectExportCsv(text);
  if (exportCsv) return exportCsv;

  // v1.33.2: saldos do banco — antes do guarda de dígitos/verbos e
  // do month_balance, para "qual o saldo do meu banco?" não cair no
  // saldo do app. "qual meu saldo?" não casa (sem banco/conta/cartão).
  if (detectPluggyBalances(text)) return { kind: "pluggy_balances" };

  const n = normalizeText(text);
  if (!n || n.length > 120 || /\d/.test(n)) return null;

  // v1.15.0: "quanto posso gastar" — antes das outras, porque "gastar"
  // não casa com os verbos de gasto ("gastei/gasto") das demais.
  if (/posso gastar|quanto posso gastar/.test(n)) return { kind: "safe_to_spend" };

  const mentionsSpent = /(gastei|gasto|gastos|torrei)/.test(n);
  const mentionsMonth = /mes/.test(n);
  const mentionsAmount = /(quanto|total)/.test(n);

  // Categoria primeiro (mais específica): precisa de um verbo de
  // gasto + a categoria + "quanto", "total" ou "mês".
  if (mentionsSpent && (mentionsAmount || mentionsMonth)) {
    for (const { name, norms } of CATEGORIES_NORM) {
      if (norms.some((norm) => new RegExp(`\\b${norm}\\b`).test(n))) return { kind: "category_spent", category: name };
    }
  }
  if (mentionsSpent && (mentionsMonth || mentionsAmount)) return { kind: "month_spent" };
  if (/meus gastos|minhas despesas/.test(n)) return { kind: "month_spent" };
  if (/total.*(gasto|despesa)/.test(n)) return { kind: "month_spent" };
  if (/(ganhei|recebi|entrou|receita)/.test(n) && mentionsMonth) return { kind: "month_income" };
  if (/minhas receitas/.test(n)) return { kind: "month_income" };
  if (/saldo/.test(n)) return { kind: "month_balance" };
  if (/(quanto tenho|quanto sobrou|sobrou)/.test(n)) return { kind: "month_balance" };
  return null;
}

export interface MonthTotals {
  totalReceitas: number;
  totalDespesas: number;
  byCategory: { category: string; total: number }[];
  /** Orçamentos do mês (getMonthData já devolve; opcional para testes antigos). */
  budgets?: { category: string; monthly_limit: number; spent: number }[];
  /** v1.15.0: renda mensal do usuário e contas fixas não pagas no mês. */
  monthlyIncome?: number | null;
  unpaidFixed?: number;
  /** v1.17.0: projeção de saldo (getProjection). */
  projection?: ProjectionResult;
  /** v1.18.0: resultado da simulação (simulatePurchase). */
  simulation?: SimulationResult;
  /** v1.22.0: progresso das metas (getGoalProgress). */
  goalProgress?: GoalProgressResult;
  /** v1.23.0: relatório mensal em recibo (getMonthlyReport). */
  monthlyReport?: MonthlyReport;
  /** v1.24.0: exportação CSV (getExportCsv) — mês e contagem. */
  exportCsv?: { month: string; count: number };
  /** v1.25.0: exportação completa da conta (exportAccountData). */
  exportAccount?: { sections: string[] };
  /** v1.33.2: saldos do banco (getPluggyBalances). */
  pluggyBalances?: {
    accounts: PluggyBalanceAccount[];
    consentExpiresAt: string | null;
    institutionName: string | null;
  };
}

/** Uma conta sincronizada da Pluggy, como devolve getPluggyBalances. */
export interface PluggyBalanceAccount {
  name: string;
  type: string;
  subtype?: string | null;
  balance: number;
  /** ISO ("2026-12-11T...") ou "YYYY-MM-DD". */
  updated_at: string;
}

/** Mesmo rótulo da aba Conta do app (pluggyAccountLabel): subtipo
 * CHECKING_ACCOUNT → "Conta corrente", SAVINGS_ACCOUNT → "Poupança",
 * CREDIT_CARD → "Cartão de crédito"; sem subtipo, CREDIT → "Crédito". */
export function pluggyAccountLabel(a: Pick<PluggyBalanceAccount, "type" | "subtype">): string {
  if (a.subtype === "CHECKING_ACCOUNT") return "Conta corrente";
  if (a.subtype === "SAVINGS_ACCOUNT") return "Poupança";
  if (a.subtype === "CREDIT_CARD") return "Cartão de crédito";
  return a.type === "CREDIT" ? "Crédito" : "Conta";
}

/** "2026-12-11T14:00:00Z" ou "2026-12-11" -> "11/12/2026". */
export function formatShortDate(value: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : value;
}

/**
 * v1.33.2: saldos do banco (Pluggy) — mensagem com "saldo" ou
 * "quanto tenho" + "banco"/"nubank"/"conta corrente"/"cartão".
 * NÃO rouba o "qual meu saldo?" (saldo do app): sem "banco"/"conta
 * corrente"/"cartão"/"nubank", cai no month_balance. Também não
 * rouba "quanto gastei no cartão esse mês?" (sem "saldo"/"quanto
 * tenho", cai nas perguntas do mês).
 */
export function detectPluggyBalances(text: string): boolean {
  const n = normalizeText(text);
  if (!n) return false;
  if (!/(saldo|quanto tenho)/.test(n)) return false;
  return /(banco|nubank|conta corrente|cartao)/.test(n);
}

const MONTH_NAMES = [
  "janeiro",
  "fevereiro",
  "março",
  "abril",
  "maio",
  "junho",
  "julho",
  "agosto",
  "setembro",
  "outubro",
  "novembro",
  "dezembro",
];

/** "2026-12" -> "dezembro" (devolve o original se o formato for outro). */
export function monthNamePt(month: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  if (!m) return month;
  return MONTH_NAMES[Number(m[2]) - 1] ?? month;
}

/** Resposta da pergunta, com os totais reais do mês da casa. */
export function formatQueryAnswer(query: MonthQuery, month: string, totals: MonthTotals, todayIso: string = todayBrasilia()): string {
  const name = monthNamePt(month);
  switch (query.kind) {
    case "month_spent": {
      if (totals.totalDespesas <= 0) return `Ainda não registrei nenhum gasto em ${name}.`;
      const top = [...totals.byCategory].sort((a, b) => b.total - a.total).slice(0, 3);
      const lines = top.map((c) => `${c.category} — ${formatBRL(c.total)}`).join("; ");
      // v1.10.0: divisão essencial / não essencial para mostrar onde dá para economizar.
      const ess = totals.byCategory.filter((c) => isEssentialCategory(c.category)).reduce((s, c) => s + c.total, 0);
      const non = totals.totalDespesas - ess;
      // v1.11a (radar): ritmo de essenciais, só quando há orçamento de essenciais.
      const pace = totals.budgets ? essentialsPaceLine(totals.byCategory, totals.budgets, todayIso) : null;
      return `Em ${name} você gastou ${formatBRL(totals.totalDespesas)}.${top.length ? `\nMaiores gastos: ${lines}.` : ""}\nEssenciais ${formatBRL(ess)} · Não essenciais ${formatBRL(non)}.${pace ? `\n${pace}` : ""}`;
    }
    case "month_income": {
      if (totals.totalReceitas <= 0) return `Ainda não registrei nenhuma receita em ${name}.`;
      return `Em ${name} entraram ${formatBRL(totals.totalReceitas)}.`;
    }
    case "month_balance": {
      if (totals.totalReceitas <= 0 && totals.totalDespesas <= 0) {
        return `Ainda não registrei nenhum lançamento em ${name}.`;
      }
      const diff = totals.totalReceitas - totals.totalDespesas;
      const head = `Em ${name} entraram ${formatBRL(totals.totalReceitas)} e saíram ${formatBRL(totals.totalDespesas)}.`;
      const tail = diff >= 0 ? `Sobraram ${formatBRL(diff)}.` : `Você gastou ${formatBRL(-diff)} a mais do que ganhou.`;
      return `${head}\n${tail}\n(Este é o saldo do mês, não o saldo da sua conta.)`;
    }
    case "category_spent": {
      const total = totals.byCategory.find((c) => c.category === query.category)?.total ?? 0;
      if (total <= 0) return `Você ainda não gastou nada com ${query.category} em ${name}.`;
      return `Em ${name} você gastou ${formatBRL(total)} com ${query.category}.`;
    }
    case "safe_to_spend": {
      const income = totals.monthlyIncome ?? null;
      const unpaid = totals.unpaidFixed ?? 0;
      const r = computeSafeToSpend({ income, spentMonth: totals.totalDespesas, unpaidFixed: unpaid }, todayIso);
      if (!r.hasIncome) {
        return "Você ainda não me disse sua renda mensal. Use /configurar ou informe na aba Conta do app, que eu calculo quanto você pode gastar.";
      }
      const detail = `Renda ${formatBRL(income as number)} − já gasto ${formatBRL(totals.totalDespesas)} − contas a pagar ${formatBRL(unpaid)}.`;
      if (r.safeMonth < 0) {
        return `O mês já está comprometido em ${formatBRL(-r.safeMonth)} — não sobra nada para gastar até o fim do mês.\n${detail}`;
      }
      const dayWord = r.daysLeft === 1 ? "hoje, último dia do mês" : `por dia nos próximos ${r.daysLeft} dias`;
      return `Você pode gastar ${formatBRL(r.safeDay)} ${dayWord}.\nNo mês ainda sobram ${formatBRL(r.safeMonth)}.\n${detail}`;
    }
    case "projection": {
      const p = totals.projection;
      if (!p || !p.hasIncome) {
        return "Você ainda não me disse sua renda mensal. Use /configurar ou informe na aba Conta do app, que eu projeto seu saldo.";
      }
      const val = (v: number) => `${formatBRL(v)}${v < 0 ? " (saldo negativo)" : ""}`;
      const detail = `Considerando renda ${formatBRL(p.monthlyIncome as number)}, contas fixas ${formatBRL(p.fixedBillsMonthly)} e média de gastos variáveis ${formatBRL(p.variableMonthlyAverage)} por mês.`;
      const history = p.hasHistory
        ? ""
        : "\nSem histórico de gastos — projeção só com renda e contas fixas.";
      return `Em 3 meses: ${val(p.projected3)} · em 6 meses: ${val(p.projected6)} · em 12 meses: ${val(p.projected12)}.\n${detail}${history}`;
    }
    case "simulate_purchase": {
      if (query.amount === null) {
        const what = query.description ? ` ${query.description.charAt(0).toUpperCase()}${query.description.slice(1)}` : "";
        return `Quanto custa${what}? Me diz o valor que eu simulo pra você.`;
      }
      const sim = totals.simulation;
      if (!sim || !sim.hasIncome) {
        return "Você ainda não me disse sua renda mensal. Use /configurar ou informe na aba Conta do app, que eu simulo sua compra.";
      }
      const label = query.description
        ? `${query.description.charAt(0).toUpperCase()}${query.description.slice(1)} (${formatBRL(query.amount)}${query.installments > 1 ? ` em ${query.installments}x` : " à vista"}) — `
        : "";
      const suggestion =
        sim.suggestedInstallments !== null
          ? `\nEm ${sim.suggestedInstallments}x a parcela seria ${formatBRL(sim.suggestedInstallmentAmount as number)} e caberia.`
          : sim.projected12At48 !== null
            ? `\nNem em 48x cabe — o saldo em 12 meses ficaria ${formatBRL(sim.projected12At48)} (negativo).`
            : "";
      if (sim.fits) {
        if (query.installments === 1) {
          return `${label}Cabe ✅\nSobram ${formatBRL(sim.remainingMonth)} no mês (${formatBRL(sim.remainingDay)} por dia) depois da compra.`;
        }
        return `${label}Cabe ✅\nParcela de ${formatBRL(sim.installmentAmount)}/mês · saldo em 12 meses ficaria ${formatBRL(sim.projected12WithPlan)}.`;
      }
      if (query.installments === 1) {
        return `${label}Não cabe ❌\nFaltam ${formatBRL(-sim.remainingMonth)} no mês para comprar à vista.${suggestion}`;
      }
      return `${label}Não cabe ❌\nEm ${query.installments}x o saldo em 12 meses ficaria ${formatBRL(sim.projected12WithPlan)} (negativo).${suggestion}`;
    }
    case "goal_progress": {
      const gp = totals.goalProgress;
      if (!gp || !gp.hasIncome) {
        return "Você ainda não me disse sua renda mensal. Use /configurar ou informe na aba Conta do app, que eu calculo o progresso das suas metas.";
      }
      if (gp.goals.length === 0) {
        return "Você ainda não tem nenhuma meta. Crie uma no app, na aba Metas de economia.";
      }
      const cited = findGoalByName(gp.goals, query.goalName);
      if (query.goalName && !cited) {
        return `Não achei nenhuma meta chamada "${query.goalName}".\n${gp.goals.map(goalProgressLine).join("\n")}`;
      }
      const list = cited ? [cited] : gp.goals;
      return list.map(goalProgressLine).join("\n");
    }
    case "monthly_report": {
      const r = totals.monthlyReport;
      if (!r) return "Não consegui montar o relatório agora. Pode tentar de novo em instantes?";
      return formatMonthlyReport(r, todayIso);
    }
    case "export_csv": {
      const e = totals.exportCsv;
      if (!e) return "Não consegui exportar o CSV agora. Pode tentar de novo em instantes?";
      return exportCsvCaption(e.month, e.count);
    }
    case "export_account": {
      return accountExportCaption();
    }
    case "pluggy_balances": {
      const b = totals.pluggyBalances;
      if (!b || b.accounts.length === 0) {
        return "Você ainda não tem nenhum banco conectado. Conecte na aba Conta do app (Conectar banco) que eu mostro os saldos por aqui.";
      }
      const lines = b.accounts.map(
        (a) =>
          `${a.name} — ${pluggyAccountLabel(a)}: ${formatBRL(a.balance)} (atualizado em ${formatShortDate(a.updated_at)})`
      );
      const expiry = b.consentExpiresAt
        ? `\nAutorização do banco válida até ${formatShortDate(b.consentExpiresAt)}.`
        : "";
      return `Saldos do banco (atualizados 1× por dia):\n${lines.join("\n")}${expiry}\nEstes são os saldos do banco — o saldo do app (soma dos seus lançamentos) é outra coisa: pergunte "qual meu saldo?".`;
    }
  }
}

// --- Fallbacks ---------------------------------------------------------------

/** Quando o texto não é gasto, extrato, saudação, pergunta, comando ou onboarding. */
export function humanFallbackText(): string {
  return "Não entendi direito — você queria lançar um gasto ou consultar alguma coisa? Por exemplo: “gastei 45 no mercado” ou “quanto gastei esse mês?”";
}

/** Quando a pessoa tentou lançar um gasto mas faltou o valor. */
export function missingValueText(): string {
  return "Faltou o valor — quanto foi esse gasto?";
}

// --- Dividir transação (v1.21.0) ---------------------------------------------
// Dividir precisa de um formulário com várias partes e valores — não cabe
// numa mensagem de texto. O bot só orienta: a divisão é no app, na aba
// Lançamentos. Detectado antes do fluxo de gasto, para "divide esse
// gasto" não virar um lançamento novo nem cair no fallback.
/** "divide esse gasto", "dividir o mercado em duas categorias", "quero dividir essa despesa". */
export function detectSplitRequest(text: string): boolean {
  const n = normalizeText(text);
  return /\bdivid(ir|a|o|e|indo|iu|ida)?\b|\bdivisao\b/.test(n);
}

export function splitRequestText(): string {
  return "Dividir um lançamento é no app, na aba Lançamentos: abra a despesa e toque em Dividir. Por aqui eu só consigo lançar gastos inteiros.";
}

// --- Excluir conta (v1.25.0) -------------------------------------------------
// Apagar a conta pelo chat seria apagar por engano numa mensagem — a
// exclusão é só no app, na aba Conta, em dois passos. O bot só
// orienta. Detectado antes do fluxo de gasto, para "apagar meus
// dados" não virar um lançamento nem cair no fallback.
/** "excluir minha conta", "apagar meus dados", "deletar minha conta". */
export function detectDeleteAccountRequest(text: string): boolean {
  const n = normalizeText(text);
  return (
    /\b(excluir|apagar|deletar|remover) (a )?minha conta\b/.test(n) ||
    /\bexcluir (a )?conta\b/.test(n) ||
    /\bapagar meus dados\b/.test(n) ||
    /\bapagar todos os meus dados\b/.test(n) ||
    /\bexcluir meus dados\b/.test(n)
  );
}

export function deleteAccountRequestText(): string {
  return "Excluir a conta é no app, na aba Conta, em dois passos — por aqui eu não apago nada, para não apagar por engano numa mensagem. Antes de excluir, você pode exportar todos os seus dados na mesma aba.";
}
