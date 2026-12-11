// Testes da sincronização Pluggy (v1.33.0, v2 + erro honesto na v1.33.1):
// mapeamento, dedupe, filtro de data, erro de autorização, aviso de
// vencimento, mensagem real de erro do SDK e resposta honesta da rota.
// Tudo puro e determinístico: nenhum teste chama a Pluggy, o Supabase, o
// Telegram ou a rede — o SDK e o fetch são mockados, e o "banco" é um
// stub de rpc(). Roda com: npm test (no telegram-bot).
import assert from "node:assert/strict";
import test from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { PluggyClient } from "pluggy-sdk";
import {
  mapPluggyCategory,
  mapPluggyTransaction,
  runPluggySync,
  pluggyErrorMessage,
  pluggySyncResponse,
  PLUGGY_SYNC_FROM,
} from "../../src/lib/server/pluggySync.js";
import type { PluggySyncItemResult, PluggySyncSummary } from "../../src/lib/server/pluggySync.js";

const ITEM_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const USER_ID = "11111111-1111-4111-8111-111111111111";
const HOUSEHOLD_ID = "22222222-2222-4222-8222-222222222222";

// --- Mapeamento de categoria -------------------------------------------------

test("mapPluggyCategory: folhas conhecidas mapeiam para a lista fixa", () => {
  assert.equal(mapPluggyCategory("Salary", "receita"), "Salário");
  assert.equal(mapPluggyCategory("Entrepreneurial activities", "receita"), "Freelance");
  assert.equal(mapPluggyCategory("Rent", "despesa"), "Moradia");
  assert.equal(mapPluggyCategory("Groceries", "despesa"), "Alimentação");
  assert.equal(mapPluggyCategory("Gas stations", "despesa"), "Transporte");
  assert.equal(mapPluggyCategory("Pharmacy", "despesa"), "Saúde");
  assert.equal(mapPluggyCategory("University", "despesa"), "Educação");
  assert.equal(mapPluggyCategory("Clothing", "despesa"), "Cuidados pessoais e vestuário");
  assert.equal(mapPluggyCategory("Cinema, theater and concerts", "despesa"), "Lazer e entretenimento");
  assert.equal(mapPluggyCategory("Internet", "despesa"), "Tecnologia e assinaturas");
  assert.equal(mapPluggyCategory("Income taxes", "despesa"), "Impostos e taxas");
  assert.equal(mapPluggyCategory("Loans", "despesa"), "Dívidas e financiamentos");
});

test("mapPluggyCategory: sem mapeamento ou nulo cai no fallback por tipo", () => {
  assert.equal(mapPluggyCategory("Categoria Que Não Existe", "despesa"), "Diversos");
  assert.equal(mapPluggyCategory("Categoria Que Não Existe", "receita"), "Outros");
  assert.equal(mapPluggyCategory(null, "despesa"), "Diversos");
  assert.equal(mapPluggyCategory(null, "receita"), "Outros");
  assert.equal(mapPluggyCategory(undefined, "despesa"), "Diversos");
});

test("mapPluggyCategory: ignora maiúsculas/minúsculas e categoria do tipo errado", () => {
  assert.equal(mapPluggyCategory("SALARY", "receita"), "Salário");
  assert.equal(mapPluggyCategory("  Rent  ", "despesa"), "Moradia");
  // "Salary" numa despesa não vira "Salário": cai no fallback.
  assert.equal(mapPluggyCategory("Salary", "despesa"), "Diversos");
  assert.equal(mapPluggyCategory("Rent", "receita"), "Outros");
});

// --- Mapeamento da transação -------------------------------------------------

function baseTx(overrides: Record<string, unknown> = {}) {
  return {
    id: "tx-1",
    date: new Date("2026-12-15T00:00:00.000Z"),
    description: "Supermercado Exemplo",
    type: "DEBIT",
    amount: -150.5,
    category: "Groceries",
    ...overrides,
  } as never;
}

test("mapPluggyTransaction: DEBIT com valor negativo vira despesa positiva", () => {
  const mapped = mapPluggyTransaction(baseTx());
  assert.ok(mapped);
  assert.equal(mapped.type, "despesa");
  assert.equal(mapped.amount, 150.5);
  assert.equal(mapped.category, "Alimentação");
  assert.equal(mapped.date, "2026-12-15");
  assert.equal(mapped.externalId, "tx-1");
});

test("mapPluggyTransaction: CREDIT vira receita", () => {
  const mapped = mapPluggyTransaction(
    baseTx({ type: "CREDIT", amount: 4800, category: "Salary", description: "Salário Dez" })
  );
  assert.ok(mapped);
  assert.equal(mapped.type, "receita");
  assert.equal(mapped.amount, 4800);
  assert.equal(mapped.category, "Salário");
});

