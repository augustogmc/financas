// Testes da conexão de banco via Pluggy (v1.32.0).
// Tudo puro e determinístico: nenhum teste chama a Pluggy, o Supabase
// ou a rede — o SDK é mockado e o JWT ausente falha antes de qualquer
// chamada de rede. Roda com: npm test (no telegram-bot).
import assert from "node:assert/strict";
import test from "node:test";
import type { PluggyClient } from "pluggy-sdk";
import {
  createPluggyConnectToken,
  deletePluggyItem,
  listPluggyItems,
  makeCreatePluggyConnectToken,
  makeSavePluggyItem,
  runAudited,
  type Authed,
} from "../../src/lib/server/backend.js";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const HOUSEHOLD_ID = "22222222-2222-4222-8222-222222222222";

function fakeAuth(): Authed {
  return {
    userId: USER_ID,
    db: undefined as never,
    household: { id: HOUSEHOLD_ID, name: "Minha casa", role: "owner", can_add: true },
    token: "jwt-falso",
  };
}

function fakePluggyClient(overrides: Partial<PluggyClient> = {}): PluggyClient {
  return {
    createConnectToken: async () => ({ accessToken: "tok-123" }),
    fetchItem: async () => ({
      id: "item-1",
      connector: { name: "Banco Teste" },
      consentExpiresAt: new Date("2027-12-11T12:00:00.000Z"),
    }),
    ...overrides,
  } as unknown as PluggyClient;
}

function withPluggyEnvMissing<T>(fn: () => T): T {
  const savedId = process.env.PLUGGY_CLIENT_ID;
  const savedSecret = process.env.PLUGGY_CLIENT_SECRET;
  delete process.env.PLUGGY_CLIENT_ID;
  delete process.env.PLUGGY_CLIENT_SECRET;
  try {
    return fn();
  } finally {
    if (savedId !== undefined) process.env.PLUGGY_CLIENT_ID = savedId;
    if (savedSecret !== undefined) process.env.PLUGGY_CLIENT_SECRET = savedSecret;
  }
}

/** Credenciais falsas só para os testes com mock do SDK (nunca de verdade). */
function withPluggyEnv<T>(fn: () => T): T {
  const savedId = process.env.PLUGGY_CLIENT_ID;
  const savedSecret = process.env.PLUGGY_CLIENT_SECRET;
  process.env.PLUGGY_CLIENT_ID = "test-client-id";
  process.env.PLUGGY_CLIENT_SECRET = "test-client-secret";
  try {
    return fn();
  } finally {
    if (savedId === undefined) delete process.env.PLUGGY_CLIENT_ID;
    else process.env.PLUGGY_CLIENT_ID = savedId;
    if (savedSecret === undefined) delete process.env.PLUGGY_CLIENT_SECRET;
    else process.env.PLUGGY_CLIENT_SECRET = savedSecret;
  }
}

/** Cadeia mínima do PostgREST para o upsert de pluggy_items. */
function fakeDbForUpsert(captured: Record<string, unknown>[]) {
  return {
    from: () => ({
      upsert: (row: Record<string, unknown>) => {
        captured.push(row);
        return {
          select: () => ({
            single: async () => ({ data: { id: "33333333-3333-4333-8333-333333333333" }, error: null }),
          }),
        };
      },
    }),
  };
}

test("sem JWT, a rota de connect token responde 401 (antes de qualquer rede)", async () => {
  const result = await runAudited("pluggy_connect_token", null, {}, {}, createPluggyConnectToken);
  assert.equal(result.status, 401);
  assert.match(String((result.json as { error?: string }).error ?? ""), /Authorization/);
});

test("sem as variáveis da Pluggy, o erro é claro e não chama o SDK", async () => {
  let called = false;
  const handler = makeCreatePluggyConnectToken(() => {
    called = true;
    return fakePluggyClient();
  });
  await assert.rejects(
    withPluggyEnvMissing(() => handler(fakeAuth(), {}, {})),
    /não configurada/
  );
  assert.equal(called, false);
});

