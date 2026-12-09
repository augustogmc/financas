"use client";
import { useState } from "react";
import { brl } from "@/lib/format";
import { todayISO } from "@/lib/format";
import { computeGoalProgress, formatDateBr, goalProgressDetail } from "../../../telegram-bot/src/goalProgress.js";
import type { Goal } from "@/lib/types";
import { useFinance } from "@/components/finance";
import { Plus } from "lucide-react";

export default function MetasPage() {
const { canWrite, gTitle, setGTitle, gTarget, setGTarget, gDeadline, setGDeadline, addGoal, goals, projection, deleteButton, deleteGoal, moveGoal } = useFinance();
  return (
<>
  {canWrite && (
  <div className="card">
    <h2>Nova meta de economia</h2>
    <form onSubmit={addGoal}>
      <div className="grid">
        <div><label>Título</label><input required value={gTitle} onChange={(e) => setGTitle(e.target.value)} placeholder="Ex.: Reserva de emergência" /></div>
        <div><label>Valor alvo (R$)</label><input inputMode="decimal" required placeholder="0,00" value={gTarget} onChange={(e) => setGTarget(e.target.value)} /></div>
        <div><label>Prazo (opcional)</label><input type="date" value={gDeadline} onChange={(e) => setGDeadline(e.target.value)} /></div>
      </div>
      <div style={{ marginTop: 12 }}><button type="submit" className="btn-ic"><Plus size={16} /> Criar meta</button></div>
    </form>
  </div>
  )}
  {goals.length === 0 ? <p className="muted">Nenhuma meta ainda. Crie a primeira acima.</p> : goals.map((g) => {
    const ratio = Number(g.target_amount) ? Number(g.saved_amount) / Number(g.target_amount) : 0;
    return (
      <div key={g.id} className="card">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <strong>{g.title}</strong>
          {canWrite && deleteButton("goal", g.id, "Excluir", () => void deleteGoal(g.id))}
        </div>
        <p>{brl(Number(g.saved_amount))} de {brl(Number(g.target_amount))} — {Math.round(ratio * 100)}%{g.deadline ? ` · prazo ${formatDateBr(g.deadline)}` : ""}</p>
        <div className="bar"><div style={{ width: `${Math.min(100, ratio * 100)}%` }} /></div>
        {(() => {
          // v1.22.0: progresso automático — mesma conta do bot
          // (renda − fixas − média variável, via GET /api/projection).
          // Enquanto a projeção carrega, mantém a linha simples.
          if (projection === null) {
            return <p className="muted">Faltam {brl(Math.max(0, Number(g.target_amount) - Number(g.saved_amount)))}.</p>;
          }
          if (!projection.hasIncome) {
            return <p className="muted">Informe sua renda mensal na aba Conta para eu calcular o progresso desta meta.</p>;
          }
          const net = (projection.monthlyIncome as number) - projection.fixedBillsMonthly - projection.variableMonthlyAverage;
          const p = computeGoalProgress(g, net, todayISO());
          const detail = goalProgressDetail(p);
          return <p className="muted">{detail.charAt(0).toUpperCase() + detail.slice(1)}</p>;
        })()}
        {canWrite && <GoalMove goal={g} onMove={(d) => void moveGoal(g, d)} />}
      </div>
    );
  })}
</>
  );
}

function GoalMove({ goal, onMove }: { goal: Goal; onMove: (delta: number) => void }) {
  const [amount, setAmount] = useState("");
  return (
    <div className="row">
      <input inputMode="decimal" placeholder="Valor (R$)" value={amount} onChange={(e) => setAmount(e.target.value)} style={{ maxWidth: 160 }} />
      <button onClick={() => { const v = Number(amount.replace(",", ".")); if (v > 0) { onMove(v); setAmount(""); } }}>Guardar</button>
      <button className="ghost" onClick={() => { const v = Number(amount.replace(",", ".")); if (v > 0) { onMove(-v); setAmount(""); } }}>Retirar</button>
      <span className="muted">A retirada nunca deixa o guardado abaixo de zero.</span>
    </div>
  );
}
