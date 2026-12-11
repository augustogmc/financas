// Testes da v1.34.2: paginação das consultas de transações no backend.
// Tudo puro e determinístico: o cliente Supabase é mockado (nenhuma rede)
// e EMULA o teto do PostgREST — uma consulta sem .range() devolve no
// máximo 1.000 linhas. O cenário reproduz o banco real após o backfill:
// 1.257 lançamentos (1.233 com data <= hoje + 24 parcelas futuras),
// saldo R$ 249,14, média variável R$ 11.893,32/mês (set R$ 21.466,22 +
// out R$ 6.606,13 + nov R$ 7.607,61)/3, parcelas futuras R$ 1.699,95.
// Roda com: npm test (no telegram-bot).
import assert from "node:assert/strict";
import test from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  fetchAllBackendRows,
  getMonthData,
  getProjection,
  type Authed,
} from "../../src/lib/server/backend.js";

const HID = "hh-1";

// --- Fixture: o banco real após o backfill -----------------------------------
// A ordem do array é a ordem que uma consulta SEM .range() devolve (o
// PostgREST sem ORDER BY devolveu as 1.000 mais novas — as 233 mais
// antigas ficaram fora). As 1.000 primeiras somam R$ 44.637,65 (o saldo
// errado do bug); as 233 últimas somam −R$ 44.388,51 (incluindo a
// abertura despesa R$ 48.942,42 de 2025-12-10). Total: R$ 249,14.
type TxRow = {
  id: string;
  household_id: string;
  type: string;
  description: string;
  amount: number;
  category: string;
  date: string;
  installment_plan_id: string | null;
  source: string | null;
};

function tx(id: string, type: string, description: string, amount: number, date: string, source: string | null = "pluggy"): TxRow {
  return { id, household_id: HID, type, description, amount, category: "Diversos", date, installment_plan_id: null, source };
}

const FILLER_MONTHS = ["2025-12", "2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-12"];

function fillerRows(prefix: string, count: number): TxRow[] {
  const rows: TxRow[] = [];
  for (let i = 0; i < count; i++) {
    const month = FILLER_MONTHS[i % FILLER_MONTHS.length];
    // Nada depois de hoje (2026-12-11): no balde de dez/2026 o dia vai só até 11.
    const day = month === "2026-12" ? (i % 11) + 1 : (i % 28) + 1;
    rows.push(
      tx(`${prefix}-${i}`, i % 2 === 0 ? "receita" : "despesa", `Lançamento ${prefix} ${i}`, 10, `${month}-${String(day).padStart(2, "0")}`)
    );
  }
  return rows;
}

