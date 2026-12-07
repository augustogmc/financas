// Testes do lock distribuído de renovação do vínculo (v1.7.1).
// Tudo com fakes: nenhum teste chama Supabase, Telegram ou rede.
// O FakeAuth simula o comportamento real do GoTrue: rotaciona o refresh
// token a cada refreshSession e REVOGA a família inteira quando um token
// já rotacionado é reutilizado. O FakeStore simula telegram_links com o
// claim atômico da migração 0009. Roda com: npm test
import test from "node:test";
import assert from "node:assert/strict";
import {
  LINK_AGAIN_MESSAGE,
  isFunctionMissingError,
  refreshJwtWithLock,
  type RefreshLockDeps,
  type RefreshSessionResult,
} from "../src/refreshLock.js";

/** GoTrue falso: rotação + detecção de reuso (como o Supabase real). */
class FakeAuth {
  current: string;
  revoked = false;
  refreshCalls: string[] = [];
  private n = 0;

  constructor(initial: string) {
    this.current = initial;
  }

  async refreshSession(token: string): Promise<RefreshSessionResult> {
    this.refreshCalls.push(token);
    // Atraso pequeno para as renovações paralelas intercalarem de verdade.
    await new Promise((r) => setTimeout(r, 5));
    if (this.revoked) {
      throw Object.assign(new Error("Invalid Refresh Token: Refresh Token Not Found"), { status: 400 });
    }
    if (token !== this.current) {
      // Reuso de token já rotacionado: revoga a família inteira.
      this.revoked = true;
      throw Object.assign(new Error("Invalid Refresh Token: Already Used"), { status: 400 });
    }
    this.n++;
    const next = `rt-${this.n}`;
    this.current = next;
    return { accessToken: `jwt-${next}`, expiresAtMs: Date.now() + 3_600_000, nextRefreshToken: next };
  }
}

/** telegram_links falso com as 3 RPCs da migração 0009 (claim atômico). */
class FakeStore {
  enc: string | null;
  lockUntil = 0;
  lockId: string | null = null;
  completeCalls = 0;
  failCompleteTimes = 0;

  constructor(enc: string | null) {
    this.enc = enc;
  }

  async claimLock(seconds: number) {
    const now = Date.now();
    if (this.lockUntil > now) return { acquired: false, refreshTokenEnc: null, lockId: null };
    const id = `lock-${Math.random().toString(36).slice(2)}`;
    this.lockUntil = now + seconds * 1000;
    this.lockId = id;
    return { acquired: true, refreshTokenEnc: this.enc, lockId: id };
  }

  async completeLock(lockId: string, newEnc: string): Promise<boolean> {
    this.completeCalls++;
    if (this.failCompleteTimes > 0) {
      this.failCompleteTimes--;
      return false;
    }
    if (this.lockId !== lockId || this.lockUntil <= Date.now()) return false;
    this.enc = newEnc;
    this.lockUntil = 0;
    this.lockId = null;
    return true;
  }

  async releaseLock(lockId: string): Promise<void> {
    if (this.lockId === lockId) {
      this.lockUntil = 0;
      this.lockId = null;
    }
  }
}

function makeDeps(
  auth: FakeAuth,
  store: FakeStore,
  overrides: Partial<RefreshLockDeps> = {}
): { deps: RefreshLockDeps; errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const deps: RefreshLockDeps = {
    claimLock: (s) => store.claimLock(s),
    completeLock: (id, enc) => store.completeLock(id, enc),
    releaseLock: (id) => store.releaseLock(id),
    readStoredTokenEnc: async () => store.enc,
    refreshSession: (t) => auth.refreshSession(t),
    persistRotatedTokenLegacy: async (newEnc) => {
      store.enc = newEnc;
      return true;
    },
    decrypt: (enc) => enc.replace(/^enc:/, ""),
    encrypt: (t) => `enc:${t}`,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    logError: (m) => {
      errors.push(m);
    },
    logWarn: (m) => {
      warnings.push(m);
    },
    ...overrides,
  };
  return { deps, errors, warnings };
}

const FAST = { retryDelayMs: 10, completeRetryDelayMs: 10, lockSeconds: 60 };

test("duas renovações paralelas com o mesmo token: só UMA usa o token original; token final válido", async () => {
  const auth = new FakeAuth("rt-0");
  const store = new FakeStore("enc:rt-0");
  const { deps: depsA } = makeDeps(auth, store);
  const { deps: depsB } = makeDeps(auth, store);

  // Duas "instâncias serverless" renovando ao mesmo tempo.
  const [a, b] = await Promise.all([
    refreshJwtWithLock(depsA, FAST),
    refreshJwtWithLock(depsB, FAST),
  ]);

  assert.ok(a.token.startsWith("jwt-"));
  assert.ok(b.token.startsWith("jwt-"));
  // O token original só foi apresentado UMA vez: sem reuso, sem revogação.
  assert.equal(auth.refreshCalls.filter((t) => t === "rt-0").length, 1);
  assert.equal(auth.revoked, false);
  // O token armazenado ao final é o último rotacionado e continua válido.
  assert.ok(store.enc);
  const finalToken = store.enc.replace(/^enc:/, "");
  assert.equal(finalToken, auth.current);
  await auth.refreshSession(finalToken); // não lança: token válido
  assert.equal(auth.revoked, false);
});

