// Testes da v1.34.1: carga paginada de lançamentos no frontend e status
// 401 sem JWT nas rotas da Pluggy. Tudo puro e determinístico: o cliente
// Supabase é mockado (nenhuma rede) e o cenário reproduz o banco real
// após o backfill — 1.257 lançamentos, abertura de 2025-12-10 incluída,
// saldo R$ 249,14. Roda com: npm test (no telegram-bot).
import assert from "node:assert/strict";
import test from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAllTransactions } from "../../src/lib/fetchAllTransactions.js";
import { HttpError, httpErrorStatus } from "../../src/lib/server/backend.js";

// --- Fixture: o banco real após o backfill -----------------------------------
// Abertura despesa R$ 48.942,42 (2025-12-10) + 1.255 linhas alternando
// receita/despesa de R$ 10,00 (saldo líquido +R$ 10,00) + 1 receita de
// R$ 49.181,56 (11/12/2026): saldo = −48.942,42 + 10,00 + 49.181,56
// = R$ 249,14 — igual à conta corrente no banco.
const OPENING = {
  id: "opening-1",
  type: "despesa",
  description: "Saldo inicial — sincronização com o banco",
  amount: 48942.42,
  category: "Diversos",
  date: "2025-12-10",
  source: "pluggy",
};

function isoDate(daysAgo: number): string {
  const d = new Date(Date.UTC(2026, 11, 10) - daysAgo * 86400000);
  return d.toISOString().slice(0, 10);
}

function buildRows(): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [
    {
      id: "adj-1",
      type: "receita",
      description: "Ajuste",
      amount: 49181.56,
      category: "Outros",
      date: "2026-12-11",
      source: "pluggy",
    },
  ];
  for (let i = 0; i < 1255; i++) {
    rows.push({
      id: `filler-${i}`,
      type: i % 2 === 0 ? "receita" : "despesa",
      description: `Lançamento ${i}`,
      amount: 10,
      category: "Diversos",
      date: isoDate(i),
      source: "pluggy",
    });
  }
  rows.push({ ...OPENING });
  return rows;
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

/** Cliente Supabase mockado: .range() devolve fatias do array, em ordem. */
function mockClient(rows: Record<string, unknown>[], opts?: { errorOnPage?: number }) {
  let calls = 0;
  const ranges: [number, number][] = [];
  const builder = {
    select() {
      return builder;
    },
    order() {
      return builder;
    },
    range(from: number, to: number) {
      calls++;
      ranges.push([from, to]);
      const result =
        opts?.errorOnPage === calls
          ? { data: null, error: { message: "falha na página" } }
          : { data: rows.slice(from, to + 1), error: null };
      return { then: (resolve: (v: unknown) => void) => resolve(result) };
    },
  };
  return {
    client: { from: () => builder } as unknown as Pick<SupabaseClient, "from">,
    calls: () => calls,
    ranges: () => ranges,
  };
}

// --- Carga paginada ----------------------------------------------------------

test("fetchAllTransactions: 1.257 linhas mockadas voltam TODAS, abertura incluída", async () => {
  const rows = buildRows();
  assert.equal(rows.length, 1257);
  const { client, calls, ranges } = mockClient(rows);
  const { data, error, aborted } = await fetchAllTransactions(client);
  assert.equal(error, null);
  assert.equal(aborted, false);
  assert.equal(data.length, 1257);
  assert.equal(calls(), 2); // 1.000 + 257
  assert.deepEqual(ranges(), [
    [0, 999],
    [1000, 1999],
  ]);
  // Ordem preservada (data decrescente) e abertura presente no fim.
  assert.equal((data[0] as Record<string, unknown>).date, "2026-12-11");
  assert.equal((data[1256] as Record<string, unknown>).date, "2025-12-10");
  const opening = data.find(
    (r) => (r as Record<string, unknown>).description === "Saldo inicial — sincronização com o banco"
  );
  assert.ok(opening, "a abertura de 2025-12-10 tem que estar na lista carregada");
  assert.equal((opening as Record<string, unknown>).amount, 48942.42);
});

test("fetchAllTransactions: saldo somado com a abertura bate com o banco (R$ 249,14)", async () => {
  const rows = buildRows();
  const { client } = mockClient(rows);
  const { data, error } = await fetchAllTransactions(client);
  assert.equal(error, null);
  // Saldo do app: soma de tudo com data <= hoje (todas as linhas).
  const saldo = round2(
    (data as Record<string, unknown>[]).reduce(
      (s, r) => s + ((r.type === "receita" ? 1 : -1) as number) * (r.amount as number),
      0
    )
  );
  assert.equal(saldo, 249.14);
  // Sem a abertura, o saldo estaria errado — é o bug da v1.34.0.
  const semAbertura = round2(
    (data as Record<string, unknown>[])
      .filter((r) => r.description !== "Saldo inicial — sincronização com o banco")
      .reduce((s, r) => s + ((r.type === "receita" ? 1 : -1) as number) * (r.amount as number), 0)
  );
  assert.equal(semAbertura, 49191.56);
});

test("fetchAllTransactions: respeita pageSize pequeno e para na página curta", async () => {
  const rows = buildRows();
  const { client, calls } = mockClient(rows);
  const { data, error } = await fetchAllTransactions(client, { pageSize: 500 });
  assert.equal(error, null);
  assert.equal(data.length, 1257);
  assert.equal(calls(), 3); // 500 + 500 + 257
});

test("fetchAllTransactions: erro numa página devolve o erro e para", async () => {
  const rows = buildRows();
  const { client, calls } = mockClient(rows, { errorOnPage: 2 });
  const { data, error, aborted } = await fetchAllTransactions(client);
  assert.equal(aborted, false);
  assert.equal(error?.message, "falha na página");
  assert.deepEqual(data, []);
  assert.equal(calls(), 2);
});

test("fetchAllTransactions: shouldContinue falso aborta sem buscar mais páginas", async () => {
  const rows = buildRows();
  const { client, calls } = mockClient(rows);
  let n = 0;
  const { data, error, aborted } = await fetchAllTransactions(client, {
    shouldContinue: () => n++ === 0,
  });
  assert.equal(aborted, true);
  assert.equal(error, null);
  assert.deepEqual(data, []);
  assert.equal(calls(), 1);
});

// --- Status de erro das rotas -----------------------------------------------

test("httpErrorStatus: preserva o status do HttpError (401 sem JWT)", () => {
  assert.equal(httpErrorStatus(new HttpError(401, "Falta o header Authorization.")), 401);
  assert.equal(httpErrorStatus(new HttpError(401, "JWT inválido ou expirado.")), 401);
  assert.equal(httpErrorStatus(new HttpError(404, "Lançamento não encontrado.")), 404);
  assert.equal(httpErrorStatus(new HttpError(400, "Tipo inválido.")), 400);
});

test("httpErrorStatus: 'não configurada' continua 503 e o resto 500", () => {
  assert.equal(
    httpErrorStatus(new Error("Integração com a Pluggy não configurada no servidor.")),
    503
  );
  assert.equal(httpErrorStatus(new HttpError(500, "SUPABASE_URL não configurada no servidor.")), 503);
  assert.equal(httpErrorStatus(new Error("Erro interno.")), 500);
  assert.equal(httpErrorStatus("qualquer coisa"), 500);
});