function buildRows(): TxRow[] {
  const rows: TxRow[] = [];
  // --- Primeiras 1.000 linhas (soma R$ 44.637,65) ---
  // Despesas variáveis dos 3 meses completos anteriores (média R$ 11.893,32).
  rows.push(tx("sep-1", "despesa", "Mercado setembro", 10000, "2026-09-05", null));
  rows.push(tx("sep-2", "despesa", "Mercado setembro", 8000, "2026-09-15", null));
  rows.push(tx("sep-3", "despesa", "Mercado setembro", 3466.22, "2026-09-25", null));
  rows.push(tx("oct-1", "despesa", "Mercado outubro", 4000, "2026-10-08", null));
  rows.push(tx("oct-2", "despesa", "Mercado outubro", 2606.13, "2026-10-20", null));
  rows.push(tx("nov-1", "despesa", "Mercado novembro", 5000, "2026-11-07", null));
  rows.push(tx("nov-2", "despesa", "Mercado novembro", 2607.61, "2026-11-19", null));
  rows.push(tx("dec-1", "despesa", "Ribeirao Preto", 3.9, "2026-12-11"));
  // Ajuste: −35.679,96 − 3,90 + 80.311,51 + 10,00 (fillers, ímpar) = 44.637,65.
  rows.push(tx("adj-1", "receita", "Salário", 80311.51, "2026-06-15", null));
  rows.push(...fillerRows("a", 991));
  assert.equal(rows.length, 1000);
  // --- Últimas 233 linhas (soma −R$ 44.388,51) ---
  rows.push(tx("opening-1", "despesa", "Saldo inicial — sincronização com o banco", 48942.42, "2025-12-10"));
  rows.push(...fillerRows("b", 231));
  // Ajuste: −48.942,42 + 10,00 (fillers, ímpar) + 4.543,91 = −44.388,51.
  rows.push(tx("adj-2", "receita", "Ajuste", 4543.91, "2026-03-10", null));
  assert.equal(rows.length, 1233);
  // --- 24 parcelas futuras do cartão (jan–nov/2027, total R$ 1.699,95) ---
  const future: [string, number, string][] = [
    ["Animed", 160.66, "2027-01-25"],
    ["Ig*Companyhero", 79.1, "2027-01-24"],
    ["Laz Pet Nova Alianca L", 108.15, "2027-01-19"],
    ["Airbnb", 32.98, "2027-01-11"],
    ["Mp *61792932lucia", 103.33, "2027-01-10"],
    ["Zp *Gabriel", 154, "2027-01-08"],
    ["Companyhero", 79.1, "2027-02-24"],
    ["Airbnb", 32.98, "2027-02-11"],
    ["Mp *61792932lucia", 103.33, "2027-02-10"],
    ["Zp *Gabriel", 154, "2027-02-08"],
  ];
  for (let m = 3; m <= 7; m++) {
    future.push(["Companyhero", 79.1, `2027-0${m}-24`]);
    future.push(["Airbnb", 32.98, `2027-0${m}-11`]);
  }
  for (let m = 8; m <= 11; m++) {
    future.push(["Airbnb", 32.98, `2027-${String(m).padStart(2, "0")}-11`]);
  }
  future.forEach(([desc, amount, date], i) => rows.push(tx(`fut-${i}`, "despesa", desc, amount, date)));
  assert.equal(rows.length, 1257);
  return rows;
}

