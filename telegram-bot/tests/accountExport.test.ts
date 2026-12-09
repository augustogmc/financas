// Testes da exportação completa e da exclusão de conta (v1.25.0).
// Tudo puro e determinístico: nenhum teste chama IA, Telegram ou rede.
// Roda com: npm test
import assert from "node:assert/strict";
import test from "node:test";
import {
  accountExportCaption,
  accountExportFileName,
  buildAccountExport,
  decideAccountDeletion,
  stripSecrets,
  summarizeAiUsage,
  type AccountExportInput,
} from "../src/accountExport.js";
import {
  deleteAccountRequestText,
  detectDeleteAccountRequest,
  detectExportAccount,
  detectExportCsv,
  detectMonthlyReport,
  detectQuery,
} from "../src/conversation.js";
import { todayBrasilia } from "../src/parse.js";

const YEAR = todayBrasilia().slice(0, 4);

function input(partial: Partial<AccountExportInput> = {}): AccountExportInput {
  return {
    profile: { email: "teste@exemplo.com", monthly_income: 4800 },
    household: { id: "h-1", name: "Minha casa", role: "owner", can_add: true },
    transactions: [{ id: "t-1", type: "despesa", description: "Mercado", amount: 300, category: "Alimentação", date: "2026-12-09" }],
    budgets: [{ id: "b-1", category: "Alimentação", monthly_limit: 1500, month: "2026-12" }],
    goals: [{ id: "g-1", title: "Viagem", target_amount: 10000, saved_amount: 0, deadline: null }],
    fixedBills: [{ id: "f-1", name: "Aluguel", amount: 120, due_day: 9, category: "Moradia", is_active: true }],
    installmentPlans: [{ id: "p-1", description: "Geladeira", total_amount: 1200, installments_total: 12, installment_amount: 100 }],
    members: [{ user_id: "u-1", role: "owner", can_add: true, created_at: "2026-12-01T00:00:00Z" }],
    invites: [{ id: "i-1", can_add: true, expires_at: "2026-12-16T00:00:00Z", used_by: null, used_at: null }],
    aiUsage: { totalCalls: 3, totalTokensIn: 100, totalTokensOut: 20, totalCostUsd: 0.001, byMonth: [{ month: "2026-12", calls: 3, tokens_in: 100, tokens_out: 20, cost_usd: 0.001 }] },
    auditLogs: [{ tool: "add_transaction", entity_type: "transaction", status: "success", created_at: "2026-12-09T00:00:00Z" }],
    ...partial,
  };
}

/** Procura recursivamente qualquer chave proibida no JSON. */
function findSecretKeys(value: unknown, path = "$"): string[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => findSecretKeys(v, `${path}[${i}]`));
  if (value && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) =>
      /token|hash|secret|password|senha|refresh|api[_-]?key|service[_-]?role|access[_-]?token|private/i.test(k)
        ? [`${path}.${k}`]
        : findSecretKeys(v, `${path}.${k}`)
    );
  }
  return [];
}

test("(a) exportação monta todas as seções, sem segredos", () => {
  const doc = buildAccountExport(input());
  assert.equal(doc.version, "1.25.1");
  assert.ok(typeof doc.exportedAt === "string" && (doc.exportedAt as string).length > 0);
  for (const section of ["profile", "household", "transactions", "budgets", "goals", "fixedBills", "installmentPlans", "members", "invites", "aiUsage", "auditLogs"]) {
    assert.ok(section in doc, `falta a seção ${section}`);
  }
  assert.equal((doc.profile as { email: string }).email, "teste@exemplo.com");
  assert.equal((doc.transactions as unknown[]).length, 1);
  assert.equal((doc.aiUsage as { totalCalls: number }).totalCalls, 3);
  assert.deepEqual(findSecretKeys(doc), []);
  assert.equal(accountExportFileName(), "financas-dados.json");
  assert.equal(accountExportCaption(), "Aqui estão todos os seus dados.");
});

test("(a) summarizeAiUsage agrupa por mês a partir de created_at (v1.25.1)", () => {
  // A tabela ai_usage não tem coluna month nem calls (migração 0003):
  // uma linha por chamada; o mês é o prefixo YYYY-MM de created_at.
  const summary = summarizeAiUsage([
    { created_at: "2026-12-05T10:00:00Z", source: "bot", model: "gemini-3.5-flash-lite", tokens_in: 100, tokens_out: 20, cost_usd: 0.001 },
    { created_at: "2026-12-20T15:30:00Z", source: "bot", model: "gemini-3.5-flash-lite", tokens_in: 50, tokens_out: 10, cost_usd: 0.0005 },
    { created_at: "2026-11-30T23:59:00Z", source: "bot", model: "gemini-3.5-flash-lite", tokens_in: 200, tokens_out: 40, cost_usd: 0.002 },
  ]);
  assert.equal(summary.totalCalls, 3);
  assert.equal(summary.totalTokensIn, 350);
  assert.equal(summary.totalTokensOut, 70);
  assert.equal(summary.totalCostUsd, 0.0035);
  assert.deepEqual(summary.byMonth, [
    { month: "2026-11", calls: 1, tokens_in: 200, tokens_out: 40, cost_usd: 0.002 },
    { month: "2026-12", calls: 2, tokens_in: 150, tokens_out: 30, cost_usd: 0.0015 },
  ]);
  // Mês vazio: totais zerados e byMonth vazio.
  assert.deepEqual(summarizeAiUsage([]), { totalCalls: 0, totalTokensIn: 0, totalTokensOut: 0, totalCostUsd: 0, byMonth: [] });
  // created_at inválido não quebra: cai em "sem-data".
  const odd = summarizeAiUsage([{ created_at: "", source: "bot", model: "m", tokens_in: 1, tokens_out: 0, cost_usd: 0 }]);
  assert.equal(odd.totalCalls, 1);
  assert.deepEqual(odd.byMonth, [{ month: "sem-data", calls: 1, tokens_in: 1, tokens_out: 0, cost_usd: 0 }]);
});

