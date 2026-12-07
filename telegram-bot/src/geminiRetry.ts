// Retry de erros transitórios do Gemini (v1.6.1).
// Puro e testável (tests/geminiRetry.test.ts) — não depende de Telegram,
// rede ou banco.
//
// A falha original que motivou isto: um extrato colado caiu no fluxo de
// gasto único e a chamada ao Gemini estourou ("A IA falhou ao ler
// isso"). Erros transitórios (503, overloaded, UNAVAILABLE, 429) valem
// UMA tentativa extra; 400 e erros de parse não são retentados.
// Cada tentativa que devolve metadados de uso é registrada em ai_usage
// por quem chama — o retry não esconde custo.
export function isTransientGeminiError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { status?: unknown; code?: unknown; message?: unknown };
  const status = typeof e.status === "number" ? e.status : typeof e.code === "number" ? e.code : null;
  if (status === 429 || status === 503) return true;
  if (typeof e.code === "string" && /unavailable/i.test(e.code)) return true;
  const msg = typeof e.message === "string" ? e.message : "";
  return /503|overloaded|unavailable|rate limit|too many requests|temporarily unavailable|service unavailable/i.test(
    msg
  );
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Executa `fn` uma vez; se falhar com erro transitório do Gemini,
 * espera `delayMs` e tenta MAIS UMA vez. Erros não transitórios são
 * relançados na hora, sem retry. A segunda falha é relançada.
 */
export async function withGeminiRetry<T>(fn: () => Promise<T>, delayMs = 1500): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (!isTransientGeminiError(err)) throw err;
    await sleep(delayMs);
    return await fn();
  }
}