function signedSum(rows: { type: string; amount: number }[]): number {
  return Math.round(rows.reduce((s, r) => s + (r.type === "receita" ? r.amount : -r.amount), 0) * 100) / 100;
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

// --- Cliente Supabase mockado ------------------------------------------------
// Emula o teto do PostgREST: uma consulta sem .range() devolve no máximo
// 1.000 linhas (na ordem do array); com .range(), devolve a fatia.
// .single() devolve a primeira linha filtrada.
type Row = Record<string, unknown>;

function mockDb(txs: TxRow[]) {
  const tables: Record<string, Row[]> = {
    transactions: txs as unknown as Row[],
    profiles: [{ id: "u-1", monthly_income: 4800 }],
    fixed_bills: [],
    budgets: [],
    goals: [],
  };
  let rangeCalls = 0;
  const ranges: [number, number][] = [];

  function makeBuilder(table: string) {
    const rows = tables[table] ?? [];
    const filters: Array<(r: Row) => boolean> = [];
    let orderKey: string | null = null;
    let orderAsc = true;
    let ranged: [number, number] | null = null;
    let singleMode = false;
    const builder: Record<string, unknown> = {
      select() {
        return builder;
      },
      eq(k: string, v: unknown) {
        filters.push((r) => r[k] === v);
        return builder;
      },
      gte(k: string, v: string) {
        filters.push((r) => String(r[k]) >= v);
        return builder;
      },
      lte(k: string, v: string) {
        filters.push((r) => String(r[k]) <= v);
        return builder;
      },
      gt(k: string, v: string) {
        filters.push((r) => String(r[k]) > v);
        return builder;
      },
      order(k: string, o?: { ascending?: boolean }) {
        orderKey = k;
        orderAsc = o?.ascending !== false;
        return builder;
      },
      range(from: number, to: number) {
        ranged = [from, to];
        rangeCalls++;
        ranges.push([from, to]);
        return builder;
      },
      limit() {
        return builder;
      },
      single() {
        singleMode = true;
        return builder;
      },
      then(resolve: (v: unknown) => void) {
        let out = rows.filter((r) => filters.every((f) => f(r)));
        if (orderKey) {
          out = [...out].sort((a, b) => {
            const c = String(a[orderKey as string]).localeCompare(String(b[orderKey as string]));
            return orderAsc ? c : -c;
          });
        }
        if (singleMode) return resolve({ data: out[0] ?? null, error: null });
        if (!ranged) return resolve({ data: out.slice(0, 1000), error: null });
        const [from, to] = ranged;
        return resolve({ data: out.slice(from, to + 1), error: null });
      },
    };
    return builder;
  }

  const auth = {
    userId: "u-1",
    db: { from: (table: string) => makeBuilder(table) } as unknown as SupabaseClient,
    household: { id: HID, name: "Casa", role: "owner", can_add: true, owner_id: "u-1" },
    token: "tok",
  } as unknown as Authed;
  return { auth, rangeCalls: () => rangeCalls, ranges: () => ranges };
}

// --- Helper paginado ---------------------------------------------------------

test("fetchAllBackendRows: 1.257 linhas voltam TODAS em 2 páginas", async () => {
  const rows = buildRows();
  let calls = 0;
  const ranges: [number, number][] = [];
  const data = await fetchAllBackendRows<Row>(() => ({
    range(from: number, to: number) {
      calls++;
      ranges.push([from, to]);
      return Promise.resolve({ data: (rows as unknown as Row[]).slice(from, to + 1), error: null });
    },
  }));
  assert.equal(data.length, 1257);
  assert.equal(calls, 2); // 1.000 + 257
  assert.deepEqual(ranges, [
    [0, 999],
    [1000, 1999],
  ]);
});

test("fetchAllBackendRows: erro numa página joga e para", async () => {
  const rows = buildRows();
  let calls = 0;
  await assert.rejects(
    fetchAllBackendRows<Row>(() => ({
      range(from: number, to: number) {
        calls++;
        if (calls === 2) {
          return Promise.resolve({ data: null, error: { message: "falha na página" } });
        }
        return Promise.resolve({ data: (rows as unknown as Row[]).slice(from, to + 1), error: null });
      },
    })),
    /falha na página/
  );
  assert.equal(calls, 2);
});

// --- O bug (sem paginação) ---------------------------------------------------

test("sem paginação, a consulta volta só 1.000 linhas e o saldo dá R$ 44.637,65 (o bug)", async () => {
  const rows = buildRows();
  const { auth } = mockDb(rows);
  const { data, error } = (await auth.db
    .from("transactions")
    .select("type,amount,date")
    .eq("household_id", HID)) as unknown as { data: TxRow[]; error: null };
  assert.equal(error, null);
  assert.equal(data.length, 1000);
  assert.equal(signedSum(data), 44637.65);
  // As 233 mais antigas (incluindo a abertura) ficam fora.
  assert.ok(!data.some((r) => r.description === "Saldo inicial — sincronização com o banco"));
});

// --- Projeção e saldo acumulado (com paginação) ------------------------------

test("getProjection: currentBalance R$ 249,14 com 1.233 linhas e projeção corrigida", async () => {
  const rows = buildRows();
  const { auth, rangeCalls, ranges } = mockDb(rows);
  const { result } = await getProjection(auth, {}, {});
  const p = result as {
    currentBalance: number;
    variableMonthlyAverage: number;
    monthsWithHistory: number;
    futureInstallments12: number;
    projected3: number;
    projected6: number;
    projected12: number;
  };
  assert.equal(round2(p.currentBalance), 249.14);
  assert.equal(round2(p.variableMonthlyAverage), 11893.32);
  assert.equal(p.monthsWithHistory, 3);
  assert.equal(round2(p.futureInstallments12), 1699.95);
  assert.equal(round2(p.projected3), -22038.45);
  assert.equal(round2(p.projected6), -43654.65);
  assert.equal(round2(p.projected12), -86570.65);
  // A consulta de transações foi paginada (2 páginas); o saldo veio de todas.
  assert.equal(rangeCalls(), 2);
  assert.deepEqual(ranges(), [
    [0, 999],
    [1000, 1999],
  ]);
});

test("getMonthData: saldoAcumulado completo (R$ 249,14) com 1.233 linhas", async () => {
  const rows = buildRows();
  const { auth, rangeCalls } = mockDb(rows);
  const { result } = await getMonthData(auth, { month: "2026-12" }, {});
  const md = result as { saldoAcumulado: number; transactions: unknown[] };
  assert.equal(round2(md.saldoAcumulado), 249.14);
  assert.ok(rangeCalls() >= 2, "a soma do saldo acumulado tem que paginar");
});