test("(a) stripSecrets remove token/hash/senha mesmo se o banco devolver", () => {
  const doc = buildAccountExport(
    input({
      // Simula uma linha que veio com colunas proibidas por engano.
      invites: [{ id: "i-1", can_add: true, token_hash: "abc123", expires_at: "2026-12-16T00:00:00Z" }],
      members: [{ user_id: "u-1", role: "owner", refresh_token_enc: "xyz" }],
    })
  );
  assert.deepEqual(findSecretKeys(doc), []);
  const invites = doc.invites as Record<string, unknown>[];
  assert.equal("token_hash" in invites[0], false);
  assert.equal(invites[0].id, "i-1");
  assert.deepEqual(stripSecrets({ a: 1, api_key: "x", nested: { password: "y", ok: true } }), { a: 1, nested: { ok: true } });
});

test("(b) detecção do bot: exportar meus dados e excluir conta", () => {
  assert.deepEqual(detectExportAccount("exportar meus dados"), { kind: "export_account" });
  assert.deepEqual(detectExportAccount("exportar todos os meus dados"), { kind: "export_account" });
  assert.deepEqual(detectExportAccount("baixar meus dados"), { kind: "export_account" });
  assert.equal(detectExportAccount("exportar dezembro"), null);
  assert.equal(detectExportAccount("exportar csv"), null);
  // "exportar meus dados" cai na conta, não no CSV.
  assert.deepEqual(detectQuery("exportar meus dados"), { kind: "export_account" });
  assert.deepEqual(detectQuery("exportar dezembro"), { kind: "export_csv", month: `${YEAR}-12` });
  assert.equal(detectDeleteAccountRequest("excluir minha conta"), true);
  assert.equal(detectDeleteAccountRequest("apagar meus dados"), true);
  assert.equal(detectDeleteAccountRequest("deletar minha conta"), true);
  assert.equal(detectDeleteAccountRequest("apagar esse gasto"), false);
  assert.equal(detectDeleteAccountRequest("quanto gastei esse mês?"), false);
  assert.match(deleteAccountRequestText(), /aba Conta/);
});

test("(c) 'março' com acento casa no relatório mensal e no CSV", () => {
  assert.deepEqual(detectMonthlyReport("relatório de março"), { kind: "monthly_report", month: `${YEAR}-03` });
  assert.deepEqual(detectMonthlyReport("relatorio de marco"), { kind: "monthly_report", month: `${YEAR}-03` });
  assert.deepEqual(detectQuery("relatório de março"), { kind: "monthly_report", month: `${YEAR}-03` });
  assert.deepEqual(detectExportCsv("exportar março"), { kind: "export_csv", month: `${YEAR}-03` });
});

test("(d) decisão da exclusão: casa sozinha x compartilhada", () => {
  const sole = decideAccountDeletion(
    [{ user_id: "u-1", role: "owner", created_at: "2026-12-01T00:00:00Z" }],
    "u-1"
  );
  assert.deepEqual(sole, { mode: "wipe_household", isOwner: true, newOwnerId: null, canRemoveMembership: true });

  const sharedOwner = decideAccountDeletion(
    [
      { user_id: "u-1", role: "owner", created_at: "2026-12-01T00:00:00Z" },
      { user_id: "u-2", role: "member", created_at: "2026-12-05T00:00:00Z" },
      { user_id: "u-3", role: "member", created_at: "2026-12-03T00:00:00Z" },
    ],
    "u-1"
  );
  // A posse passa para o membro MAIS ANTIGO (u-3, não u-2).
  assert.deepEqual(sharedOwner, { mode: "leave_shared", isOwner: true, newOwnerId: "u-3", canRemoveMembership: true });

  const sharedMember = decideAccountDeletion(
    [
      { user_id: "u-1", role: "owner", created_at: "2026-12-01T00:00:00Z" },
      { user_id: "u-2", role: "member", created_at: "2026-12-05T00:00:00Z" },
    ],
    "u-2"
  );
  assert.deepEqual(sharedMember, { mode: "leave_shared", isOwner: false, newOwnerId: null, canRemoveMembership: false });
});