test("mapPluggyTransaction: sem type, vale o sinal do valor", () => {
  const debit = mapPluggyTransaction(baseTx({ type: undefined, amount: -10 }));
  assert.ok(debit);
  assert.equal(debit.type, "despesa");
  assert.equal(debit.amount, 10);
  const credit = mapPluggyTransaction(baseTx({ type: undefined, amount: 10 }));
  assert.ok(credit);
  assert.equal(credit.type, "receita");
});

test("mapPluggyTransaction: ignora valor zero e data anterior ao corte", () => {
  assert.equal(mapPluggyTransaction(baseTx({ amount: 0 })), null);
  assert.equal(
    mapPluggyTransaction(baseTx({ date: new Date("2026-12-10T00:00:00.000Z") })),
    null
  );
  // O próprio dia do corte entra.
  assert.ok(
    mapPluggyTransaction(baseTx({ date: new Date(`${PLUGGY_SYNC_FROM}T00:00:00.000Z`) }))
  );
});

test("mapPluggyTransaction: categoria nula cai no fallback e descrição vazia ganha padrão", () => {
  const mapped = mapPluggyTransaction(baseTx({ category: null, description: "   " }));
  assert.ok(mapped);
  assert.equal(mapped.category, "Diversos");
  assert.equal(mapped.description, "Lançamento Pluggy");
});

// --- Motor da sincronização (SDK + rpc mockados) ------------------------------

type RpcCall = { fn: string; args: Record<string, unknown> };

function fakeDb(handlers: Record<string, (args: Record<string, unknown>) => unknown>) {
  const calls: RpcCall[] = [];
  const db = {
    calls,
    rpc: async (fn: string, args: Record<string, unknown>) => {
      calls.push({ fn, args });
      const handler = handlers[fn];
      if (!handler) throw new Error(`rpc não mockado: ${fn}`);
      // await: handlers podem ser assíncronos (ex.: atraso simulado
      // no teste de volume da v1.34.0).
      return { data: await handler(args), error: null };
    },
  };
  return { db: db as unknown as SupabaseClient, calls };
}

function pluggyItemRow(overrides: Record<string, unknown> = {}) {
  return {
    id: ITEM_ID,
    user_id: USER_ID,
    household_id: HOUSEHOLD_ID,
    item_id: "pluggy-item-1",
    institution_name: "MeuPluggy",
    status: "active",
    consent_expires_at: "2027-12-11T18:20:41.836Z",
    chat_id: 777583017,
    ...overrides,
  };
}

function fakePluggyClient(overrides: Partial<PluggyClient> = {}): PluggyClient {
  return {
    fetchItem: async (id: string) => ({
      id,
      connector: { name: "MeuPluggy" },
      status: "UPDATED",
      statusDetail: null,
      error: null,
      executionStatus: "SUCCESS",
      consentExpiresAt: new Date("2027-12-11T18:20:41.836Z"),
    }),
    fetchAccounts: async () => ({
      results: [
        {
          id: "acc-1",
          itemId: "pluggy-item-1",
          type: "BANK",
          subtype: "CHECKING_ACCOUNT",
          name: "Conta Corrente",
          balance: 1234.56,
          currencyCode: "BRL",
        },
      ],
      page: 1,
      total: 1,
      totalPages: 1,
    }),
    fetchAllTransactions: async () => [],
    fetchTransactions: async () => {
      throw new Error("fetchTransactions legado não deve ser chamado (v1.33.1 usa o v2)");
    },
    ...overrides,
  } as unknown as PluggyClient;
}

function withPluggyEnv<T>(fn: () => Promise<T>): Promise<T> {
  const savedId = process.env.PLUGGY_CLIENT_ID;
  const savedSecret = process.env.PLUGGY_CLIENT_SECRET;
  process.env.PLUGGY_CLIENT_ID = "test-client-id";
  process.env.PLUGGY_CLIENT_SECRET = "test-client-secret";
  return fn().finally(() => {
    if (savedId === undefined) delete process.env.PLUGGY_CLIENT_ID;
    else process.env.PLUGGY_CLIENT_ID = savedId;
    if (savedSecret === undefined) delete process.env.PLUGGY_CLIENT_SECRET;
    else process.env.PLUGGY_CLIENT_SECRET = savedSecret;
  });
}

