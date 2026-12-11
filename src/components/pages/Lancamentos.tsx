"use client";
import { useState } from "react";
import { brl, monthLabel } from "@/lib/format";
import { DEFAULT_CATEGORIES, INCOME_CATEGORIES } from "@/lib/categories";
import type { TransactionType } from "@/lib/types";
import { useFinance } from "@/components/finance";
import { Check, Plus } from "lucide-react";

export default function LancamentosPage() {
const { canWrite, fType, setFType, fDesc, setFDesc, fAmount, setFAmount, fCategory, setFCategory, fCustomCategory, setFCustomCategory, fDate, setFDate, addTransaction, deleteTransaction, monthTx, categoriesInUse, exportCsv, exportLoading, exportMsg, deleteButton, openSplit, splitTx, setSplitTx, splitParts, setSplitParts, splitMsg, setSplitMsg, splitLoading, splitReady, splitRemainingCents, submitSplit, month } = useFinance();
  const [filterType, setFilterType] = useState<"todos" | TransactionType>("todos");
  const [filterCategory, setFilterCategory] = useState("todas");
  const [search, setSearch] = useState("");
  const norm = (s: string) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const filtered = monthTx.filter((t) =>
    (filterType === "todos" || t.type === filterType) &&
    (filterCategory === "todas" || t.category === filterCategory) &&
    (search.trim() === "" || norm(t.description).includes(norm(search.trim())))
  );
  return (
<>
  {canWrite && (
  <div className="card">
    <h2>Novo lançamento</h2>
    <form onSubmit={addTransaction}>
      <div className="grid">
        <div><label>Tipo</label><select value={fType} onChange={(e) => { setFType(e.target.value as TransactionType); setFCategory(e.target.value === "receita" ? "Salário" : "Moradia"); }}><option value="despesa">Despesa</option><option value="receita">Receita</option></select></div>
        <div><label>Data</label><input type="date" required value={fDate} onChange={(e) => setFDate(e.target.value)} /></div>
        <div><label>Valor (R$)</label><input inputMode="decimal" required placeholder="0,00" value={fAmount} onChange={(e) => setFAmount(e.target.value)} /></div>
        <div><label>Categoria</label><select value={fCategory} onChange={(e) => setFCategory(e.target.value)}>
          {(fType === "receita" ? INCOME_CATEGORIES : DEFAULT_CATEGORIES).map((c) => <option key={c} value={c}>{c}</option>)}
          <option value="__custom">Outra (digitar)…</option>
        </select></div>
      </div>
      {fCategory === "__custom" && (<><label>Categoria personalizada</label><input value={fCustomCategory} onChange={(e) => setFCustomCategory(e.target.value)} placeholder="Ex.: Pet" /></>)}
      <label>Descrição</label>
      <input required value={fDesc} onChange={(e) => setFDesc(e.target.value)} placeholder="Ex.: Supermercado" />
      <div style={{ marginTop: 12 }}><button type="submit" className="btn-ic"><Plus size={16} /> Adicionar</button></div>
    </form>
  </div>
  )}
  <div className="card">
    <h2>Lançamentos de {monthLabel(month)}</h2>
    <div className="row">
      <select value={filterType} onChange={(e) => setFilterType(e.target.value as typeof filterType)} style={{ width: "auto" }}>
        <option value="todos">Todos os tipos</option><option value="receita">Receitas</option><option value="despesa">Despesas</option>
      </select>
      <select value={filterCategory} onChange={(e) => setFilterCategory(e.target.value)} style={{ width: "auto" }}>
        <option value="todas">Todas as categorias</option>
        {categoriesInUse.map((c) => <option key={c} value={c}>{c}</option>)}
      </select>
      <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Buscar por descrição…" aria-label="Buscar por descrição" style={{ width: 200, flex: "1 1 160px" }} />
      <button className="ghost" onClick={() => void exportCsv()} disabled={exportLoading}>{exportLoading ? "Exportando…" : "Exportar CSV"}</button>
      {exportMsg && <span className="neg">{exportMsg}</span>}
    </div>
    {filtered.length === 0 ? <p className="muted">Nenhum lançamento com esses filtros.</p> : (
      <table><thead><tr><th>Data</th><th>Descrição</th><th>Categoria</th><th>Valor</th><th /></tr></thead>
        <tbody>{filtered.map((t) => (
          <tr key={t.id}><td>{t.date}</td><td>{t.description}{t.source === "pluggy" && <span className="muted"> · Pluggy</span>}</td><td>{t.category}</td>
            <td className={t.type === "receita" ? "pos" : "neg"}>{t.type === "receita" ? "+" : "−"} {brl(Number(t.amount))}</td>
            <td>{canWrite && (
              <span className="row">
                {t.type === "despesa" && <button onClick={() => openSplit(t)}>Dividir</button>}
                {deleteButton("transaction", t.id, "Excluir", () => void deleteTransaction(t.id))}
              </span>
            )}</td></tr>
        ))}</tbody></table>
    )}
    {splitTx && (
      <div style={{ marginTop: 16, borderTop: "1px solid var(--border, #ddd)", paddingTop: 12 }}>
        <h3 style={{ margin: "0 0 4px" }}>Dividir: {splitTx.description} — {brl(Number(splitTx.amount))} · {splitTx.date}</h3>
        <p className="muted" style={{ margin: "0 0 12px" }}>A soma das partes tem que fechar exatamente {brl(Number(splitTx.amount))}. O lançamento original some e as partes aparecem no lugar dele.</p>
        <form onSubmit={submitSplit}>
          {splitParts.map((p, i) => (
            <div className="row" key={i} style={{ marginBottom: 8 }}>
              <span className="muted">Parte {i + 1}</span>
              <select value={p.category} onChange={(e) => setSplitParts(splitParts.map((q, j) => (j === i ? { ...q, category: e.target.value } : q)))} style={{ width: "auto", flex: 1 }}>
                {DEFAULT_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
              <input inputMode="decimal" required placeholder="0,00" value={p.amount} onChange={(e) => setSplitParts(splitParts.map((q, j) => (j === i ? { ...q, amount: e.target.value } : q)))} style={{ width: 130 }} />
              {splitParts.length > 2 && (
                <button type="button" className="ghost" onClick={() => setSplitParts(splitParts.filter((_, j) => j !== i))}>Remover</button>
              )}
            </div>
          ))}
          <div className="row" style={{ marginBottom: 12 }}>
            {splitParts.length < 10 && (
              <button type="button" onClick={() => setSplitParts([...splitParts, { category: "Diversos", amount: "" }])}>+ parte</button>
            )}
            <span className={splitRemainingCents === 0 ? "pos" : "neg"}>
              {splitRemainingCents === 0
                ? <>Soma fecha <Check size={16} className="ic" color="var(--green)" /></>
                : splitRemainingCents > 0
                  ? `Restam ${brl(splitRemainingCents / 100)}`
                  : `Passou ${brl(-splitRemainingCents / 100)}`}
            </span>
          </div>
          {splitMsg && <p className="neg">{splitMsg}</p>}
          <div className="row">
            <button type="submit" className="btn-ic" disabled={!splitReady || splitLoading}>{splitLoading ? "Dividindo…" : <><Check size={16} /> Confirmar divisão</>}</button>
            <button type="button" className="ghost" onClick={() => { setSplitTx(null); setSplitParts([]); setSplitMsg(""); }}>Cancelar</button>
          </div>
        </form>
      </div>
    )}
  </div>
</>
  );
}
