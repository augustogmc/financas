// Testes de regressão do estado do gasto salvo (v1.8.1) — sem IA/rede.
// O estado vive em telegram_pending; aqui o Supabase é um falso em
// memória que reproduz a tabela REAL: uma linha por (usuário, chat),
// created_at só na inserção, e SEM política de update — o upsert numa
// linha existente falha com RLS, como em produção (logs 07/12/2026).
// Roda com: npm test (no telegram-bot)
import test from "node:test";
import assert from "node:assert/strict";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  deleteExpenseState,
  getExpenseState,
  saveExpenseState,
} from "../../src/lib/server/backend.js";
import type { ExpenseSaveState } from "../src/saveFix.js";
import type { ParsedExpense } from "../src/parse.js";

const USER = "11111111-1111-4111-8111-111111111111";
const CHAT = 777583017;

const RLS_ERROR =
  "new row violates row-level security policy (USING expression) for table telegram_pending";

interface PendingRow {
  user_id: string;
  chat_id: number;
  expense: unknown;
  created_at: string;
}

type PendingValues = { user_id: string; chat_id: number; expense: unknown };

/** Tabela telegram_pending falsa, com a RLS real (sem update). */
class FakePendingTable {
  rows = new Map<string, PendingRow>();
  nowMs = Date.now();

  setNow(ms: number): void {
    this.nowMs = ms;
  }

  private key(userId: string, chatId: number): string {
    return `${userId}:${chatId}`;
  }

  // Reproduz o upsert do PostgREST com a RLS real: sem política de
  // update, o ramo ON CONFLICT DO UPDATE é rejeitado.
  upsert(values: PendingValues): { error: { message: string } | null } {
    const key = this.key(values.user_id, values.chat_id);
    if (this.rows.has(key)) return { error: { message: RLS_ERROR } };
    this.rows.set(key, { ...values, created_at: new Date(this.nowMs).toISOString() });
    return { error: null };
  }

  insert(values: PendingValues): { error: { message: string } | null } {
    const key = this.key(values.user_id, values.chat_id);
    if (this.rows.has(key)) {
      return { error: { message: 'duplicate key value violates unique constraint "telegram_pending_user_id_chat_id_key"' } };
    }
    this.rows.set(key, { ...values, created_at: new Date(this.nowMs).toISOString() });
    return { error: null };
  }

  deleteWhere(userId: string, chatId: number): { error: null } {
    this.rows.delete(this.key(userId, chatId));
    return { error: null };
  }

  selectOne(
    userId: string,
    chatId: number
  ): { data: { expense: unknown; created_at: string } | null; error: { message: string } | null } {
    const row = this.rows.get(this.key(userId, chatId));
    if (!row) return { data: null, error: { message: "JSON object requested, multiple (or no) rows returned" } };
    return { data: { expense: row.expense, created_at: row.created_at }, error: null };
  }

  hasRow(userId: string, chatId: number): boolean {
    return this.rows.has(this.key(userId, chatId));
  }
}

// Construtor de consulta mínimo, só com o que save/get/deleteExpenseState usam.
function fakeDb(table: FakePendingTable): SupabaseClient {
  const from = (_table: string) => {
    let op: "upsert" | "insert" | "delete" | "select" | null = null;
    let payload: PendingValues | null = null;
    const filters = new Map<string, unknown>();
    const builder: Record<string, unknown> = {
      upsert(values: PendingValues) {
        op = "upsert";
        payload = values;
        return builder;
      },
      insert(values: PendingValues) {
        op = "insert";
        payload = values;
        return builder;
      },
      delete() {
        op = "delete";
        return builder;
      },
      select() {
        op = "select";
        return builder;
      },
      eq(col: string, value: unknown) {
        filters.set(col, value);
        return builder;
      },
      single() {
        return Promise.resolve(
          table.selectOne(filters.get("user_id") as string, filters.get("chat_id") as number)
        );
      },
      then(resolve: (v: unknown) => void, reject: (e: unknown) => void) {
        let result: unknown;
        const userId = filters.get("user_id") as string;
        const chatId = filters.get("chat_id") as number;
        if (op === "delete") result = table.deleteWhere(userId, chatId);
        else if (op === "insert") result = table.insert(payload as PendingValues);
        else if (op === "upsert") result = table.upsert(payload as PendingValues);
        else result = { error: { message: "fake: operação não suportada" } };
        return Promise.resolve(result).then(resolve, reject);
      },
    };
    return builder;
  };
  return { from } as unknown as SupabaseClient;
}

function expense(description: string, amount: number, category = "Alimentação"): ParsedExpense {
  return { type: "despesa", description, amount, category, date: "2026-12-07" };
}

test("BUG 1: reescrever o estado (salvo -> corrigindo) funciona sem upsert", async () => {
  const table = new FakePendingTable();
  const db = fakeDb(table);
  const saved: ExpenseSaveState = {
    kind: "saved",
    transactionId: "tx-45",
    expense: expense("Mercado", 45),
    createdAtMs: Date.now(),
  };
  await saveExpenseState(db, USER, CHAT, saved);
  // Tocar [Valor]: o estado vira "fixing" na MESMA linha — com upsert
  // isso falhava com RLS e o botão não respondia.
  const fixing: ExpenseSaveState = {
    kind: "fixing",
    transactionId: "tx-45",
    expense: expense("Mercado", 45),
    field: "amount",
    createdAtMs: saved.createdAtMs,
  };
  await saveExpenseState(db, USER, CHAT, fixing);
  const read = await getExpenseState(db, USER, CHAT);
  assert.ok(read);
  assert.equal(read.kind, "fixing");
  assert.equal(read.transactionId, "tx-45");
  if (read.kind === "fixing") assert.equal(read.field, "amount");
});