test("runPluggySync: importa novas, conta existentes, ignora antigas e audita só contagens", async () => {
  await withPluggyEnv(async () => {
    const inserted = new Set<string>();
    const { db, calls } = fakeDb({
      get_active_pluggy_items: () => [pluggyItemRow()],
      upsert_pluggy_account: () => "acc-row-uuid",
      insert_pluggy_transaction: (args) => {
        // Simula o dedupe: a segunda vez do mesmo external_id não insere.
        const key = String(args.p_external_id);
        if (inserted.has(key)) return false;
        inserted.add(key);
        return true;
      },
      mark_pluggy_item_synced: () => null,
      mark_pluggy_item_error: () => null,
      log_pluggy_sync: () => null,
    });
    const client = fakePluggyClient({
      fetchAllTransactions: async () => [
        baseTx({ id: "tx-new", date: new Date("2026-12-15T00:00:00.000Z") }),
        baseTx({ id: "tx-new", date: new Date("2026-12-16T00:00:00.000Z") }),
        baseTx({ id: "tx-old", date: new Date("2026-12-10T00:00:00.000Z") }),
        baseTx({ id: "tx-zero", amount: 0 }),
      ],
    });
    const summary = await runPluggySync({
      db,
      createClient: () => client,
      now: new Date("2026-12-20T12:00:00.000Z"),
    });
    assert.equal(summary.imported, 1);
    assert.equal(summary.existing, 1);
    assert.equal(summary.skipped, 2);
    assert.equal(summary.accounts, 1);
    assert.equal(summary.items[0]?.status, "ok");
    // A auditoria tem item_id e contagens — e nada de descrições/valores.
    const audit = calls.find((c) => c.fn === "log_pluggy_sync");
    assert.ok(audit, "log_pluggy_sync deveria ter sido chamado");
    assert.equal(audit.args.p_imported, 1);
    assert.equal(audit.args.p_existing, 1);
    assert.equal(audit.args.p_skipped, 2);
    const auditJson = JSON.stringify(calls.filter((c) => c.fn === "log_pluggy_sync"));
    assert.ok(!auditJson.includes("Supermercado"), "auditoria não pode ter descrição");
    assert.ok(!auditJson.includes("150.5"), "auditoria não pode ter valor");
    // O insert recebeu os dados mapeados (tipo/categoria/data/valor positivo).
    const insert = calls.find((c) => c.fn === "insert_pluggy_transaction");
    assert.ok(insert);
    assert.equal(insert.args.p_type, "despesa");
    assert.equal(insert.args.p_category, "Alimentação");
    assert.equal(insert.args.p_date, "2026-12-15");
    assert.equal(insert.args.p_amount, 150.5);
  });
});

