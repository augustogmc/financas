"use client";
import { useMemo } from "react";
import Link from "next/link";
import { addMonths, brl } from "@/lib/format";
import { todayISO } from "@/lib/format";
import { formatMonthlyReport } from "../../../telegram-bot/src/monthlyReport.js";
import { useFinance, tabHref } from "@/components/finance";
import { BarChart, LineChart, PieChart } from "@/components/charts";
import { Calculator, Check, CheckCircle2, Circle, X } from "lucide-react";

export default function ResumoPage() {
const { monthTx, totalReceitas, totalDespesas, totalEssenciais, totalNaoEssenciais, saldoMes, saldoAcumulado, monthlyIncome, loading, fixedBills, month, projection, progress, monthlyReport, simAmount, setSimAmount, simDesc, setSimDesc, simCount, setSimCount, simResult, simMsg, simLoading, runSimulation, byCategory, transactions } = useFinance();
  // Evolução do saldo dia a dia no mês (v1.30.0): abre com o saldo
  // acumulado até o fim do mês anterior e soma o movimento de cada dia.
  const dailyBalance = useMemo(() => {
    const [y, m] = month.split("-").map(Number);
    const lastDay = new Date(y, m, 0).getDate();
    const current = month === todayISO().slice(0, 7);
    const endDay = current ? Number(todayISO().slice(8, 10)) : lastDay;
    const start = `${month}-01`;
    const opening = transactions
      .filter((t) => t.date < start)
      .reduce((s, t) => s + (t.type === "receita" ? Number(t.amount) : -Number(t.amount)), 0);
    const byDay = new Map<number, number>();
    for (const t of monthTx) {
      const d = Number(t.date.slice(8, 10));
      byDay.set(d, (byDay.get(d) ?? 0) + (t.type === "receita" ? Number(t.amount) : -Number(t.amount)));
    }
    const points = [];
    let bal = opening;
    for (let d = 1; d <= endDay; d++) {
      bal += byDay.get(d) ?? 0;
      points.push({ label: `dia ${d}`, value: bal });
    }
    return points;
  }, [transactions, monthTx, month]);
  // Receitas x despesas dos últimos 6 meses, incluindo o atual.
  const last6Months = useMemo(() => {
    const arr = [];
    for (let i = 5; i >= 0; i--) {
      const key = addMonths(month, -i);
      const [y, m] = key.split("-").map(Number);
      const label = new Date(y, m - 1, 1).toLocaleDateString("pt-BR", { month: "short" }).replace(".", "");
      const receitas = transactions.filter((t) => t.date.startsWith(key) && t.type === "receita").reduce((s, t) => s + Number(t.amount), 0);
      const despesas = transactions.filter((t) => t.date.startsWith(key) && t.type === "despesa").reduce((s, t) => s + Number(t.amount), 0);
      arr.push({ label, receitas, despesas });
    }
    return arr;
  }, [transactions, month]);
  return (
<>
  <div className="grid">
    <div className="card stat"><span className="muted">Saldo do mês</span><b className={saldoMes >= 0 ? "pos" : "neg"}>{brl(saldoMes)}</b></div>
    <div className="card stat"><span className="muted">Receitas</span><b className="pos">{brl(totalReceitas)}</b></div>
    <div className="card stat"><span className="muted">Despesas</span><b className="neg">{brl(totalDespesas)}</b></div>
    <div className="card stat"><span className="muted">Essenciais</span><b className="neg">{brl(totalEssenciais)}</b></div>
    <div className="card stat"><span className="muted">Não essenciais</span><b className="neg">{brl(totalNaoEssenciais)}</b></div>
    <div className="card stat"><span className="muted">Saldo acumulado</span><b>{brl(saldoAcumulado)}</b></div>
  </div>
  <div className="card">
    <h2>Evolução do saldo no mês</h2>
    <LineChart points={dailyBalance} />
    <p className="muted">Saldo acumulado dia a dia (receitas menos despesas).</p>
  </div>
  <div className="grid">
    <div className="card">
      <h2>Despesas por categoria</h2>
      <PieChart data={byCategory.map((c) => ({ label: c.category, value: c.total }))} />
    </div>
    <div className="card">
      <h2>Receitas x despesas — últimos 6 meses</h2>
      <BarChart data={last6Months} />
      <p className="muted"><span style={{ color: "var(--green)" }}>■</span> Receitas · <span style={{ color: "var(--red)" }}>■</span> Despesas</p>
    </div>
  </div>
  <div className="card">
    <h2>Quanto posso gastar</h2>
    {(() => {
      const unpaid = fixedBills.filter((b) => b.is_active && b.last_paid_month !== month).reduce((s, b) => s + Number(b.amount), 0);
      if (monthlyIncome === null) {
        // Enquanto carrega, a renda ainda é null — não mostrar o
        // aviso de "informe sua renda" antes dos dados chegarem.
        return loading
          ? <p className="muted">Carregando…</p>
          : <p className="muted">Informe sua renda mensal na aba Conta para eu calcular quanto você pode gastar por dia até o fim do mês.</p>;
      }
      const lastDay = new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0).getDate();
      const today = Number(todayISO().slice(8, 10));
      const daysLeft = month === todayISO().slice(0, 7) ? Math.max(1, lastDay - today + 1) : lastDay;
      const safeMonth = monthlyIncome - totalDespesas - unpaid;
      const safeDay = safeMonth / daysLeft;
      return (
        <>
          <p style={{ fontSize: 20, margin: "4px 0" }}>
            {safeMonth < 0 ? (
              <>O mês já está comprometido em <strong className="neg">{brl(-safeMonth)}</strong></>
            ) : (
              <><strong>{brl(safeDay)}</strong> por dia · <strong>{brl(safeMonth)}</strong> no mês</>
            )}
          </p>
          <p className="muted">Renda {brl(monthlyIncome)} − já gasto {brl(totalDespesas)} − contas a pagar {brl(unpaid)} · {daysLeft} {daysLeft === 1 ? "dia restante" : "dias restantes"} no mês.</p>
        </>
      );
    })()}
  </div>
  <div className="card">
    <h2>Seu progresso</h2>
    {(() => {
      // Enquanto carrega, o progresso ainda é null — não mostrar
      // erro antes dos dados chegarem (mesmo padrão da projeção).
      if (progress === null) {
        return loading
          ? <p className="muted">Carregando…</p>
          : <p className="muted">Não consegui carregar seu progresso.</p>;
      }
      if (progress.done >= progress.total) {
        return <p><strong><CheckCircle2 size={17} className="ic" color="var(--green)" /> Tudo configurado</strong> — {progress.done} de {progress.total} passos.</p>;
      }
      return (
        <>
          <p style={{ fontSize: 20, margin: "4px 0" }}><strong>{progress.done} de {progress.total} passos</strong></p>
          <div className="bar"><div style={{ width: `${(progress.done / progress.total) * 100}%` }} /></div>
          {progress.steps.map((s) => (
            <p key={s.key} style={{ margin: "6px 0" }}>
              {s.done ? <CheckCircle2 size={16} className="ic" color="var(--green)" /> : <Circle size={16} className="ic" color="var(--muted)" />}{" "}
              {s.done ? s.label : (
                <Link href={tabHref(s.tab)} style={{ color: "inherit", textDecoration: "underline" }}>{s.label}</Link>
              )}
            </p>
          ))}
          {progress.nextStep && <p className="muted">Próximo passo: {progress.nextStep.hint}.</p>}
        </>
      );
    })()}
  </div>
  <div className="card">
    <h2>Projeção de saldo</h2>
    {(() => {
      // Enquanto carrega, a projeção ainda é null — não mostrar o
      // aviso de "informe sua renda" antes dos dados chegarem.
      if (projection === null) {
        return loading
          ? <p className="muted">Carregando…</p>
          : <p className="muted">Não consegui carregar a projeção.</p>;
      }
      if (!projection.hasIncome) {
        return <p className="muted">Informe sua renda mensal na aba Conta para projetar seu saldo.</p>;
      }
      const line = (m: number, v: number) => (
        <p key={m} style={{ margin: "4px 0" }}>
          em {m} meses: <strong className={v < 0 ? "neg" : ""}>{brl(v)}</strong>
          {v < 0 ? " · saldo negativo" : ""}
        </p>
      );
      return (
        <>
          {line(3, projection.projected3)}
          {line(6, projection.projected6)}
          {line(12, projection.projected12)}
          <p className="muted">Renda {brl(projection.monthlyIncome as number)} − fixas {brl(projection.fixedBillsMonthly)} − média variável {brl(projection.variableMonthlyAverage)} / mês · parcelas futuras {brl(projection.futureInstallments12)}</p>
          {!projection.hasHistory && <p className="muted">Sem histórico de gastos — projeção só com renda e contas fixas.</p>}
        </>
      );
    })()}
  </div>
  <div className="card">
    <h2>Simular compra</h2>
    <form onSubmit={runSimulation} className="row">
      <input value={simAmount} onChange={(e) => setSimAmount(e.target.value)} placeholder="Valor (R$)" inputMode="decimal" style={{ width: 130 }} />
      <input value={simDesc} onChange={(e) => setSimDesc(e.target.value)} placeholder="Descrição (opcional)" style={{ width: 170 }} />
      <label>Parcelas <input type="number" min={1} max={48} value={simCount} onChange={(e) => setSimCount(e.target.value)} style={{ width: 64 }} /></label>
      <button type="submit" className="btn-ic" disabled={simLoading}><Calculator size={16} /> Simular</button>
    </form>
    {simMsg && <p className="neg">{simMsg}</p>}
    {simResult && (() => {
      const r = simResult;
      if (!r.hasIncome) {
        return <p className="muted">Informe sua renda mensal na aba Conta para simular uma compra.</p>;
      }
      const head = simDesc.trim() ? `${simDesc.trim()} — ` : "";
      if (r.fits) {
        return r.installments === 1 ? (
          <p>{head}Cabe <Check size={16} className="ic" color="var(--green)" /> — Sobram <strong>{brl(r.remainingMonth)}</strong> no mês (<strong>{brl(r.remainingDay)}</strong> por dia) depois da compra.</p>
        ) : (
          <p>{head}Cabe <Check size={16} className="ic" color="var(--green)" /> — Parcela de <strong>{brl(r.installmentAmount)}</strong>/mês · saldo em 12 meses ficaria <strong>{brl(r.projected12WithPlan)}</strong>.</p>
        );
      }
      const suggestion = r.suggestedInstallments !== null
        ? <>Em <strong>{r.suggestedInstallments}x</strong> a parcela seria <strong>{brl(r.suggestedInstallmentAmount as number)}</strong> e caberia.</>
        : r.projected12At48 !== null
          ? <>Nem em 48x cabe — o saldo em 12 meses ficaria <strong className="neg">{brl(r.projected12At48)}</strong>.</>
          : null;
      return (
        <p>{head}Não cabe <X size={16} className="ic" color="var(--red)" /> — {r.installments === 1
          ? <>Faltam <strong>{brl(-r.remainingMonth)}</strong> no mês para comprar à vista.</>
          : <>Em {r.installments}x o saldo em 12 meses ficaria <strong className="neg">{brl(r.projected12WithPlan)}</strong>.</>
        } {suggestion}</p>
      );
    })()}
  </div>
  <div className="card">
    <h2>Relatório mensal</h2>
    {(() => {
      // Enquanto carrega, o relatório ainda é null — não mostrar
      // erro antes dos dados chegarem (mesmo padrão da projeção).
      if (monthlyReport === null) {
        return loading
          ? <p className="muted">Carregando…</p>
          : <p className="muted">Não consegui carregar o relatório.</p>;
      }
      return <pre className="receipt">{formatMonthlyReport(monthlyReport, todayISO())}</pre>;
    })()}
  </div>
  <div className="card">
    <h2>Lançamentos recentes</h2>
    {monthTx.slice(0, 5).length === 0 ? <p className="muted">Nenhum lançamento neste mês.</p> : (
      <table><tbody>{monthTx.slice(0, 5).map((t) => (
        <tr key={t.id}><td>{t.date}</td><td>{t.description}</td><td>{t.category}</td>
          <td className={t.type === "receita" ? "pos" : "neg"}>{t.type === "receita" ? "+" : "−"} {brl(Number(t.amount))}</td></tr>
      ))}</tbody></table>
    )}
  </div>
</>
  );
}