test("falha do complete: tenta de novo e persiste; se falhar tudo, registra erro mas devolve o JWT", async () => {
  const auth = new FakeAuth("rt-0");
  const store = new FakeStore("enc:rt-0");
  store.failCompleteTimes = 1; // primeira tentativa de complete falha
  const { deps, errors } = makeDeps(auth, store);

  const entry = await refreshJwtWithLock(deps, FAST);
  assert.ok(entry.token.startsWith("jwt-"));
  assert.equal(store.enc, `enc:${entry.refreshToken}`); // persistido na 2ª tentativa
  assert.equal(errors.length, 0);

  // Agora o complete falha sempre E o upsert legado também falha.
  const auth2 = new FakeAuth("rt-0");
  const store2 = new FakeStore("enc:rt-0");
  store2.failCompleteTimes = 99;
  const { deps: deps2, errors: errors2 } = makeDeps(auth2, store2, {
    persistRotatedTokenLegacy: async () => false,
  });
  const entry2 = await refreshJwtWithLock(deps2, FAST);
  assert.ok(entry2.token.startsWith("jwt-")); // JWT válido mesmo sem persistir
  assert.equal(store2.enc, "enc:rt-0"); // vínculo intacto, token antigo mantido
  assert.ok(errors2.some((m) => m.includes("NÃO consegui persistir o token rotacionado")));
});

test("refresh com token revogado: libera o lock, log traz a causa exata, vínculo não é apagado", async () => {
  const auth = new FakeAuth("rt-0");
  auth.revoked = true;
  const store = new FakeStore("enc:rt-0");
  const { deps, errors } = makeDeps(auth, store);

  await assert.rejects(refreshJwtWithLock(deps, FAST), (err: Error) => err.message === LINK_AGAIN_MESSAGE);
  assert.equal(store.enc, "enc:rt-0"); // vínculo intacto, nada apagado
  assert.equal(store.lockUntil, 0); // lock liberado
  assert.equal(store.lockId, null);
  assert.ok(errors.some((m) => m.includes("Refresh Token Not Found"))); // causa exata do Supabase
});

test("RPC de lock ausente (migração 0009 não aplicada): cai para a renovação legada", async () => {
  const auth = new FakeAuth("rt-0");
  const store = new FakeStore("enc:rt-0");
  const missing = Object.assign(new Error("Could not find the function public.claim_telegram_refresh_lock in the schema cache"), {
    code: "PGRST202",
  });
  const { deps, warnings } = makeDeps(auth, store, {
    claimLock: async () => {
      throw missing;
    },
  });

  const entry = await refreshJwtWithLock(deps, FAST);
  assert.ok(entry.token.startsWith("jwt-"));
  assert.equal(store.enc, `enc:${entry.refreshToken}`); // legado persistiu o rotacionado
  assert.ok(warnings.some((m) => m.includes("migração 0009")));
});

test("nunca persiste token vazio: refresh sem token novo não grava nada", async () => {
  const auth = new FakeAuth("rt-0");
  const store = new FakeStore("enc:rt-0");
  const { deps } = makeDeps(auth, store, {
    refreshSession: async () => ({ accessToken: "jwt-x", expiresAtMs: Date.now() + 1000, nextRefreshToken: "" }),
  });

  await assert.rejects(refreshJwtWithLock(deps, FAST), (err: Error) => err.message === LINK_AGAIN_MESSAGE);
  assert.equal(store.enc, "enc:rt-0");
  assert.equal(store.completeCalls, 0); // complete nunca chamado com token vazio
});

test("lock expirado pelo TTL: outro processo adquire depois", async () => {
  const auth = new FakeAuth("rt-0");
  const store = new FakeStore("enc:rt-0");
  // Um processo "morreu" segurando o lock por 50ms e nunca completou.
  await store.claimLock(0.05);
  await new Promise((r) => setTimeout(r, 100));
  const { deps } = makeDeps(auth, store);

  const entry = await refreshJwtWithLock(deps, FAST);
  assert.ok(entry.token.startsWith("jwt-"));
  assert.equal(store.enc, `enc:${entry.refreshToken}`);
});

test("isFunctionMissingError: só reconhece função ausente", () => {
  assert.equal(
    isFunctionMissingError(
      Object.assign(new Error("Could not find the function public.claim_telegram_refresh_lock in the schema cache"), {
        code: "PGRST202",
      })
    ),
    true
  );
  assert.equal(isFunctionMissingError(new Error("connection refused")), false);
  assert.equal(isFunctionMissingError(null), false);
});