test("runPluggySync: item com LOGIN_ERROR é marcado com erro e os demais continuam", async () => {
  await withPluggyEnv(async () => {
    const { db, calls } = fakeDb({
      get_active_pluggy_items: () => [
        pluggyItemRow({ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", item_id: "pluggy-bad" }),
        pluggyItemRow({ id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", item_id: "pluggy-good" }),
      ],
      upsert_pluggy_account: () => "acc-row-uuid",
      insert_pluggy_transaction: () => true,
      mark_pluggy_item_synced: () => null,
      mark_pluggy_item_error: () => null,
      log_pluggy_sync: () => null,
    });
    const client = fakePluggyClient({
      fetchItem: async (id: string) =>
        id === "pluggy-bad"
          ? {
              id,
              connector: { name: "MeuPluggy" },
              status: "LOGIN_ERROR",
              statusDetail: null,
              error: { code: "USER_AUTHORIZATION_EXPIRED", message: "expired" },
              executionStatus: "USER_AUTHORIZATION_EXPIRED",
              consentExpiresAt: new Date("2026-12-01T00:00:00.000Z"),
            }
          : {
              id,
              connector: { name: "MeuPluggy" },
              status: "UPDATED",
              statusDetail: null,
              error: null,
              executionStatus: "SUCCESS",
              consentExpiresAt: new Date("2027-12-11T00:00:00.000Z"),
            },
    });
    const summary = await runPluggySync({
      db,
      createClient: () => client,
      now: new Date("2026-12-20T12:00:00.000Z"),
    });
    assert.equal(summary.items.length, 2);
    assert.equal(summary.items[0]?.status, "error");
    assert.equal(summary.items[1]?.status, "ok");
    assert.ok(
      calls.some(
        (c) => c.fn === "mark_pluggy_item_error" && c.args.p_item_id === "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
      ),
      "item com erro de autorização deve ser marcado como error"
    );
    assert.ok(
      calls.some((c) => c.fn === "mark_pluggy_item_synced"),
      "o item bom deve ser marcado como sincronizado"
    );
  });
});

test("runPluggySync: usa fetchAllTransactions (v2) com dateFrom 2026-12-11 e nunca o legado", async () => {
  await withPluggyEnv(async () => {
    const { db } = fakeDb({
      get_active_pluggy_items: () => [pluggyItemRow()],
      upsert_pluggy_account: () => "acc-row-uuid",
      insert_pluggy_transaction: () => true,
      mark_pluggy_item_synced: () => null,
      mark_pluggy_item_error: () => null,
      log_pluggy_sync: () => null,
    });
    const seen: { accountId: string; options: unknown }[] = [];
    const client = fakePluggyClient({
      fetchAllTransactions: async (accountId: string, options?: { dateFrom?: string }) => {
        seen.push({ accountId, options });
        return [baseTx({ id: "tx-v2-1" }), baseTx({ id: "tx-v2-2" })];
      },
    });
    const summary = await runPluggySync({
      db,
      createClient: () => client,
      now: new Date("2026-12-20T12:00:00.000Z"),
    });
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.accountId, "acc-1");
    assert.equal((seen[0]?.options as { dateFrom?: string }).dateFrom, "2026-12-11");
    assert.equal((seen[0]?.options as { dateFrom?: string }).dateFrom, PLUGGY_SYNC_FROM);
    assert.equal(summary.imported, 2);
    assert.equal(summary.items[0]?.status, "ok");
  });
});

test("runPluggySync: SDK rejeitando com objeto simples preserva a mensagem real (nunca 'Erro interno.')", async () => {
  await withPluggyEnv(async () => {
    const { db, calls } = fakeDb({
      get_active_pluggy_items: () => [pluggyItemRow()],
      upsert_pluggy_account: () => "acc-row-uuid",
      insert_pluggy_transaction: () => true,
      mark_pluggy_item_synced: () => null,
      mark_pluggy_item_error: () => null,
      log_pluggy_sync: () => null,
    });
    // O formato que o SDK devolve quando a API recusa: corpo do erro,
    // objeto simples — foi o caso do 410 ENDPOINT_DEPRECATED da v1.33.0.
    const client = fakePluggyClient({
      fetchAllTransactions: async () => {
        throw {
          code: "ENDPOINT_DEPRECATED",
          codeDescription:
            "This endpoint is deprecated. Use GET /v2/transactions with cursor pagination instead.",
        };
      },
    });
    const summary = await runPluggySync({
      db,
      createClient: () => client,
      now: new Date("2026-12-20T12:00:00.000Z"),
    });
    assert.equal(summary.items[0]?.status, "error");
    const message = summary.items[0]?.error ?? "";
    assert.ok(message.includes("ENDPOINT_DEPRECATED"), `mensagem devia ter o código: ${message}`);
    assert.ok(message.includes("deprecated"), `mensagem devia ter o detalhe: ${message}`);
    assert.ok(!message.includes("Erro interno"), `não pode ser genérico: ${message}`);
    // A auditoria registra o erro real — é o que permite diagnosticar.
    const audit = calls.find((c) => c.fn === "log_pluggy_sync");
    assert.ok(audit, "log_pluggy_sync deveria ter sido chamado");
    assert.ok(
      String(audit.args.p_error ?? "").includes("ENDPOINT_DEPRECATED"),
      "auditoria devia ter o erro real"
    );
  });
});

test("pluggyErrorMessage: Error, string, objeto com message e objeto vazio", () => {
  assert.equal(pluggyErrorMessage(new Error("Falha de rede")), "Falha de rede");
  assert.equal(pluggyErrorMessage("texto solto"), "texto solto");
  assert.equal(
    pluggyErrorMessage({ code: "SOME_CODE", message: "Algo deu errado" }),
    "Pluggy (SOME_CODE): Algo deu errado"
  );
  assert.equal(
    pluggyErrorMessage({ status: 410, code: "ENDPOINT_DEPRECATED", codeDescription: "Use o v2." }),
    "Pluggy (ENDPOINT_DEPRECATED 410): Use o v2."
  );
  // Sem nenhuma informação, aí sim o genérico.
  assert.equal(pluggyErrorMessage({}), "Erro interno.");
  assert.equal(pluggyErrorMessage(undefined), "Erro interno.");
  assert.equal(pluggyErrorMessage(null), "Erro interno.");
});

function summaryWithItems(items: PluggySyncItemResult[]): PluggySyncSummary {
  return {
    items,
    imported: items.reduce((n, i) => n + i.imported, 0),
    existing: items.reduce((n, i) => n + i.existing, 0),
    skipped: items.reduce((n, i) => n + i.skipped, 0),
    accounts: items.reduce((n, i) => n + i.accounts, 0),
    warnings: 0,
  };
}

function syncItemResult(overrides: Partial<PluggySyncItemResult> = {}): PluggySyncItemResult {
  return {
    itemId: ITEM_ID,
    pluggyItemId: "pluggy-item-1",
    institutionName: "MeuPluggy",
    imported: 2,
    existing: 1,
    skipped: 0,
    accounts: 1,
    status: "ok",
    consentExpiresAt: "2027-12-11T18:20:41.836Z",
    warningSent: false,
    ...overrides,
  };
}

test("pluggySyncResponse: ok quando tudo passou, falha com a mensagem quando um item tem erro", () => {
  const ok = pluggySyncResponse(summaryWithItems([syncItemResult()]));
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ok, true);
  assert.equal(ok.body.imported, 2);

  const failed = pluggySyncResponse(
    summaryWithItems([
      syncItemResult(),
      syncItemResult({
        itemId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        pluggyItemId: "pluggy-item-2",
        status: "error",
        error: "Pluggy (ENDPOINT_DEPRECATED): This endpoint is deprecated.",
        imported: 0,
      }),
    ])
  );
  assert.equal(failed.status, 502);
  assert.equal(failed.body.ok, false);
  assert.ok(
    String(failed.body.error).includes("ENDPOINT_DEPRECATED"),
    "a resposta devia carregar a mensagem do item"
  );
  assert.ok(
    String(failed.body.error).includes("MeuPluggy"),
    "a resposta devia dizer qual instituição falhou"
  );
  // Os itens continuam na resposta para a Conta exibir o detalhe.
  assert.equal((failed.body.items as PluggySyncItemResult[]).length, 2);
});

test("runPluggySync: aviso de vencimento só quando faltam menos de 30 dias e há chat", async () => {
  await withPluggyEnv(async () => {
    const fetchCalls: unknown[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: unknown, init: unknown) => {
      fetchCalls.push({ url, init });
      return { ok: true } as Response;
    }) as typeof fetch;
    try {
      // Vence em 10 dias: avisa.
      const { db } = fakeDb({
        get_active_pluggy_items: () => [
          pluggyItemRow({ consent_expires_at: "2026-12-30T00:00:00.000Z" }),
        ],
        upsert_pluggy_account: () => "acc-row-uuid",
        insert_pluggy_transaction: () => true,
        mark_pluggy_item_synced: () => null,
        mark_pluggy_item_error: () => null,
        log_pluggy_sync: () => null,
      });
      const client = fakePluggyClient({
        fetchItem: async (id: string) => ({
          id,
          connector: { name: "MeuPluggy" },
          status: "UPDATED",
          statusDetail: null,
          error: null,
          executionStatus: "SUCCESS",
          consentExpiresAt: new Date("2026-12-30T00:00:00.000Z"),
        }),
      });
      const summary = await runPluggySync({
        db,
        createClient: () => client,
        telegramBotToken: "bot-token-teste",
        now: new Date("2026-12-20T12:00:00.000Z"),
      });
      assert.equal(summary.warnings, 1);
      assert.equal(fetchCalls.length, 1);
      const body = JSON.parse(
        String((fetchCalls[0] as { init: { body: string } }).init.body)
      ) as { chat_id: number; text: string };
      assert.equal(body.chat_id, 777583017);
      assert.ok(body.text.includes("vence em"), "texto do aviso fala do vencimento");
      assert.ok(!body.text.includes("150"), "aviso não tem valores de transação");

      // Vence em 2027 (longe): não avisa.
      fetchCalls.length = 0;
      const { db: db2 } = fakeDb({
        get_active_pluggy_items: () => [pluggyItemRow()],
        upsert_pluggy_account: () => "acc-row-uuid",
        insert_pluggy_transaction: () => true,
        mark_pluggy_item_synced: () => null,
        mark_pluggy_item_error: () => null,
        log_pluggy_sync: () => null,
      });
      const summary2 = await runPluggySync({
        db: db2,
        createClient: () => fakePluggyClient(),
        telegramBotToken: "bot-token-teste",
        now: new Date("2026-12-20T12:00:00.000Z"),
      });
      assert.equal(summary2.warnings, 0);
      assert.equal(fetchCalls.length, 0);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

test("runPluggySync: sem credenciais falha fechado antes de chamar o SDK", async () => {  const savedId = process.env.PLUGGY_CLIENT_ID;
  const savedSecret = process.env.PLUGGY_CLIENT_SECRET;
  delete process.env.PLUGGY_CLIENT_ID;
  delete process.env.PLUGGY_CLIENT_SECRET;
  try {
    let factoryCalled = false;
    const { db } = fakeDb({ get_active_pluggy_items: () => [] });
    await assert.rejects(
      runPluggySync({
        db,
        createClient: () => {
          factoryCalled = true;
          return fakePluggyClient();
        },
      }),
      /não configurada/
    );
    assert.equal(factoryCalled, false);
  } finally {
    if (savedId !== undefined) process.env.PLUGGY_CLIENT_ID = savedId;
    if (savedSecret !== undefined) process.env.PLUGGY_CLIENT_SECRET = savedSecret;
  }
});

test("runPluggySync: userIdFilter sincroniza só os itens do usuário", async () => {
  await withPluggyEnv(async () => {
    const { db, calls } = fakeDb({
      get_active_pluggy_items: () => [
        pluggyItemRow({ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", user_id: USER_ID }),
        pluggyItemRow({
          id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          user_id: "99999999-9999-4999-8999-999999999999",
          item_id: "pluggy-other-user",
        }),
      ],
      upsert_pluggy_account: () => "acc-row-uuid",
      insert_pluggy_transaction: () => true,
      mark_pluggy_item_synced: () => null,
      mark_pluggy_item_error: () => null,
      log_pluggy_sync: () => null,
    });
    const summary = await runPluggySync({
      db,
      createClient: () => fakePluggyClient(),
      userIdFilter: USER_ID,
      now: new Date("2026-12-20T12:00:00.000Z"),
    });
    assert.equal(summary.items.length, 1);
    assert.equal(summary.items[0]?.pluggyItemId, "pluggy-item-1");
    assert.ok(!calls.some((c) => c.fn === "mark_pluggy_item_synced" && c.args.p_item_id === "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"));
  });
});

// --- Backfill 12 meses + saldo inicial (v1.34.0) ------------------------------

function backfillClient(
  txByAccount: Record<string, ReturnType<typeof baseTx>[]>
): {
  client: PluggyClient;
  seen: { accountId: string; options: unknown }[];
} {
  const seen: { accountId: string; options: unknown }[] = [];
  const client = fakePluggyClient({
    fetchAccounts: async () => ({
      results: [
        {
          id: "acc-1",
          itemId: "pluggy-item-1",
          type: "BANK",
          subtype: "CHECKING_ACCOUNT",
          name: "Conta Corrente",
          balance: 1234.56,
          currencyCode: "BRL",
        },
        {
          id: "acc-2",
          itemId: "pluggy-item-1",
          type: "CREDIT",
          subtype: "CREDIT_CARD",
          name: "Cartão",
          balance: 3936.77,
          currencyCode: "BRL",
        },
      ],
      page: 1,
      total: 2,
      totalPages: 1,
    }),
    fetchAllTransactions: async (accountId: string, options?: { dateFrom?: string }) => {
      seen.push({ accountId, options });
      return txByAccount[accountId] ?? [];
    },
  });
  return { client, seen };
}

test("runPluggySync backfill: dateFrom 2025-12-11, dedupe dos 25, fatura pulada e abertura criada", async () => {
  await withPluggyEnv(async () => {
    // 25 lançamentos já importados (dedupe: o insert devolve false).
    const inserted = new Set<string>(
      Array.from({ length: 25 }, (_, i) => `tx-old-${i + 1}`)
    );
    const { db, calls } = fakeDb({
      get_active_pluggy_items: () => [pluggyItemRow()],
      upsert_pluggy_account: () => "acc-row-uuid",
      insert_pluggy_transaction: (args) => {
        const key = String(args.p_external_id);
        if (inserted.has(key)) return false;
        inserted.add(key);
        return true;
      },
      mark_pluggy_item_synced: () => null,
      mark_pluggy_item_error: () => null,
      log_pluggy_sync: () => null,
    });
    const oldTxs = Array.from({ length: 25 }, (_, i) =>
      baseTx({
        id: `tx-old-${i + 1}`,
        date: new Date(`2026-${String((i % 11) + 1).padStart(2, "0")}-15T00:00:00.000Z`),
        amount: -10,
        description: `Gasto antigo ${i + 1}`,
      })
    );
    const { client, seen } = backfillClient({
      "acc-1": [
        ...oldTxs,
        baseTx({ id: "tx-new-1", date: new Date("2026-01-15T00:00:00.000Z"), amount: -20 }),
        baseTx({ id: "tx-new-2", date: new Date("2026-03-10T00:00:00.000Z"), amount: -20 }),
        baseTx({ id: "tx-new-3", date: new Date("2026-06-20T00:00:00.000Z"), amount: -20 }),
        // Antes da janela do backfill: ignorado.
        baseTx({ id: "tx-pre", date: new Date("2025-12-10T00:00:00.000Z"), amount: -99 }),
        baseTx({ id: "tx-zero", amount: 0 }),
        // Pagamento de fatura: pula (não conta duas vezes).
        baseTx({
          id: "tx-fatura",
          date: new Date("2026-11-05T00:00:00.000Z"),
          amount: -500,
          description: "Pagamento de fatura",
          category: "credit card payment",
        }),
      ],
      "acc-2": [
        baseTx({ id: "tx-today", date: new Date("2026-12-11T00:00:00.000Z"), amount: -3.9 }),
        // Parcelas futuras entram (data > hoje) mas não entram na soma da abertura.
        baseTx({ id: "tx-fut-1", date: new Date("2027-01-15T00:00:00.000Z"), amount: -100 }),
        baseTx({ id: "tx-fut-2", date: new Date("2027-02-15T00:00:00.000Z"), amount: -100 }),
      ],
    });
    const summary = await runPluggySync({
      db,
      createClient: () => client,
      backfill: true,
      now: new Date("2026-12-11T12:00:00.000Z"),
    });
    // dateFrom 12 meses atrás, nas duas contas.
    assert.equal(seen.length, 2);
    for (const s of seen) {
      assert.equal((s.options as { dateFrom?: string }).dateFrom, "2025-12-11");
    }
    // 6 novos (3 antigos + 1 de hoje + 2 futuros), 25 já existiam,
    // 3 ignorados (pré-janela, zero, fatura).
    assert.equal(summary.imported, 6);
    assert.equal(summary.existing, 25);
    assert.equal(summary.skipped, 3);
    assert.equal(summary.accounts, 2);
    assert.equal(summary.items[0]?.status, "ok");
    // A fatura não foi inserida.
    assert.ok(
      !calls.some(
        (c) => c.fn === "insert_pluggy_transaction" && c.args.p_external_id === "tx-fatura"
      ),
      "pagamento de fatura não pode ser inserido"
    );
    // Abertura: 1234,56 − (−250 − 60 − 3,90) = 1548,46, receita.
    assert.equal(summary.items[0]?.openingCreated, true);
    const opening = calls.find(
      (c) =>
        c.fn === "insert_pluggy_transaction" &&
        c.args.p_external_id === "opening-balance-pluggy-item-1"
    );
    assert.ok(opening, "a abertura deveria ter sido inserida");
    assert.equal(opening.args.p_type, "receita");
    assert.equal(opening.args.p_amount, 1548.46);
    assert.equal(opening.args.p_category, "Outros");
    assert.equal(opening.args.p_date, "2025-12-10");
    assert.equal(opening.args.p_description, "Saldo inicial — sincronização com o banco");

    // Segunda execução: nada novo, abertura NÃO recriada nem recalculada.
    const summary2 = await runPluggySync({
      db,
      createClient: () => client,
      backfill: true,
      now: new Date("2026-12-11T12:00:00.000Z"),
    });
    assert.equal(summary2.imported, 0);
    assert.equal(summary2.existing, 31);
    assert.equal(summary2.skipped, 3);
    assert.equal(summary2.items[0]?.openingCreated, false);
    const openingCalls = calls.filter(
      (c) =>
        c.fn === "insert_pluggy_transaction" &&
        c.args.p_external_id === "opening-balance-pluggy-item-1"
    );
    assert.equal(openingCalls.length, 2, "a abertura só é tentada de novo pelo dedupe");
  });
});

test("runPluggySync backfill: abertura negativa vira despesa em Diversos", async () => {
  await withPluggyEnv(async () => {
    const { db, calls } = fakeDb({
      get_active_pluggy_items: () => [pluggyItemRow()],
      upsert_pluggy_account: () => "acc-row-uuid",
      insert_pluggy_transaction: () => true,
      mark_pluggy_item_synced: () => null,
      mark_pluggy_item_error: () => null,
      log_pluggy_sync: () => null,
    });
    // Conta corrente com R$ 100 e R$ 500 de receita importada no ano:
    // abertura = 100 − 500 = −400 → despesa de R$ 400 (antes da janela
    // o saldo era negativo — a conta estava no vermelho).
    const client = fakePluggyClient({
      fetchAccounts: async () => ({
        results: [
          {
            id: "acc-1",
            itemId: "pluggy-item-1",
            type: "BANK",
            subtype: "CHECKING_ACCOUNT",
            name: "Conta Corrente",
            balance: 100,
            currencyCode: "BRL",
          },
        ],
        page: 1,
        total: 1,
        totalPages: 1,
      }),
      fetchAllTransactions: async () => [
        baseTx({
          id: "tx-receita",
          date: new Date("2026-06-01T00:00:00.000Z"),
          type: "CREDIT",
          amount: 500,
          category: "Salary",
          description: "Salário",
        }),
      ],
    });
    const summary = await runPluggySync({
      db,
      createClient: () => client,
      backfill: true,
      now: new Date("2026-12-11T12:00:00.000Z"),
    });
    assert.equal(summary.items[0]?.openingCreated, true);
    const opening = calls.find(
      (c) =>
        c.fn === "insert_pluggy_transaction" &&
        c.args.p_external_id === "opening-balance-pluggy-item-1"
    );
    assert.ok(opening);
    assert.equal(opening.args.p_type, "despesa");
    assert.equal(opening.args.p_amount, 400);
    assert.equal(opening.args.p_category, "Diversos");
  });
});

test("runPluggySync backfill com erro não cria abertura", async () => {
  await withPluggyEnv(async () => {
    const { db, calls } = fakeDb({
      get_active_pluggy_items: () => [pluggyItemRow()],
      upsert_pluggy_account: () => "acc-row-uuid",
      insert_pluggy_transaction: () => true,
      mark_pluggy_item_synced: () => null,
      mark_pluggy_item_error: () => null,
      log_pluggy_sync: () => null,
    });
    const client = fakePluggyClient({
      fetchAllTransactions: async () => {
        throw { code: "SOME_ERROR", message: "Pluggy fora do ar" };
      },
    });
    const summary = await runPluggySync({
      db,
      createClient: () => client,
      backfill: true,
      now: new Date("2026-12-11T12:00:00.000Z"),
    });
    assert.equal(summary.items[0]?.status, "error");
    assert.equal(summary.items[0]?.openingCreated, false);
    assert.ok(
      !calls.some(
        (c) =>
          c.fn === "insert_pluggy_transaction" &&
          String(c.args.p_external_id ?? "").startsWith("opening-balance-")
      ),
      "backfill com erro não pode criar abertura"
    );
  });
});

test("runPluggySync: pagamento de fatura também é pulado no sync normal", async () => {
  await withPluggyEnv(async () => {
    const { db, calls } = fakeDb({
      get_active_pluggy_items: () => [pluggyItemRow()],
      upsert_pluggy_account: () => "acc-row-uuid",
      insert_pluggy_transaction: () => true,
      mark_pluggy_item_synced: () => null,
      mark_pluggy_item_error: () => null,
      log_pluggy_sync: () => null,
    });
    const client = fakePluggyClient({
      fetchAllTransactions: async () => [
        baseTx({
          id: "tx-fatura",
          date: new Date("2026-12-15T00:00:00.000Z"),
          amount: -500,
          description: "Pagamento de fatura",
          category: "credit card payment",
        }),
        baseTx({ id: "tx-ok", date: new Date("2026-12-15T00:00:00.000Z"), amount: -50 }),
      ],
    });
    const summary = await runPluggySync({
      db,
      createClient: () => client,
      now: new Date("2026-12-20T12:00:00.000Z"),
    });
    assert.equal(summary.imported, 1);
    assert.equal(summary.skipped, 1);
    assert.equal(summary.items[0]?.openingCreated, false);
    assert.ok(
      !calls.some(
        (c) => c.fn === "insert_pluggy_transaction" && c.args.p_external_id === "tx-fatura"
      )
    );
  });
});

test("runPluggySync: sync normal usa janela móvel de 30 dias e mantém o corte 2026-12-11", async () => {
  await withPluggyEnv(async () => {
    const { db } = fakeDb({
      get_active_pluggy_items: () => [pluggyItemRow()],
      upsert_pluggy_account: () => "acc-row-uuid",
      insert_pluggy_transaction: () => true,
      mark_pluggy_item_synced: () => null,
      mark_pluggy_item_error: () => null,
      log_pluggy_sync: () => null,
    });
    const seen: { accountId: string; options: unknown }[] = [];
    const client = fakePluggyClient({
      fetchAllTransactions: async (accountId: string, options?: { dateFrom?: string }) => {
        seen.push({ accountId, options });
        return [
          // Antes do corte: ignorado mesmo dentro da janela pedida.
          baseTx({ id: "tx-antes", date: new Date("2026-12-05T00:00:00.000Z"), amount: -10 }),
          baseTx({ id: "tx-novo", date: new Date("2027-02-10T00:00:00.000Z"), amount: -10 }),
        ];
      },
    });
    const summary = await runPluggySync({
      db,
      createClient: () => client,
      now: new Date("2027-02-15T12:00:00.000Z"),
    });
    assert.equal(seen.length, 1);
    assert.equal((seen[0]?.options as { dateFrom?: string }).dateFrom, "2027-01-16");
    assert.equal(summary.imported, 1);
    assert.equal(summary.skipped, 1);
  });
});

test("runPluggySync backfill: volume de ~1500 transações cabe com concorrência limitada", async () => {
  await withPluggyEnv(async () => {
    const TOTAL = 1500;
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    let active = 0;
    let maxActive = 0;
    const inserted = new Set<string>();
    const { db, calls } = fakeDb({
      get_active_pluggy_items: () => [pluggyItemRow()],
      upsert_pluggy_account: () => "acc-row-uuid",
      insert_pluggy_transaction: async (args) => {
        active += 1;
        if (active > maxActive) maxActive = active;
        await sleep(2);
        active -= 1;
        const key = String(args.p_external_id);
        if (inserted.has(key)) return false;
        inserted.add(key);
        return true;
      },
      mark_pluggy_item_synced: () => null,
      mark_pluggy_item_error: () => null,
      log_pluggy_sync: () => null,
    });
    const txs = Array.from({ length: TOTAL }, (_, i) => {
      const d = new Date("2025-12-11T00:00:00.000Z");
      d.setUTCDate(d.getUTCDate() + (i % 365));
      return baseTx({
        id: `tx-v-${i}`,
        date: d,
        amount: -(10 + (i % 90)),
        description: `Gasto volume ${i}`,
      });
    });
    const client = fakePluggyClient({
      fetchAllTransactions: async () => txs,
    });
    const started = Date.now();
    const summary = await runPluggySync({
      db,
      createClient: () => client,
      backfill: true,
      now: new Date("2026-12-11T12:00:00.000Z"),
    });
    const elapsedMs = Date.now() - started;
    assert.equal(summary.items[0]?.status, "ok");
    assert.equal(summary.imported, TOTAL);
    assert.equal(summary.existing, 0);
    assert.equal(summary.skipped, 0);
    assert.ok(maxActive > 1, `inserções deveriam rodar em paralelo (maxActive=${maxActive})`);
    assert.ok(maxActive <= 10, `concorrência limitada a 10 (maxActive=${maxActive})`);
    // 150 lotes × ~2ms ≈ 0,3s com paralelismo; em sequência seriam
    // 1500 × 2ms = 3s. Folga grande para o limite de 60s da rota.
    assert.ok(elapsedMs < 5000, `backfill de volume levou ${elapsedMs}ms`);
    // Abertura: 1234,56 − (−80850) = 82084,56.
    assert.equal(summary.items[0]?.openingCreated, true);
    const opening = calls.find(
      (c) =>
        c.fn === "insert_pluggy_transaction" &&
        c.args.p_external_id === "opening-balance-pluggy-item-1"
    );
    assert.ok(opening);
    assert.equal(opening.args.p_amount, 82084.56);
  });
});
