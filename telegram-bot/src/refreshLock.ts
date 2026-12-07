// Renovação do JWT do vínculo do Telegram à prova de concorrência (v1.7.1).
//
// O PROBLEMA (2026-12-07): o webhook é serverless — várias instâncias
// em paralelo, cada uma com seu próprio cache em memória — e o Supabase
// rotaciona o refresh token a cada refreshSession, com detecção de
// reuso. Se duas instâncias renovarem com o MESMO token antigo ao mesmo
// tempo, a segunda falha e a família de tokens pode ser revogada: o
// token armazenado fica permanentemente inválido e o bot passa a
// responder "Não consegui renovar o login" a TUDO (13 erros seguidos,
// inclusive /uso e saudações). O upsert do token rotacionado também era
// frágil: se falhasse, o banco ficava com o token antigo enquanto o
// Supabase já tinha rotacionado — a mesma quebra, silenciosa.
//
// A CORREÇÃO: antes de renovar, o chamador adquire um lock distribuído
// por chat no banco (claim atômico — migração 0009). Só uma instância
// renova com o token armazenado por vez; quem perde o lock espera,
// tenta de novo e relê o token já rotacionado. O token novo é persistido
// pela RPC de complete (não depende de JWT nem de RLS) e, em último
// caso, pelo upsert legado com o JWT novo. O vínculo NUNCA é apagado
// por falha de renovação, e token vazio nunca é persistido.
//
// Este módulo é PURO e testável: nenhuma importação de Supabase, rede
// ou Telegram — tudo chega por `RefreshLockDeps` (o webhook injeta as
// funções reais; os testes injetam fakes). Nenhum token em claro vai
// para logs: só a causa do erro do Supabase é registrada.
export const LINK_AGAIN_MESSAGE =
  "Não consegui renovar o login. Vincule novamente: /vincular com um código novo do app.";
export const LINK_DECRYPT_MESSAGE =
  "Não consegui decifrar o vínculo. Vincule novamente com um código novo do app.";

export interface RefreshSessionResult {
  accessToken: string;
  expiresAtMs: number;
  nextRefreshToken: string;
}

export interface RefreshLockClaim {
  acquired: boolean;
  refreshTokenEnc: string | null;
  lockId: string | null;
}

export interface RefreshLockDeps {
  /** Claim atômico do lock (migração 0009). */
  claimLock(lockSeconds: number): Promise<RefreshLockClaim>;
  /** Persiste o token rotacionado e libera o lock. False = lease inválido. */
  completeLock(lockId: string, newRefreshTokenEnc: string): Promise<boolean>;
  /** Libera o lock sem trocar o token (caminho de falha). Nunca lança. */
  releaseLock(lockId: string): Promise<void>;
  /** Token cifrado vigente no banco (para o fallback legado). */
  readStoredTokenEnc(): Promise<string | null>;
  /** Chamada ao Supabase Auth. Lança com a causa do Supabase. */
  refreshSession(refreshToken: string): Promise<RefreshSessionResult>;
  /** Último recurso para persistir o token rotacionado (upsert com JWT). */
  persistRotatedTokenLegacy(newRefreshTokenEnc: string, accessToken: string): Promise<boolean>;
  decrypt(enc: string): string;
  encrypt(token: string): string;
  sleep(ms: number): Promise<void>;
  logError(message: string): void;
  logWarn(message: string): void;
}

export interface RefreshJwtEntry {
  token: string;
  expiresAtMs: number;
  refreshToken: string;
}

export interface RefreshLockOptions {
  maxAttempts?: number;
  lockSeconds?: number;
  retryDelayMs?: number;
  completeRetryDelayMs?: number;
  /** Quando a RPC de lock não existe (0009 não aplicada), usa o caminho legado. */
  legacyFallback?: boolean;
}

/** Erro "função não encontrada" do PostgREST (migração 0009 ainda não aplicada). */
export function isFunctionMissingError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; message?: unknown };
  if (e.code === "PGRST202") return true;
  const msg = typeof e.message === "string" ? e.message : "";
  return msg.includes("claim_telegram_refresh_lock") && /could not find|does not exist/i.test(msg);
}

function causeText(err: unknown): string {
  if (err instanceof Error) {
    const status = (err as { status?: unknown }).status;
    return status !== undefined ? `${err.message} (status ${String(status)})` : err.message;
  }
  return String(err);
}

/**
 * Renova o JWT do vínculo com lock distribuído. Devolve o JWT novo e o
 * refresh token rotacionado (para o cache em memória do chamador).
 * Lança LINK_AGAIN_MESSAGE quando o vínculo não serve mais (token
 * revogado/expirado ou lock indisponível após as tentativas).
 */
