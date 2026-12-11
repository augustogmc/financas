import type { SupabaseClient } from "@supabase/supabase-js";

/** Tamanho de cada página na carga de lançamentos (limite do PostgREST). */
export const TRANSACTIONS_PAGE_SIZE = 1000;

/**
 * v1.34.1: carrega TODOS os lançamentos da casa, sem teto.
 *
 * O load() do frontend buscava as transações com .limit(1000): depois do
 * backfill de 12 meses (1.257 linhas) as 257 mais antigas — incluindo o
 * lançamento de abertura de 2025-12-10 — ficavam fora da lista carregada
 * e o saldo somado na tela saía errado (R$ 39.259,02 em vez de R$ 249,14).
 * Aqui a busca é paginada (.range(), páginas de 1.000, mesma ordem — data
 * decrescente) até vir página curta. Não há teto de linhas.
 *
 * `shouldContinue` é chamado antes de cada página e pode abortar a carga
 * (o guarda de sequência do load(): uma carga mais recente em voo torna
 * esta obsoleta). Ao abortar, devolve `aborted: true` sem dados — o
 * chamador descarta o resultado pelo guarda de sequência de qualquer
 * forma. Em erro de página, devolve o erro e para (nada parcial é
 * aplicado pelo chamador quando há erro).
 */
export async function fetchAllTransactions<T = Record<string, unknown>>(
  client: Pick<SupabaseClient, "from">,
  opts?: { pageSize?: number; shouldContinue?: () => boolean }
): Promise<{ data: T[]; error: { message: string } | null; aborted: boolean }> {
  const pageSize = opts?.pageSize ?? TRANSACTIONS_PAGE_SIZE;
  const all: T[] = [];
  let from = 0;
  for (;;) {
    if (opts?.shouldContinue && !opts.shouldContinue()) {
      return { data: [], error: null, aborted: true };
    }
    const { data, error } = await client
      .from("transactions")
      .select("*")
      .order("date", { ascending: false })
      .range(from, from + pageSize - 1);
    if (error) return { data: [], error, aborted: false };
    const page = (data ?? []) as T[];
    all.push(...page);
    if (page.length < pageSize) break;
    from += pageSize;
  }
  return { data: all, error: null, aborted: false };
}
