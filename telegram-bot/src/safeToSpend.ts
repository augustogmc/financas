// "Quanto posso gastar" (v1.15.0, inspiração Visor): conta determinística,
// sem IA. Puro e testável — não depende de Telegram, Gemini ou rede.
//   safeMonth = renda − despesas do mês − contas fixas ativas não pagas no mês
//   safeDay   = safeMonth / dias restantes no mês (hoje incluído)
// As parcelas do mês e as contas já pagas já estão nas despesas do mês,
// então não entram duas vezes. Meta de poupança mensal não entra nesta
// versão (não existe esse campo no sistema).

export interface SafeToSpendInput {
  /** Renda mensal do usuário; null quando ainda não configurada. */
  income: number | null;
  /** Despesas do mês (tudo: fixas pagas, parcelas do mês, resto). */
  spentMonth: number;
  /** Contas fixas ativas ainda não pagas neste mês. */
  unpaidFixed: number;
}

export interface SafeToSpendResult {
  /** Dias restantes no mês, hoje incluído. */
  daysLeft: number;
  /** Quanto ainda sobra no mês (pode ser negativo). */
  safeMonth: number;
  /** Quanto dá por dia até o fim do mês (pode ser negativo). */
  safeDay: number;
  hasIncome: boolean;
}

/** Dias restantes no mês de `todayIso` ("YYYY-MM-DD"), hoje incluído. */
export function daysLeftInMonth(todayIso: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(todayIso);
  if (!m) return 1;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return Math.max(1, lastDay - day + 1);
}

export function computeSafeToSpend(input: SafeToSpendInput, todayIso: string): SafeToSpendResult {
  const daysLeft = daysLeftInMonth(todayIso);
  if (input.income === null || input.income === undefined) {
    return { daysLeft, safeMonth: 0, safeDay: 0, hasIncome: false };
  }
  const safeMonth = input.income - input.spentMonth - input.unpaidFixed;
  return { daysLeft, safeMonth, safeDay: safeMonth / daysLeft, hasIncome: true };
}
