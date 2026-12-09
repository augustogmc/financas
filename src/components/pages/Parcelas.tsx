"use client";
import { brl } from "@/lib/format";
import { DEFAULT_CATEGORIES } from "@/lib/categories";
import { useFinance } from "@/components/finance";
import { Save } from "lucide-react";

export default function ParcelasPage() {
const { canWrite, ipDesc, setIpDesc, ipTotal, setIpTotal, ipCount, setIpCount, ipStartDate, setIpStartDate, ipCategory, setIpCategory, addInstallmentPlan, ipMsg, installmentPlans, deleteButton, deleteInstallmentPlan } = useFinance();
  return (
<>
  {canWrite && (
  <div className="card">
    <h2>Novo parcelamento</h2>
    <form onSubmit={addInstallmentPlan}>
      <div className="grid">
        <div><label>Descrição</label><input required value={ipDesc} onChange={(e) => setIpDesc(e.target.value)} placeholder="Ex.: Geladeira" /></div>
        <div><label>Valor total (R$)</label><input inputMode="decimal" required placeholder="0,00" value={ipTotal} onChange={(e) => setIpTotal(e.target.value)} /></div>
        <div><label>Nº de parcelas</label><input inputMode="numeric" required placeholder="12" value={ipCount} onChange={(e) => setIpCount(e.target.value.replace(/\D/g, "").slice(0, 2))} /></div>
        <div><label>Data da 1ª parcela</label><input type="date" required value={ipStartDate} onChange={(e) => setIpStartDate(e.target.value)} /></div>
        <div><label>Categoria</label><select value={ipCategory} onChange={(e) => setIpCategory(e.target.value)}>{DEFAULT_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}</select></div>
      </div>
      <div style={{ marginTop: 12 }}><button type="submit" className="btn-ic"><Save size={16} /> Salvar parcelamento</button></div>
    </form>
    <p className="muted">Cada parcela vira um lançamento de despesa no mês certo, com a descrição “(i/N)”. A última parcela absorve o resto do arredondamento.</p>
    {ipMsg && <p>{ipMsg}</p>}
  </div>
  )}
  <div className="card">
    <h2>Planos de parcelamento</h2>
    {installmentPlans.length === 0 ? <p className="muted">Nenhum parcelamento ainda. Cadastre o primeiro acima — ou mande no bot: “comprei geladeira 1200 em 12x”.</p> : installmentPlans.map((p) => {
      const next = p.progress.nextDate ? p.progress.nextDate.split("-").reverse().join("/") : null;
      const line = !p.is_active
        ? `parcela ${p.progress.current} de ${p.progress.total} · encerrado`
        : p.progress.nextDate
          ? `parcela ${p.progress.current} de ${p.progress.total} · próxima ${brl(Number(p.progress.nextAmount ?? 0))} em ${next}`
          : `parcela ${p.progress.current} de ${p.progress.total} · concluído`;
      return (
        <div key={p.id} style={{ margin: "12px 0" }}>
          <div className="row" style={{ justifyContent: "space-between" }}>
            <span><strong>{p.description}</strong> — {p.installments_total}x de {brl(Number(p.installment_amount))} (total {brl(Number(p.total_amount))}) · {p.category} · {line}</span>
            {canWrite && p.is_active && deleteButton("installment_plan", p.id, "Excluir plano", () => void deleteInstallmentPlan(p.id))}
          </div>
        </div>
      );
    })}
  </div>
</>
  );
}