export async function refreshJwtWithLock(
  deps: RefreshLockDeps,
  opts: RefreshLockOptions = {}
): Promise<RefreshJwtEntry> {
  const maxAttempts = opts.maxAttempts ?? 4;
  const lockSeconds = opts.lockSeconds ?? 60;
  const retryDelayMs = opts.retryDelayMs ?? 1200;
  const completeRetryDelayMs = opts.completeRetryDelayMs ?? 500;
  const legacyFallback = opts.legacyFallback ?? true;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let claim: RefreshLockClaim;
    try {
      claim = await deps.claimLock(lockSeconds);
    } catch (err) {
      if (legacyFallback && isFunctionMissingError(err)) {
        deps.logWarn(
          "Lock de renovação ausente (migração 0009 não aplicada?) — usando renovação legada sem lock."
        );
        return await legacyRefresh(deps);
      }
      throw err;
    }
    if (!claim.acquired || !claim.lockId) {
      if (attempt < maxAttempts) {
        await deps.sleep(retryDelayMs);
        continue;
      }
      deps.logError(
        "Renovação do login falhou: não consegui o lock de renovação após as tentativas (outra instância pode estar renovando)."
      );
      throw new Error(LINK_AGAIN_MESSAGE);
    }

    const lockId = claim.lockId;
    const enc = claim.refreshTokenEnc;
    if (!enc) {
      await deps.releaseLock(lockId).catch(() => undefined);
      throw new Error(LINK_AGAIN_MESSAGE);
    }
    let refreshToken: string;
    try {
      refreshToken = deps.decrypt(enc);
    } catch {
      await deps.releaseLock(lockId).catch(() => undefined);
      throw new Error(LINK_DECRYPT_MESSAGE);
    }

    let session: RefreshSessionResult;
    try {
      session = await deps.refreshSession(refreshToken);
    } catch (err) {
      await deps.releaseLock(lockId).catch(() => undefined);
      deps.logError(`Renovação do login falhou: ${causeText(err)}`);
      throw new Error(LINK_AGAIN_MESSAGE);
    }
    if (!session.nextRefreshToken) {
      await deps.releaseLock(lockId).catch(() => undefined);
      deps.logError("Renovação do login falhou: o Supabase não devolveu refresh token novo.");
      throw new Error(LINK_AGAIN_MESSAGE);
    }

    const newEnc = deps.encrypt(session.nextRefreshToken);
    // Persiste o token rotacionado: primeiro via RPC com o lock (não
    // depende de JWT nem de RLS), com 2 tentativas; em último caso, via
    // upsert legado com o JWT novo. Se nada persistir, o token
    // armazenado fica obsoleto — por isso o erro é registrado em voz
    // alta e o lock NÃO é liberado (ele expira pelo TTL), para que
    // outra instância não renove imediatamente com o token obsoleto e
    // dispare a detecção de reuso do Supabase.
    let stored = false;
    for (let i = 0; i < 2 && !stored; i++) {
      try {
        stored = await deps.completeLock(lockId, newEnc);
      } catch {
        stored = false;
      }
      if (!stored && i === 0) await deps.sleep(completeRetryDelayMs);
    }
    if (!stored) {
      try {
        stored = await deps.persistRotatedTokenLegacy(newEnc, session.accessToken);
      } catch {
        stored = false;
      }
    }
    if (!stored) {
      deps.logError(
        "NÃO consegui persistir o token rotacionado do vínculo do Telegram (RPC complete + upsert legado falharam). O vínculo pode quebrar na próxima renovação; se o bot parar, vincule novamente com /vincular."
      );
    }
    return {
      token: session.accessToken,
      expiresAtMs: session.expiresAtMs,
      refreshToken: session.nextRefreshToken,
    };
  }
  throw new Error(LINK_AGAIN_MESSAGE);
}

/** Caminho antigo (sem lock): usado só quando a migração 0009 ainda não foi aplicada. */
async function legacyRefresh(deps: RefreshLockDeps): Promise<RefreshJwtEntry> {
  const enc = await deps.readStoredTokenEnc();
  if (!enc) throw new Error(LINK_AGAIN_MESSAGE);
  let refreshToken: string;
  try {
    refreshToken = deps.decrypt(enc);
  } catch {
    throw new Error(LINK_DECRYPT_MESSAGE);
  }
  let session: RefreshSessionResult;
  try {
    session = await deps.refreshSession(refreshToken);
  } catch (err) {
    deps.logError(`Renovação do login falhou (legado): ${causeText(err)}`);
    throw new Error(LINK_AGAIN_MESSAGE);
  }
  if (!session.nextRefreshToken) throw new Error(LINK_AGAIN_MESSAGE);
  const newEnc = deps.encrypt(session.nextRefreshToken);
  if (newEnc !== enc) {
    const ok = await deps.persistRotatedTokenLegacy(newEnc, session.accessToken).catch(() => false);
    if (!ok) {
      deps.logError("NÃO consegui persistir o token rotacionado do vínculo (renovação legada).");
    }
  }
  return {
    token: session.accessToken,
    expiresAtMs: session.expiresAtMs,
    refreshToken: session.nextRefreshToken,
  };
}
