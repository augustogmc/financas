// Projeção de saldo 3/6/12 meses (v1.17.0, inspiração Visor): conta
// determinística, sem IA. Puro e testável — não depende de Telegram,
// Gemini ou rede.
//   saldoProjetado(m) = saldoAtual
//                     + m × (renda − contas fixas − média variável)
//                     − parcelas futuras dentro dos próximos m meses
// Sem dupla contagem: parcelas passadas e contas fixas já pagas ficam
// FORA da média variável (não são despesa variável); parcelas futuras
// e contas fixas futuras entram explicitamente (fixas a cada mês,
// parcelas por mês de vencimento).

export interface ProjectionTx {
  type: string;
  amount: number;
  /** "YYYY-MM-DD". */
  date: string;
  description: string;
  installment_plan_id?: string | null;
  /** Origem do lançamento ('manual' | 'pluggy'); v1.33.2. */
  source?: string | null;
}

export interface FutureInstallment {
  date: string;
  amount: number;
}

export interface ProjectionInput {
  /** Receitas − despesas de todas as transações. */
  currentBalance: number;
  /** Renda mensal do usuário; null quando ainda não configurada. */
  monthlyIncome: number | null;
  /** Soma das fixed_bills ativas. */
  fixedBillsMonthly: number;
  /** Média mensal das despesas variáveis dos últimos 3 meses completos. */
  variableMonthlyAverage: number;
  /** Quantos dos últimos 3 meses completos tinham gasto variável. */
  monthsWithHistory: number;
  /** Parcelas com data futura (data > hoje). */
  futureInstallments: FutureInstallment[];
}

export interface ProjectionResult {
  hasIncome: boolean;
  hasHistory: boolean;
  currentBalance: number;
  monthlyIncome: number | null;
  fixedBillsMonthly: number;
  variableMonthlyAverage: number;
  monthsWithHistory: number;
  /** Total das parcelas nos próximos 12 meses. */
  futureInstallments12: number;
  projected3: number;
  projected6: number;
  projected12: number;
}