test("causa-raiz: upsert numa linha existente é rejeitado sem política de update", async () => {
  const table = new FakePendingTable();
  const db = fakeDb(table);
  await saveExpenseState(db, USER, CHAT, {
    kind: "saved",
    transactionId: "tx-1",
    expense: expense("Mercado", 45),
    createdAtMs: Date.now(),
  });
  // O que a v1.8.0 fazia: upsert por cima da linha existente.
  const upsert = table.upsert({ user_id: USER, chat_id: CHAT, expense: {} });
  assert.ok(upsert.error);
  assert.match(upsert.error.message, /row-level security/);
});

test("BUG 2: gasto novo substitui estado de correção pendente; desfazer vale para ele", async () => {
  const table = new FakePendingTable();
  const db = fakeDb(table);
  const a: ExpenseSaveState = {
    kind: "saved",
    transactionId: "tx-30",
    expense: expense("Uber", 30, "Transporte"),
    createdAtMs: Date.now(),
  };
  await saveExpenseState(db, USER, CHAT, a);
  await saveExpenseState(db, USER, CHAT, {
    kind: "fixing",
    transactionId: "tx-30",
    expense: a.expense,
    field: "amount",
    createdAtMs: a.createdAtMs,
  });
  // Novo gasto ("35") salva por cima do estado de correção pendente.
  const b: ExpenseSaveState = {
    kind: "saved",
    transactionId: "tx-35",
    expense: expense("Outros", 35, "Diversos"),
    createdAtMs: Date.now(),
  };
  await saveExpenseState(db, USER, CHAT, b);
  const read = await getExpenseState(db, USER, CHAT);
  assert.ok(read);
  assert.equal(read.kind, "saved");
  assert.equal(read.transactionId, "tx-35");
  // Desfazer: apaga o estado do gasto mais recente.
  await deleteExpenseState(db, USER, CHAT);
  assert.equal(await getExpenseState(db, USER, CHAT), null);
});

test("expiração usa o createdAtMs do estado, não o created_at da linha", async () => {
  const table = new FakePendingTable();
  const db = fakeDb(table);
  // Linha criada há 40 minutos, estado salvo agora: a janela vale.
  table.setNow(Date.now() - 40 * 60_000);
  await saveExpenseState(db, USER, CHAT, {
    kind: "saved",
    transactionId: "tx-new",
    expense: expense("Mercado", 45),
    createdAtMs: Date.now(),
  });
  table.setNow(Date.now());
  const read = await getExpenseState(db, USER, CHAT);
  assert.ok(read);
  assert.equal(read.transactionId, "tx-new");
  // Estado com 40 minutos: a janela passou e a linha é apagada.
  await saveExpenseState(db, USER, CHAT, {
    kind: "saved",
    transactionId: "tx-old",
    expense: expense("Mercado", 45),
    createdAtMs: Date.now() - 40 * 60_000,
  });
  assert.equal(await getExpenseState(db, USER, CHAT), null);
  assert.equal(table.hasRow(USER, CHAT), false);
});

test("reprodução exata da bateria de 07/12/2026", async () => {
  const table = new FakePendingTable();
  const db = fakeDb(table);
  const now = Date.now();
  // 1. "gastei 45 no mercado" -> salvo.
  await saveExpenseState(db, USER, CHAT, {
    kind: "saved",
    transactionId: "tx-45",
    expense: expense("Mercado", 45),
    createdAtMs: now,
  });
  // 2. [Desfazer] -> estado apagado.
  await deleteExpenseState(db, USER, CHAT);
  assert.equal(await getExpenseState(db, USER, CHAT), null);
  // 3. "gastei 30 de uber" -> salvo.
  await saveExpenseState(db, USER, CHAT, {
    kind: "saved",
    transactionId: "tx-30",
    expense: expense("Uber", 30, "Transporte"),
    createdAtMs: now,
  });
  // 4. [Corrigir] -> [Valor]: arma a correção.
  await saveExpenseState(db, USER, CHAT, {
    kind: "fixing",
    transactionId: "tx-30",
    expense: expense("Uber", 30, "Transporte"),
    field: "amount",
    createdAtMs: now,
  });
  const fixing = await getExpenseState(db, USER, CHAT);
  assert.ok(fixing && fixing.kind === "fixing" && fixing.field === "amount");
  // 5. "35" -> gasto novo salvo por cima; o estado é dele.
  await saveExpenseState(db, USER, CHAT, {
    kind: "saved",
    transactionId: "tx-35",
    expense: expense("Outros", 35, "Diversos"),
    createdAtMs: now,
  });
  const latest = await getExpenseState(db, USER, CHAT);
  assert.ok(latest && latest.kind === "saved" && latest.transactionId === "tx-35");
  // 6. [Desfazer] do gasto mais recente -> funciona.
  await deleteExpenseState(db, USER, CHAT);
  assert.equal(await getExpenseState(db, USER, CHAT), null);
});
