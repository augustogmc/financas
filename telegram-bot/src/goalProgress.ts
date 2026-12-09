// Metas com progresso automático (v1.22.0, inspiração Visor): conta
// determinística, sem IA. Puro e testável — não depende de Telegram,
// Gemini ou rede.
//   netMensal = renda − contas fixas − média variável (mesmo da projeção v1.17.0)
//   restante  = max(0, target_amount − saved_amount)
//   mesesParaChegar = ceil(restante / netMensal)   (só se netMensal > 0 e restante > 0)
//   mesesAtePrazo   = meses entre o mês atual e o mês do deadline (deadline null → sem)
//   mensalNecessario = restante / mesesAtePrazo   (só com deadline e prazo > 0;
//                       prazo neste mês — ou já passado — é tudo neste mês)
// O aporte manual (+/−) continua como está; o novo é só o progresso
// calculado sozinho. Mesma linha no app e no bot.

import { formatBRL } from "./parse.js";
import { normalizeName } from "./projection.js";

export interface GoalInput {
  title: string;
  target_amount: number;
  saved_amount: number;
  /** "YYYY-MM-DD" ou null. */
  deadline: string | null;
}

export interface GoalProgress {
  title: string;
  remaining: number;
  reached: boolean;
  /** Meses guardando a sobra atual; null quando sem sobra ou meta batida. */
  monthsToGoal: number | null;
  /** Quanto guardar por mês até o prazo; null sem deadline ou meta batida. */
  monthlyNeeded: number | null;
  /** "YYYY-MM-DD" ou null. */
  deadline: string | null;
  /** Sobra mensal usada no cálculo (null quando a renda não foi informada). */
  monthlyNet: number | null;
}

/** Resultado do getGoalProgress (backend) — o que o bot recebe. */
export interface GoalProgressResult {
  hasIncome: boolean;
  monthlyNet: number | null;
  goals: GoalProgress[];
}

/** Meses entre o mês atual e o mês do deadline ("2026-12" -> "2027-06" = 6).
 * Negativo quando o prazo já passou. */
export function monthsBetweenMonths(currentMonth: string, deadlineMonth: string): number {
  const c = /^(\d{4})-(\d{2})$/.exec(currentMonth);
  const d = /^(\d{4})-(\d{2})$/.exec(deadlineMonth);
  if (!c || !d) return 0;
  return (Number(d[1]) - Number(c[1])) * 12 + (Number(d[2]) - Number(c[2]));
}

/** "2027-06-30" -> "30/06/2027" (devolve o original se o formato for outro). */
export function formatDateBr(dateIso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateIso);
  if (!m) return dateIso;
  return `${m[3]}/${m[2]}/${m[1]}`;
}

/** Meses guardando a sobra atual até juntar o restante (arredonda para
 * cima). null sem sobra, sem renda ou sem restante. */
export function monthsToGoal(remaining: number, monthlyNet: number | null): number | null {
  if (remaining <= 0) return null;
  if (monthlyNet === null || monthlyNet === undefined || monthlyNet <= 0) return null;
  return Math.ceil(remaining / monthlyNet);
}

/** Quanto guardar por mês para chegar até o prazo. null sem deadline ou
 * sem restante. Prazo neste mês (ou já passado): tudo neste mês. */
export function monthlyNeeded(remaining: number, deadline: string | null, currentMonth: string): number | null {
  if (remaining <= 0) return null;
  if (!deadline) return null;
  const months = Math.max(0, monthsBetweenMonths(currentMonth, deadline.slice(0, 7)));
  if (months === 0) return remaining;
  return remaining / months;
}

export function computeGoalProgress(goal: GoalInput, monthlyNet: number | null, todayIso: string): GoalProgress {
  const remaining = Math.max(0, Number(goal.target_amount) - Number(goal.saved_amount));
  const reached = remaining <= 0;
  return {
    title: goal.title,
    remaining,
    reached,
    monthsToGoal: monthsToGoal(remaining, monthlyNet),
    monthlyNeeded: monthlyNeeded(remaining, goal.deadline, todayIso.slice(0, 7)),
    deadline: goal.deadline,
    monthlyNet,
  };
}

/** O texto da meta sem o título — o app já mostra o título no card
 * (capitaliza a primeira letra na tela); o bot prefixa com o título. */
export function goalProgressDetail(p: GoalProgress): string {
  if (p.reached) return "Meta batida 🎉";
  const head = `faltam ${formatBRL(p.remaining)}`;
  if (p.monthlyNet === null || p.monthlyNet === undefined || p.monthlyNet <= 0) {
    return `${head} · Seu mês está no vermelho — sem sobra para guardar nesta meta.`;
  }
  const months = p.monthsToGoal as number;
  const monthWord = months === 1 ? "mês" : "meses";
  let line = `${head} · guardando ${formatBRL(p.monthlyNet)}/mês você chega em ${months} ${monthWord}`;
  if (p.deadline && p.monthlyNeeded !== null && p.monthlyNeeded !== undefined) {
    line += ` · para chegar até ${formatDateBr(p.deadline)}, guarde ${formatBRL(p.monthlyNeeded)}/mês.`;
  } else {
    line += ".";
  }
  return line;
}

/** Uma linha por meta, com o título — formato da resposta do bot. */
export function goalProgressLine(p: GoalProgress): string {
  return `${p.title}: ${goalProgressDetail(p)}`;
}

/** Acha a meta citada pelo nome (normalizado, sem acento): igualdade
 * ou o título contém o nome citado ("viagem" acha "Viagem teste").
 * null quando não citou nome ou não achou. */
export function findGoalByName(goals: GoalProgress[], name: string | null): GoalProgress | null {
  if (!name) return null;
  const n = normalizeName(name);
  if (!n) return null;
  return goals.find((g) => normalizeName(g.title) === n || normalizeName(g.title).includes(n)) ?? null;
}
