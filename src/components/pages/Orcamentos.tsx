"use client";
import { useState } from "react";
import { brl, monthLabel } from "@/lib/format";
import { DEFAULT_CATEGORIES } from "@/lib/categories";
import { supabase } from "@/lib/supabase";
import type { Budget } from "@/lib/types";
import { useFinance } from "@/components/finance";
import { Save, Trash2 } from "lucide-react";

// Categorias do conjunto anterior à v1.9.0 e a categoria nova sugerida
// para cada uma (v1.30.0, item 3): os orçamentos antigos saem da lista
// principal e vão para uma seção recolhida, com opção de migrar.
const LEGACY_MIGRATION: Record<string, string> = {
  "Mercado": "Alimentação",
  "Contas": "Moradia",
  "Assinaturas": "Tecnologia e assinaturas",
};

export default function OrcamentosPage() {
const { canWrite, bCategory, setBCategory, bLimit, setBLimit, setBudget, budgets, monthTx, deleteButton, deleteBudget, month, load, household } = useFinance();
  const [migrateMsg, setMigrateMsg] = useState("");
  const isCurrent = (c: string) => (DEFAULT_CATEGORIES as readonly string[]).includes(c);
  const currentBudgets = budgets.filter((b) => isCurrent(b.category));
  const legacyBudgets = budgets.filter((b) => !isCurrent(b.category));
  const spentFor = (cat: string) =>
    monthTx.filter((t) => t.type === "despesa" && t.category === cat).reduce((s, t) => s + Number(t.amount), 0);
  const totalLimit = currentBudgets.reduce((s, b) => s + Number(b.monthly_limit), 0);
  const totalSpent = currentBudgets.reduce((s, b) => s + spentFor(b.category), 0);
  // Cor da barra por uso (v1.30.0, item 1 — mesmos limiares do radar):
  // verde até 50%, amarelo até 75%, laranja até 100%, vermelho acima.
  const barClass = (ratio: number) =>
    ratio > 1 ? "bar over" : ratio > 0.75 ? "bar orange" : ratio > 0.5 ? "bar warn" : "bar";

  // Migrar um orçamento antigo: cria o mesmo limite na categoria nova
  // sugerida e apaga o antigo. Nada é apagado sem o usuário mandar —
  // o botão pede confirmação em dois toques, como o Excluir.
  async function migrateBudget(b: Budget) {
    const target = LEGACY_MIGRATION[b.category];
    if (!target) return;
    setMigrateMsg("");
    const { data: session } = await supabase.auth.getSession();
    const userId = session.session?.user.id;
    if (!userId || !household) return;
    const { error } = await supabase.from("budgets").upsert(
      { user_id: userId, household_id: household.id, category: target, monthly_limit: Number(b.monthly_limit), month },
      { onConflict: "household_id,category,month" }
    );
    if (error) { setMigrateMsg(error.message); return; }
    const { error: delError } = await supabase.from("budgets").delete().eq("id", b.id);
    if (delError) { setMigrateMsg(delError.message); return; }
    setMigrateMsg(`Limite de ${b.category} migrado para ${target}.`);
    await load();
  }

  const budgetRow = (b: Budget, legacy: boolean) => {
    const spent = spentFor(b.category);
    const ratio = Number(b.monthly_limit) ? spent / Number(b.monthly_limit) : 0;
    const over = spent > Number(b.monthly_limit);
    const target = LEGACY_MIGRATION[b.category];
    return (
      <div key={b.id} style={{ margin: "12px 0" }}>
        <div className="row" style={{ justifyContent: "space-between" }}>
          <span><strong>{b.category}</strong> — {brl(spent)} de {brl(Number(b.monthly_limit))}</span>
          {canWrite && (
            <span className="row">
              {legacy && target && deleteButton("budget_migrate", b.id, `Migrar para ${target}`, () => void migrateBudget(b), { tone: "primary" })}
              {deleteButton("budget", b.id, "Excluir orçamento", () => void deleteBudget(b.id), { icon: Trash2, iconLabel: `Excluir orçamento de ${b.category}` })}
            </span>
          )}
        </div>
        <div className={barClass(ratio)}><div style={{ width: `${Math.min(100, ratio * 100)}%` }} /></div>
        {over && <p className="neg">Estourou o orçamento em {brl(spent - Number(b.monthly_limit))}.</p>}
      </div>
    );
  };

  return (
<>
  {canWrite && (
  <div className="card">
    <h2>Definir limite mensal — {monthLabel(month)}</h2>
    <form onSubmit={setBudget}>
      <div className="grid">
        <div><label>Categoria</label><select value={bCategory} onChange={(e) => setBCategory(e.target.value)}>{DEFAULT_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}</select></div>
        <div><label>Limite mensal (R$)</label><input inputMode="decimal" required placeholder="0,00" value={bLimit} onChange={(e) => setBLimit(e.target.value)} /></div>
      </div>
      <div style={{ marginTop: 12 }}><button type="submit" className="btn-ic"><Save size={16} /> Salvar limite</button></div>
    </form>
  </div>
  )}
  <div className="card">
    <h2>Orçamentos do mês</h2>
    {budgets.length === 0 ? <p className="muted">Nenhum limite definido para este mês.</p> : (
      <>
        <p style={{ margin: "4px 0 12px" }}>
          Total: <strong>{brl(totalSpent)}</strong> gasto de <strong>{brl(totalLimit)}</strong> orçado
          {totalLimit > 0 ? ` — ${Math.round((totalSpent / totalLimit) * 100)}%` : ""}
        </p>
        {currentBudgets.map((b) => budgetRow(b, false))}
      </>
    )}
  </div>
  {legacyBudgets.length > 0 && (
    <details className="card">
      <summary style={{ cursor: "pointer", fontWeight: 600 }}>Orçamentos de categorias antigas ({legacyBudgets.length})</summary>
      <p className="muted">
        Essas categorias não existem mais — os orçamentos delas ficam sempre
        em R$ 0,00. Migre o limite para a categoria nova ou exclua.
      </p>
      {migrateMsg && <p>{migrateMsg}</p>}
      {legacyBudgets.map((b) => budgetRow(b, true))}
    </details>
  )}
</>
  );
}
