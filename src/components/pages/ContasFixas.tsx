"use client";
import { brl } from "@/lib/format";
import { todayISO } from "@/lib/format";
import { DEFAULT_CATEGORIES } from "@/lib/categories";
import { useFinance } from "@/components/finance";
import { Plus, Save } from "lucide-react";

export default function ContasFixasPage() {
const { recurrences, canWrite, createFixedBillFromRecurrence, fbName, setFbName, fbAmount, setFbAmount, fbDueDay, setFbDueDay, fbCategory, setFbCategory, addFixedBill, fbMsg, fixedBills, pendingPay, setPendingPay, fixedBillStatus, payFixedBill, deleteFixedBill, testFixedBillReminder, deleteButton } = useFinance();
  return (
<>
  {recurrences.length > 0 && (
  <div className="card">
    <h2>Recorrências detectadas</h2>
    <p className="muted">Esses gastos se repetem todo mês — dá para virar conta fixa e não precisar lançar de novo.</p>
    {recurrences.map((r) => (
      <div key={r.name} style={{ margin: "12px 0" }}>
        <div className="row" style={{ justifyContent: "space-between" }}>
          <span><strong>{r.name}</strong> — {brl(Number(r.amount))}/mês · todo dia {r.day} (visto em {r.months} meses)</span>
          {canWrite && <button className="btn-ic" onClick={() => void createFixedBillFromRecurrence(r)}><Plus size={16} /> Criar conta fixa</button>}
        </div>
      </div>
    ))}
  </div>
  )}
  {canWrite && (
  <div className="card">
    <h2>Nova conta fixa</h2>
    <form onSubmit={addFixedBill}>
      <div className="grid">
        <div><label>Nome</label><input required value={fbName} onChange={(e) => setFbName(e.target.value)} placeholder="Ex.: Aluguel" /></div>
        <div><label>Valor (R$)</label><input inputMode="decimal" required placeholder="0,00" value={fbAmount} onChange={(e) => setFbAmount(e.target.value)} /></div>
        <div><label>Dia do vencimento</label><input inputMode="numeric" required placeholder="10" value={fbDueDay} onChange={(e) => setFbDueDay(e.target.value.replace(/\D/g, "").slice(0, 2))} /></div>
        <div><label>Categoria</label><select value={fbCategory} onChange={(e) => setFbCategory(e.target.value)}>{DEFAULT_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}</select></div>
      </div>
      <div style={{ marginTop: 12 }}><button type="submit" className="btn-ic"><Save size={16} /> Salvar conta fixa</button></div>
    </form>
    <p className="muted">Todo dia de manhã o bot avisa no Telegram as contas que vencem nos próximos 3 dias ou já venceram e ainda não foram pagas no mês.</p>
    {fbMsg && <p>{fbMsg}</p>}
  </div>
  )}
  <div className="card">
    <div className="row" style={{ justifyContent: "space-between" }}>
      <h2>Contas fixas</h2>
      {canWrite && <button className="ghost" onClick={() => void testFixedBillReminder()}>Testar lembrete</button>}
    </div>
    {fixedBills.length === 0 ? <p className="muted">Nenhuma conta fixa ainda. Cadastre a primeira acima.</p> : fixedBills.map((b) => {
      const paid = b.last_paid_month === todayISO().slice(0, 7);
      const armed = pendingPay === b.id;
      return (
        <div key={b.id} style={{ margin: "12px 0" }}>
          <div className="row" style={{ justifyContent: "space-between" }}>
            <span><strong>{b.name}</strong> — {brl(Number(b.amount))} · {b.category} · dia {b.due_day} — {fixedBillStatus(b)}</span>
            {canWrite && (
              <span className="row">
                {!paid && (armed ? (
                  <span className="row">
                    <button onClick={() => { setPendingPay(null); void payFixedBill(b.id); }}>Confirmar pagamento?</button>
                    <button className="ghost" onClick={() => setPendingPay(null)}>Cancelar</button>
                  </span>
                ) : (
                  <button onClick={() => setPendingPay(b.id)}>Marcar como paga</button>
                ))}
                {deleteButton("fixed_bill", b.id, "Excluir", () => void deleteFixedBill(b.id))}
              </span>
            )}
          </div>
        </div>
      );
    })}
  </div>
</>
  );
}