/** Minúsculas, sem acento, espaços colapsados — para comparar nomes. */
export function normalizeName(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/** "2026-12-08" -> "2026-12" (devolve o original se o formato for outro). */
export function monthOf(dateIso: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(dateIso) ? dateIso.slice(0, 7) : dateIso;
}

/** "2026-12" + delta meses -> "2027-02". */
export function addMonthsToKey(month: string, delta: number): string {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  if (!m) return month;
  const total = Number(m[1]) * 12 + (Number(m[2]) - 1) + delta;
  const year = Math.floor(total / 12);
  const mon = total - year * 12 + 1;
  return `${year}-${String(mon).padStart(2, "0")}`;
}

/** Os N meses completos anteriores ao mês atual ("2026-12" -> ["2026-11", "2026-10", "2026-09"]). */
export function previousMonths(currentMonth: string, count: number): string[] {
  const out: string[] = [];
  for (let i = 1; i <= count; i++) out.push(addMonthsToKey(currentMonth, -i));
  return out;
}

/** Despesa que é parcela de um plano (installment_plan_id não nulo). */
export function isInstallmentExpense(tx: ProjectionTx): boolean {
  return tx.type === "despesa" && tx.installment_plan_id !== null && tx.installment_plan_id !== undefined;
}

/**
 * Pagamento de fatura do cartão importado do banco (v1.33.2): a
 * descrição indica pagamento de fatura ("pagamento"/"pagto"/"pgto"
 * junto de "fatura"). Quita parcelas já contadas em
 * futureInstallments — por isso fica FORA da seleção. Limitação: se
 * o banco descrever o pagamento de outra forma (sem "fatura" ou sem
 * "pagamento"/"pagto"/"pgto"), ele será contado como parcela futura e
 * a projeção fica conservadora (pessimista) — direção segura para um
 * "posso comprar?".
 */
export function isPluggyBillPayment(tx: ProjectionTx): boolean {
  if (tx.type !== "despesa" || tx.source !== "pluggy") return false;
  const n = normalizeName(tx.description);
  return (
    n.includes("fatura") &&
    (n.includes("pagamento") || n.includes("pagto") || n.includes("pgto"))
  );
}

/**
 * Parcelas futuras (v1.17.0 + v1.33.2): despesa com data futura que é
 * parcela de parcelamento manual (installment_plan_id) OU parcela
 * importada do banco (source 'pluggy'). O pagamento da fatura fica
 * fora (isPluggyBillPayment) para não contar duas vezes. O saldo
 * atual e a média variável não usam esta seleção.
 */
export function selectFutureInstallments(
  transactions: ProjectionTx[],
  todayIso: string
): FutureInstallment[] {
  return transactions
    .filter(
      (t) =>
        t.date > todayIso &&
        (isInstallmentExpense(t) ||
          (t.type === "despesa" && t.source === "pluggy" && !isPluggyBillPayment(t)))
    )
    .map((t) => ({ date: t.date, amount: Number(t.amount) }));
}

/**
 * Despesa que é pagamento de conta fixa: a descrição é igual ao nome
 * de uma conta fixa da casa (ativa ou não — o pagamento feito por
 * markFixedBillPaid grava a despesa com description = nome da conta,
 * e não há outro marcador confiável no banco).
 */
export function isFixedBillPayment(tx: ProjectionTx, fixedBillNames: Set<string>): boolean {
  return tx.type === "despesa" && fixedBillNames.has(normalizeName(tx.description));
}

/**
 * Despesa variável = despesa que NÃO é pagamento de conta fixa nem
 * parcela. Receitas nunca são variáveis.
 */
export function classifyVariableExpense(tx: ProjectionTx, fixedBillNames: Set<string>): boolean {
  return tx.type === "despesa" && !isInstallmentExpense(tx) && !isFixedBillPayment(tx, fixedBillNames);
}

/**
 * Média mensal das despesas variáveis dos últimos 3 meses completos
 * (meses anteriores ao atual). Usa só os meses com dados — no mínimo
 * 1; sem nenhum mês com dados, a média é 0 e monthsWithHistory é 0
 * (o card/bot avisa que a projeção é só com renda e contas fixas).
 */
export function variableAverage(
  transactions: ProjectionTx[],
  fixedBillNames: Set<string>,
  currentMonth: string
): { average: number; monthsWithHistory: number } {
  const months = previousMonths(currentMonth, 3);
  const perMonth = new Map<string, number>();
  for (const tx of transactions) {
    if (!classifyVariableExpense(tx, fixedBillNames)) continue;
    const key = monthOf(tx.date);
    if (!months.includes(key)) continue;
    perMonth.set(key, (perMonth.get(key) ?? 0) + Number(tx.amount));
  }
  const withData = [...perMonth.values()].filter((v) => v > 0);
  if (withData.length === 0) return { average: 0, monthsWithHistory: 0 };
  const total = withData.reduce((s, v) => s + v, 0);
  return { average: total / withData.length, monthsWithHistory: withData.length };
}

/**
 * Soma das parcelas futuras dentro dos próximos `months` meses:
 * data > hoje e mês de vencimento até (mês atual + months − 1).
 * A parcela do mês atual com data de hoje ou passada já está no
 * saldo atual — não entra aqui.
 */
export function futureInstallmentsTotal(
  installments: FutureInstallment[],
  todayIso: string,
  currentMonth: string,
  months: number
): number {
  const lastMonth = addMonthsToKey(currentMonth, months - 1);
  return installments
    .filter((i) => i.date > todayIso && monthOf(i.date) <= lastMonth)
    .reduce((s, i) => s + Number(i.amount), 0);
}

export function computeProjection(input: ProjectionInput, todayIso: string, currentMonth: string): ProjectionResult {
  const future12 = futureInstallmentsTotal(input.futureInstallments, todayIso, currentMonth, 12);
  const base: Omit<ProjectionResult, "projected3" | "projected6" | "projected12"> = {
    hasIncome: input.monthlyIncome !== null && input.monthlyIncome !== undefined,
    hasHistory: input.monthsWithHistory > 0,
    currentBalance: input.currentBalance,
    monthlyIncome: input.monthlyIncome,
    fixedBillsMonthly: input.fixedBillsMonthly,
    variableMonthlyAverage: input.variableMonthlyAverage,
    monthsWithHistory: input.monthsWithHistory,
    futureInstallments12: future12,
  };
  if (!base.hasIncome) {
    return { ...base, projected3: 0, projected6: 0, projected12: 0 };
  }
  const monthlyNet =
    (input.monthlyIncome as number) - input.fixedBillsMonthly - input.variableMonthlyAverage;
  const projected = (m: number) =>
    input.currentBalance + m * monthlyNet - futureInstallmentsTotal(input.futureInstallments, todayIso, currentMonth, m);
  return { ...base, projected3: projected(3), projected6: projected(6), projected12: projected(12) };
}
