"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { supabase } from "@/lib/supabase";
import { addMonths, brl, monthKey, monthLabel, todayISO } from "@/lib/format";
import { DEFAULT_CATEGORIES, INCOME_CATEGORIES } from "@/lib/categories";
import type { AuditLog, Budget, Goal, Transaction, TransactionType } from "@/lib/types";

type Tab = "resumo" | "lancamentos" | "orcamentos" | "metas" | "auditoria" | "conta";

export default function Dashboard({ email }: { email: string }) {
  const router = useRouter();
  const [tab, setTab] = useState<Tab>("resumo");
  const [month, setMonth] = useState(() => monthKey(new Date()));
  const [transactions, setTransactions] = useState<Transaction[]>([]);
  const [budgets, setBudgets] = useState<Budget[]>([]);
  const [goals, setGoals] = useState<Goal[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLog[]>([]);
  const [auditLoading, setAuditLoading] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [filterType, setFilterType] = useState<"todos" | TransactionType>("todos");
  const [filterCategory, setFilterCategory] = useState("todas");

  // Formulário de lançamento
  const [fType, setFType] = useState<TransactionType>("despesa");
  const [fDesc, setFDesc] = useState("");
  const [fAmount, setFAmount] = useState("");
  const [fCategory, setFCategory] = useState("Moradia");
  const [fCustomCategory, setFCustomCategory] = useState("");
  const [fDate, setFDate] = useState(todayISO());

  // Formulário de orçamento
  const [bCategory, setBCategory] = useState("Moradia");
  const [bLimit, setBLimit] = useState("");

  // Formulário de meta
  const [gTitle, setGTitle] = useState("");
  const [gTarget, setGTarget] = useState("");
  const [gDeadline, setGDeadline] = useState("");

  // Troca de senha (primeiro acesso: quem entra com a senha temporária troca aqui)
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [passMsg, setPassMsg] = useState("");

  const load = useCallback(async () => {
    setLoading(true); setError("");
    const [{ data: tx, error: e1 }, { data: bd, error: e2 }, { data: gl, error: e3 }] = await Promise.all([
      supabase.from("transactions").select("*").order("date", { ascending: false }).limit(1000),
      supabase.from("budgets").select("*").eq("month", month),
      supabase.from("goals").select("*").order("created_at", { ascending: true }),
    ]);
    const err = e1 ?? e2 ?? e3;
    if (err) setError(err.message);
    else {
      setTransactions((tx ?? []) as Transaction[]);
      setBudgets((bd ?? []) as Budget[]);
      setGoals((gl ?? []) as Goal[]);
    }
    setLoading(false);
  }, [month]);

  useEffect(() => { void load(); }, [load]);

  // Auditoria: só as linhas do próprio usuário (RLS). O frontend lê
  // direto do Supabase, como já faz com lançamentos — o backend grava,
  // o frontend só mostra. Ações do frontend NÃO entram aqui: o log
  // cobre apenas ações feitas via MCP -> backend.
  const loadAudit = useCallback(async () => {
    setAuditLoading(true);
    const { data, error } = await supabase.from("audit_logs")
      .select("*").order("created_at", { ascending: false }).limit(200);
    if (error) setError(error.message);
    else setAuditLogs((data ?? []) as AuditLog[]);
    setAuditLoading(false);
  }, []);

  useEffect(() => { if (tab === "auditoria") void loadAudit(); }, [tab, loadAudit]);

  const monthTx = useMemo(
    () => transactions.filter((t) => t.date.startsWith(month)),
    [transactions, month]
  );
  const totalReceitas = monthTx.filter((t) => t.type === "receita").reduce((s, t) => s + Number(t.amount), 0);
  const totalDespesas = monthTx.filter((t) => t.type === "despesa").reduce((s, t) => s + Number(t.amount), 0);
  const saldoMes = totalReceitas - totalDespesas;
  const saldoAcumulado = useMemo(() => {
    const end = `${month}-31`;
    return transactions.filter((t) => t.date <= end).reduce(
      (s, t) => s + (t.type === "receita" ? Number(t.amount) : -Number(t.amount)), 0);
  }, [transactions, month]);
  const byCategory = useMemo(() => {
    const map = new Map<string, number>();
    for (const t of monthTx) if (t.type === "despesa") map.set(t.category, (map.get(t.category) ?? 0) + Number(t.amount));
    return [...map.entries()].map(([category, total]) => ({ category, total })).sort((a, b) => b.total - a.total);
  }, [monthTx]);

  const categoriesInUse = useMemo(
    () => [...new Set([...DEFAULT_CATEGORIES, ...transactions.map((t) => t.category)])],
    [transactions]
  );

  async function addTransaction(e: React.FormEvent) {
    e.preventDefault();
    const amount = Number(fAmount.replace(",", "."));
    if (!fDesc.trim() || !(amount > 0)) { setError("Informe descrição e um valor maior que zero."); return; }
    const category = fCategory === "__custom" ? fCustomCategory.trim() || "Outros" : fCategory;
    const { data: session } = await supabase.auth.getSession();
    const userId = session.session?.user.id;
    if (!userId) { router.push("/login"); return; }
    const { error } = await supabase.from("transactions").insert({
      user_id: userId, type: fType, description: fDesc.trim(), amount, category, date: fDate,
    });
    if (error) setError(error.message);
    else { setFDesc(""); setFAmount(""); await load(); }
  }

  async function deleteTransaction(id: string) {
    if (!confirm("Excluir este lançamento?")) return;
    const { error } = await supabase.from("transactions").delete().eq("id", id);
    if (error) setError(error.message); else await load();
  }

  async function setBudget(e: React.FormEvent) {
    e.preventDefault();
    const limit = Number(bLimit.replace(",", "."));
    if (!(limit > 0)) { setError("Informe um limite maior que zero."); return; }
    const { data: session } = await supabase.auth.getSession();
    const userId = session.session?.user.id;
    if (!userId) { router.push("/login"); return; }
    const { error } = await supabase.from("budgets").upsert(
      { user_id: userId, category: bCategory, monthly_limit: limit, month },
      { onConflict: "user_id,category,month" }
    );
    if (error) setError(error.message); else { setBLimit(""); await load(); }
  }

  async function deleteBudget(id: string) {
    const { error } = await supabase.from("budgets").delete().eq("id", id);
    if (error) setError(error.message); else await load();
  }

  async function addGoal(e: React.FormEvent) {
    e.preventDefault();
    const target = Number(gTarget.replace(",", "."));
    if (!gTitle.trim() || !(target > 0)) { setError("Informe o título e um valor alvo maior que zero."); return; }
    const { data: session } = await supabase.auth.getSession();
    const userId = session.session?.user.id;
    if (!userId) { router.push("/login"); return; }
    const { error } = await supabase.from("goals").insert({
      user_id: userId, title: gTitle.trim(), target_amount: target, saved_amount: 0,
      deadline: gDeadline || null,
    });
    if (error) setError(error.message); else { setGTitle(""); setGTarget(""); setGDeadline(""); await load(); }
  }

  async function moveGoal(goal: Goal, delta: number) {
    const next = Math.max(0, Number(goal.saved_amount) + delta);
    const { error } = await supabase.from("goals").update({ saved_amount: next }).eq("id", goal.id);
    if (error) setError(error.message); else await load();
  }

  async function deleteGoal(id: string) {
    if (!confirm("Excluir esta meta?")) return;
    const { error } = await supabase.from("goals").delete().eq("id", id);
    if (error) setError(error.message); else await load();
  }

  async function signOut() {
    await supabase.auth.signOut();
    router.push("/login");
  }

  async function changePassword(e: React.FormEvent) {
    e.preventDefault();
    setPassMsg("");
    if (newPassword.length < 6) { setPassMsg("A nova senha precisa ter pelo menos 6 caracteres."); return; }
    if (newPassword !== confirmPassword) { setPassMsg("As senhas não conferem."); return; }
    const { error } = await supabase.auth.updateUser({ password: newPassword });
    if (error) setPassMsg(error.message);
    else { setPassMsg("Senha trocada com sucesso."); setNewPassword(""); setConfirmPassword(""); }
  }

  const filtered = monthTx.filter((t) =>
    (filterType === "todos" || t.type === filterType) &&
    (filterCategory === "todas" || t.category === filterCategory)
  );

  return (
    <main>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <div><h1 style={{ margin: 0 }}>Gerenciamento Financeiro</h1><p className="muted" style={{ margin: "4px 0" }}>{email}</p></div>
        <button className="ghost" onClick={signOut}>Sair</button>
      </div>

      <div className="row card">
        <button className="ghost" onClick={() => setMonth(addMonths(month, -1))}>‹ Mês anterior</button>
        <strong>{monthLabel(month)}</strong>
        <button className="ghost" onClick={() => setMonth(addMonths(month, 1))}>Próximo mês ›</button>
        <button className="ghost" onClick={() => setMonth(monthKey(new Date()))}>Mês atual</button>
      </div>

      <nav className="tabs">
        {(["resumo", "lancamentos", "orcamentos", "metas", "auditoria", "conta"] as Tab[]).map((t) => (
          <button key={t} className={tab === t ? "active" : ""} onClick={() => setTab(t)}>
            {t === "resumo" ? "Resumo" : t === "lancamentos" ? "Lançamentos" : t === "orcamentos" ? "Orçamentos" : t === "metas" ? "Metas de economia" : t === "auditoria" ? "Auditoria" : "Conta"}
          </button>
        ))}
      </nav>

      {error && <p className="neg">{error}</p>}
      {loading && <p>Carregando…</p>}

      {tab === "resumo" && (
        <>
          <div className="grid">
            <div className="card stat"><span className="muted">Saldo do mês</span><b className={saldoMes >= 0 ? "pos" : "neg"}>{brl(saldoMes)}</b></div>
            <div className="card stat"><span className="muted">Receitas</span><b className="pos">{brl(totalReceitas)}</b></div>
            <div className="card stat"><span className="muted">Despesas</span><b className="neg">{brl(totalDespesas)}</b></div>
            <div className="card stat"><span className="muted">Saldo acumulado</span><b>{brl(saldoAcumulado)}</b></div>
          </div>
          <div className="card">
            <h2>Despesas por categoria</h2>
            {byCategory.length === 0 ? <p className="muted">Nenhuma despesa neste mês.</p> : byCategory.map((c) => (
              <div key={c.category} style={{ margin: "8px 0" }}>
                <div className="row" style={{ justifyContent: "space-between" }}><span>{c.category}</span><strong>{brl(c.total)}</strong></div>
                <div className="bar"><div style={{ width: `${totalDespesas ? (c.total / totalDespesas) * 100 : 0}%` }} /></div>
              </div>
            ))}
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
      )}

      {tab === "lancamentos" && (
        <>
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
              <div style={{ marginTop: 12 }}><button type="submit">Adicionar</button></div>
            </form>
          </div>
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
            </div>
            {filtered.length === 0 ? <p className="muted">Nenhum lançamento com esses filtros.</p> : (
              <table><thead><tr><th>Data</th><th>Descrição</th><th>Categoria</th><th>Valor</th><th /></tr></thead>
                <tbody>{filtered.map((t) => (
                  <tr key={t.id}><td>{t.date}</td><td>{t.description}</td><td>{t.category}</td>
                    <td className={t.type === "receita" ? "pos" : "neg"}>{t.type === "receita" ? "+" : "−"} {brl(Number(t.amount))}</td>
                    <td><button className="danger" onClick={() => void deleteTransaction(t.id)}>Excluir</button></td></tr>
                ))}</tbody></table>
            )}
          </div>
        </>
      )}

      {tab === "orcamentos" && (
        <>
          <div className="card">
            <h2>Definir limite mensal — {monthLabel(month)}</h2>
            <form onSubmit={setBudget}>
              <div className="grid">
                <div><label>Categoria</label><select value={bCategory} onChange={(e) => setBCategory(e.target.value)}>{DEFAULT_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}</select></div>
                <div><label>Limite mensal (R$)</label><input inputMode="decimal" required placeholder="0,00" value={bLimit} onChange={(e) => setBLimit(e.target.value)} /></div>
              </div>
              <div style={{ marginTop: 12 }}><button type="submit">Salvar limite</button></div>
            </form>
          </div>
          <div className="card">
            <h2>Orçamentos do mês</h2>
            {budgets.length === 0 ? <p className="muted">Nenhum limite definido para este mês.</p> : budgets.map((b) => {
              const spent = monthTx.filter((t) => t.type === "despesa" && t.category === b.category).reduce((s, t) => s + Number(t.amount), 0);
              const ratio = Number(b.monthly_limit) ? spent / Number(b.monthly_limit) : 0;
              const over = spent > Number(b.monthly_limit);
              return (
                <div key={b.id} style={{ margin: "12px 0" }}>
                  <div className="row" style={{ justifyContent: "space-between" }}>
                    <span><strong>{b.category}</strong> — {brl(spent)} de {brl(Number(b.monthly_limit))}</span>
                    <button className="danger" onClick={() => void deleteBudget(b.id)}>Excluir</button>
                  </div>
                  <div className={`bar ${over ? "over" : ""}`}><div style={{ width: `${Math.min(100, ratio * 100)}%` }} /></div>
                  {over && <p className="neg">Estourou o orçamento em {brl(spent - Number(b.monthly_limit))}.</p>}
                </div>
              );
            })}
          </div>
        </>
      )}

      {tab === "metas" && (
        <>
          <div className="card">
            <h2>Nova meta de economia</h2>
            <form onSubmit={addGoal}>
              <div className="grid">
                <div><label>Título</label><input required value={gTitle} onChange={(e) => setGTitle(e.target.value)} placeholder="Ex.: Reserva de emergência" /></div>
                <div><label>Valor alvo (R$)</label><input inputMode="decimal" required placeholder="0,00" value={gTarget} onChange={(e) => setGTarget(e.target.value)} /></div>
                <div><label>Prazo (opcional)</label><input type="date" value={gDeadline} onChange={(e) => setGDeadline(e.target.value)} /></div>
              </div>
              <div style={{ marginTop: 12 }}><button type="submit">Criar meta</button></div>
            </form>
          </div>
          {goals.length === 0 ? <p className="muted">Nenhuma meta ainda. Crie a primeira acima.</p> : goals.map((g) => {
            const ratio = Number(g.target_amount) ? Number(g.saved_amount) / Number(g.target_amount) : 0;
            return (
              <div key={g.id} className="card">
                <div className="row" style={{ justifyContent: "space-between" }}>
                  <strong>{g.title}</strong>
                  <button className="danger" onClick={() => void deleteGoal(g.id)}>Excluir</button>
                </div>
                <p>{brl(Number(g.saved_amount))} de {brl(Number(g.target_amount))} — {Math.round(ratio * 100)}%{g.deadline ? ` · prazo ${g.deadline}` : ""}</p>
                <div className="bar"><div style={{ width: `${Math.min(100, ratio * 100)}%` }} /></div>
                <p className="muted">Faltam {brl(Math.max(0, Number(g.target_amount) - Number(g.saved_amount)))}.</p>
                <GoalMove goal={g} onMove={(d) => void moveGoal(g, d)} />
              </div>
            );
          })}
        </>
      )}

      {tab === "conta" && (
        <div className="card">
          <h2>Conta — {email}</h2>
          <p className="muted">
            No primeiro acesso, troque a senha temporária por uma senha só sua.
            Cada usuário só vê os próprios dados.
          </p>
          <form onSubmit={changePassword}>
            <label>Nova senha</label>
            <input type="password" required minLength={6} value={newPassword} onChange={(e) => setNewPassword(e.target.value)} />
            <label>Confirmar nova senha</label>
            <input type="password" required minLength={6} value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)} />
            {passMsg && <p>{passMsg}</p>}
            <div style={{ marginTop: 12 }}><button type="submit">Trocar senha</button></div>
          </form>
        </div>
      )}

      {tab === "auditoria" && (
        <div className="card">
          <h2>Auditoria — ações feitas via MCP</h2>
          <p className="muted">
            Cada ação de uma IA pelo MCP passa pelo backend e grava uma linha aqui:
            quem, quando, qual ferramenta e o resultado. Ações feitas direto no
            painel não entram neste log. O log é somente leitura e não pode ser
            alterado nem apagado.
          </p>
          <button className="ghost" onClick={() => void loadAudit()}>Atualizar</button>
          {auditLoading && <p>Carregando…</p>}
          {auditLogs.length === 0 && !auditLoading ? <p className="muted">Nenhuma ação via MCP registrada ainda.</p> : (
            <table><thead><tr><th>Quando</th><th>Ação</th><th>Entidade</th><th>Status</th><th>Detalhe</th></tr></thead>
              <tbody>{auditLogs.map((a) => (
                <tr key={a.id}>
                  <td>{new Date(a.created_at).toLocaleString("pt-BR")}</td>
                  <td>{a.tool}</td>
                  <td>{a.entity_type}{a.entity_id ? ` · ${a.entity_id.slice(0, 8)}…` : ""}</td>
                  <td className={a.status === "success" ? "pos" : "neg"}>{a.status === "success" ? "ok" : "erro"}</td>
                  <td>{a.error ?? ""}</td>
                </tr>
              ))}</tbody></table>
          )}
        </div>
      )}
    </main>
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