test("com mock do SDK, o token usa o clientUserId do usuário autenticado (nunca do corpo)", async () => {
  let seen: { itemId?: string; options?: { clientUserId?: string } } = {};
  const handler = makeCreatePluggyConnectToken(() =>
    fakePluggyClient({
      createConnectToken: (async (itemId?: string, options?: { clientUserId?: string }) => {
        seen = { itemId, options };
        return { accessToken: "tok-abc" };
      }) as PluggyClient["createConnectToken"],
    })
  );
  // O corpo tenta impor outro usuário — tem que ser ignorado.
  const out = await withPluggyEnv(() => handler(fakeAuth(), { clientUserId: "outra-pessoa" }, {}));
  assert.deepEqual(out.result, { accessToken: "tok-abc" });
  assert.equal(seen.options?.clientUserId, USER_ID);
});

test("salvar item: usa o nome e o vencimento da Pluggy e faz upsert por (user_id, item_id)", async () => {
  const captured: Record<string, unknown>[] = [];
  const auth = fakeAuth();
  auth.db = fakeDbForUpsert(captured) as never;
  const handler = makeSavePluggyItem(() => fakePluggyClient());
  const out = await withPluggyEnv(() => handler(auth, { itemId: "item-1" }, {}));
  assert.equal((out.result as { ok?: boolean }).ok, true);
  assert.equal((out.result as { institutionName?: string }).institutionName, "Banco Teste");
  assert.equal((out.result as { consentExpiresAt?: string }).consentExpiresAt, "2027-12-11T12:00:00.000Z");
  assert.equal(captured.length, 1);
  assert.equal(captured[0].user_id, USER_ID);
  assert.equal(captured[0].household_id, HOUSEHOLD_ID);
  assert.equal(captured[0].item_id, "item-1");
  assert.equal(captured[0].institution_name, "Banco Teste");
  assert.equal(captured[0].status, "active");
});

test("salvar item: se a leitura da Pluggy falhar, grava sem nome/vencimento e não quebra", async () => {
  const captured: Record<string, unknown>[] = [];
  const auth = fakeAuth();
  auth.db = fakeDbForUpsert(captured) as never;
  const handler = makeSavePluggyItem(() =>
    fakePluggyClient({
      fetchItem: (async () => {
        throw new Error("Pluggy fora do ar");
      }) as PluggyClient["fetchItem"],
    })
  );
  const out = await withPluggyEnv(() => handler(auth, { itemId: "item-9" }, {}));
  assert.equal((out.result as { ok?: boolean }).ok, true);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].item_id, "item-9");
  assert.equal("institution_name" in captured[0], false);
  assert.equal("consent_expires_at" in captured[0], false);
});

test("salvar item sem itemId é rejeitado pela validação", async () => {
  const auth = fakeAuth();
  auth.db = fakeDbForUpsert([]) as never;
  await assert.rejects(makeSavePluggyItem(() => fakePluggyClient())(auth, {}, {}));
});

test("listar e remover itens usam só o user_id do usuário autenticado", async () => {
  const seen: string[] = [];
  const auth = fakeAuth();
  auth.db = {
    from: () => ({
      select: () => ({
        eq: () => ({
          order: async () => ({ data: [], error: null }),
        }),
      }),
      delete: () => ({
        eq: (col: string, val: string) => {
          seen.push(`${col}=${val}`);
          return {
            eq: (col2: string, val2: string) => {
              seen.push(`${col2}=${val2}`);
              return Promise.resolve({ error: null });
            },
          };
        },
      }),
    }),
  } as never;
  const listed = await listPluggyItems(auth, {}, {});
  assert.deepEqual((listed.result as { items?: unknown[] }).items, []);
  await deletePluggyItem(auth, { itemId: "item-1" }, {});
  assert.ok(seen.includes(`user_id=${USER_ID}`));
  assert.ok(seen.includes("item_id=item-1"));
});
