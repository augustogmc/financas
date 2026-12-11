"use client";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { supabase, createEphemeralClient } from "@/lib/supabase";
import type { LucideIcon } from "lucide-react";
import { monthKey, todayISO } from "@/lib/format";
import { DEFAULT_CATEGORIES, isEssentialCategory } from "@/lib/categories";
import { fetchAllTransactions } from "@/lib/fetchAllTransactions";
import { type MonthlyReport } from "../../telegram-bot/src/monthlyReport.js";
import type { AuditLog, Budget, FixedBill, Goal, Household, HouseholdMember, InstallmentPlan, Transaction, TransactionType } from "@/lib/types";

export type Tab = "resumo" | "lancamentos" | "orcamentos" | "metas" | "auditoria" | "conta" | "casa" | "contas-fixas" | "parcelas";

/** Projeção de saldo (v1.17.0): devolvida por GET /api/projection. */interface ProjectionData {
  hasIncome: boolean;
  hasHistory: boolean;
  currentBalance: number;
  monthlyIncome: number | null;
  fixedBillsMonthly: number;
  variableMonthlyAverage: number;
  monthsWithHistory: number;
  futureInstallments12: number;
  projected3: number;
  projected6: number;
  projected12: number;
}

/** Simulação "posso comprar isso?" (v1.18.0): devolvida por GET /api/simulate. */
interface SimulationData {
  hasIncome: boolean;
  amount: number;
  installments: number;
  installmentAmount: number;
  fits: boolean;
  remainingMonth: number;
  remainingDay: number;
  projected12WithPlan: number;
  suggestedInstallments: number | null;
  suggestedInstallmentAmount: number | null;
  projected12At48: number | null;
}

/** Recorrência detectada (v1.19.0): devolvida por GET /api/recurrences. */
interface RecurrenceData {
  name: string;
  amount: number;
  day: number;
  months: number;
  category: string;
}

/** Onboarding progressivo (v1.20.0): devolvido por GET /api/onboarding/progress. */
interface ProgressStepData {
  key: string;
  label: string;
  done: boolean;
  hint: string;
  tab: Tab;
}
interface OnboardingProgressData {
  done: number;
  total: number;
  steps: ProgressStepData[];
  nextStep: ProgressStepData | null;
}

/** Chama a API do back-end com o JWT da sessão (rotas /api/* exigem Bearer). */
async function apiFetch(path: string, init?: RequestInit): Promise<{ status: number; json: Record<string, unknown> }> {
  const { data: session } = await supabase.auth.getSession();
  const token = session.session?.access_token;
  const res = await fetch(path, {
    ...init,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(init?.headers ?? {}) },
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, json };
}

export function FinanceProvider({ email, children }: { email: string; children: React.ReactNode }) {
  const router = useRouter();
  // Mês inicial: ?mes=YYYY-MM (mês linkável, v1.30.0); senão o mês atual.
  const [month, setMonth] = useState(() => {
    if (typeof window !== "undefined") {
      const m = new URLSearchParams(window.location.search).get("mes");
      if (m && /^\d{4}-\d{2}$/.test(m)) return m;
    }
    return monthKey(new Date());
  });
  // Rota atual: recarregar ao navegar (v1.30.0, item 8 — listas
  // atualizam sem recarregar a página). Antes só Resumo/Metas
  // recarregavam ao trocar de aba; agora toda navegação recarrega.
  const pathname = usePathname();
  useEffect(() => { void load(); }, [pathname]); // eslint-disable-line react-hooks/exhaustive-deps
  // Refletir o mês na URL (?mes=YYYY-MM) para o mês ser linkável.
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    if (q.get("mes") !== month) {
      q.set("mes", month);
      router.replace(`${pathname}?${q.toString()}`, { scroll: false });
    }
  }, [month, pathname, router]);
  const [transactions, setTransactions] = useState<Transaction[]>([]);
  const [budgets, setBudgets] = useState<Budget[]>([]);
  const [goals, setGoals] = useState<Goal[]>([]);
  const [fixedBills, setFixedBills] = useState<FixedBill[]>([]);

  // Renda mensal (v1.15.0): por usuário; alimenta o "quanto posso gastar".
  const [monthlyIncome, setMonthlyIncome] = useState<number | null>(null);
  // Projeção de saldo (v1.17.0): null até o GET /api/projection responder.
  const [projection, setProjection] = useState<ProjectionData | null>(null);
  // Onboarding progressivo (v1.20.0): null até GET /api/onboarding/progress responder.
  const [progress, setProgress] = useState<OnboardingProgressData | null>(null);
  // Relatório mensal em recibo (v1.23.0): null até GET /api/monthly-report responder.
  const [monthlyReport, setMonthlyReport] = useState<MonthlyReport | null>(null);
  // Simulação "posso comprar isso?" (v1.18.0): null até o usuário simular.
  const [simAmount, setSimAmount] = useState("");
  const [simDesc, setSimDesc] = useState("");
  const [simCount, setSimCount] = useState("1");
  const [simResult, setSimResult] = useState<SimulationData | null>(null);
  const [simMsg, setSimMsg] = useState("");
  const [simLoading, setSimLoading] = useState(false);
  const [incomeInput, setIncomeInput] = useState("");
  const [incomeMsg, setIncomeMsg] = useState("");
  const [auditLogs, setAuditLogs] = useState<AuditLog[]>([]);
  const [auditLoading, setAuditLoading] = useState(false);
  const [loading, setLoading] = useState(true);
  // v1.31.0: true depois da primeira carga (mesmo com erro) — o Shell só
  // mostra "Carregando…" antes disso; em recargas de fundo o conteúdo
  // antigo fica na tela sem o texto no topo.
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [error, setError] = useState("");
  // Exportação CSV do mês (v1.24.0): baixa financas-YYYY-MM.csv.
  const [exportLoading, setExportLoading] = useState(false);
  const [exportMsg, setExportMsg] = useState("");
  // Conta: exportar tudo e excluir (v1.25.0).
  const [accountExportLoading, setAccountExportLoading] = useState(false);
  const [accountExportMsg, setAccountExportMsg] = useState("");
  const [deleteConfirm, setDeleteConfirm] = useState(false);
  const [deleteLoading, setDeleteLoading] = useState(false);
  const [deleteMsg, setDeleteMsg] = useState("");
  const [currentUserId, setCurrentUserId] = useState("");

  // Casa compartilhada (v1.4): os dados pertencem à casa; membros com
  // can_add=false só consultam (os formulários somem para eles).
  const [household, setHousehold] = useState<Household | null>(null);
  const [members, setMembers] = useState<HouseholdMember[]>([]);
  const [casaLoading, setCasaLoading] = useState(false);
  const [casaMsg, setCasaMsg] = useState("");
  const [inviteCanAdd, setInviteCanAdd] = useState(true);
  const [inviteUrl, setInviteUrl] = useState("");
  const [inviteExpires, setInviteExpires] = useState("");
  const [inviteCopied, setInviteCopied] = useState(false);

  // Vínculo do Telegram (v1.4): código gerado no app, usado no bot.
  const [linkCode, setLinkCode] = useState("");
  const [linkPassword, setLinkPassword] = useState("");
  const [linkExpires, setLinkExpires] = useState("");
  const [linkMsg, setLinkMsg] = useState("");
  const [linkLoading, setLinkLoading] = useState(false);

  const canWrite = household ? household.role === "owner" || household.can_add : true;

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

  // Contas fixas (v1.12.0)
  const [fbName, setFbName] = useState("");
  const [fbAmount, setFbAmount] = useState("");
  const [fbDueDay, setFbDueDay] = useState("10");
  const [fbCategory, setFbCategory] = useState("Moradia");
  const [fbMsg, setFbMsg] = useState("");
  const [pendingPay, setPendingPay] = useState<string | null>(null);

  // Parcelas (v1.13.0)
  const [installmentPlans, setInstallmentPlans] = useState<InstallmentPlan[]>([]);  const [ipDesc, setIpDesc] = useState("");
  // Recorrências detectadas (v1.19.0): null até GET /api/recurrences responder.
  const [recurrences, setRecurrences] = useState<RecurrenceData[]>([]);
  const [ipTotal, setIpTotal] = useState("");
  const [ipCount, setIpCount] = useState("12");
  const [ipStartDate, setIpStartDate] = useState(todayISO());
  const [ipCategory, setIpCategory] = useState("Moradia");
  const [ipMsg, setIpMsg] = useState("");

  // Confirmação inline de exclusão em dois passos (v1.7.2 — sem
  // window.confirm, que navegadores automatizados dispensam sozinhos e
  // nunca deixam a exclusão se concluir): o primeiro clique arma a
  // confirmação da linha; o segundo executa. Nada é excluído com um
  // clique só. Um único estado armado por vez: armar outra linha
  // desarma a anterior.
  type PendingDeleteLocal = { kind: "transaction" | "budget" | "budget_migrate" | "goal" | "member" | "fixed_bill" | "installment_plan"; id: string };
  const [pendingDelete, setPendingDelete] = useState<PendingDeleteLocal | null>(null);

  // Dividir transação (v1.21.0): formulário inline na aba Lançamentos.
  // splitTx é a despesa sendo dividida; cada parte tem categoria e
  // valor em texto (aceita vírgula, como os outros formulários).
  const [splitTx, setSplitTx] = useState<Transaction | null>(null);
  const [splitParts, setSplitParts] = useState<SplitPartForm[]>([]);
  const [splitMsg, setSplitMsg] = useState("");
  const [splitLoading, setSplitLoading] = useState(false);
  // Soma das partes em centavos — o servidor valida de novo; aqui só
  // habilita o botão quando fecha exata com o original.
  const splitSumCents = splitParts.reduce((s, p) => s + Math.round((Number(p.amount.replace(",", ".")) || 0) * 100), 0);
  const splitRemainingCents = splitTx ? Math.round(Number(splitTx.amount) * 100) - splitSumCents : 0;
  const splitReady = splitTx !== null
    && splitParts.length >= 2
    && splitParts.length <= 10
    && splitRemainingCents === 0
    && splitParts.every((p) => Number(p.amount.replace(",", ".")) > 0 && (DEFAULT_CATEGORIES as readonly string[]).includes(p.category));

  function openSplit(t: Transaction) {
    setSplitTx(t);
    setSplitParts([
      { category: t.category, amount: "" },
      { category: "Diversos", amount: "" },
    ]);
    setSplitMsg("");
  }

  async function submitSplit(e: React.FormEvent) {
    e.preventDefault();
    if (!splitTx || !splitReady) return;
    setSplitLoading(true);
    setSplitMsg("");
    const res = await apiFetch(`/api/transactions/${splitTx.id}/split`, {
      method: "POST",
      body: JSON.stringify({
        parts: splitParts.map((p) => ({ category: p.category, amount: Number(p.amount.replace(",", ".")) })),
      }),
    });
    setSplitLoading(false);
    if (res.status !== 200) {
      setSplitMsg(String(res.json.error ?? "Não consegui dividir o lançamento."));
      return;
    }
    setSplitTx(null);
    setSplitParts([]);
    await load();
  }
  function deleteButton(kind: PendingDelete["kind"], id: string, label: string, onDelete: () => void, opts?: { icon?: LucideIcon; iconLabel?: string; tone?: "danger" | "primary" }) {
    const armed = pendingDelete?.kind === kind && pendingDelete?.id === id;
    if (armed) {
      return (
        <span className="row">
          <button className="danger" onClick={() => { setPendingDelete(null); onDelete(); }}>Confirmar?</button>
          <button className="ghost" onClick={() => setPendingDelete(null)}>Cancelar</button>
        </span>
      );
    }
    if (opts?.icon) {
      const Icon = opts.icon;
      return (
        <button className="ghost icon-btn" aria-label={opts.iconLabel ?? label} title={label} onClick={() => setPendingDelete({ kind, id })}>
          <Icon size={16} />
        </button>
      );
    }
    // v1.31.0: tom primário para ações que NÃO são destrutivas (ex.: Migrar
    // um orçamento) — vermelho é só para excluir.
    return <button className={opts?.tone === "primary" ? undefined : "danger"} onClick={() => setPendingDelete({ kind, id })}>{label}</button>;
  }

  // Troca de senha (primeiro acesso: quem entra com a senha temporária troca aqui)
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [passMsg, setPassMsg] = useState("");

  // v1.26.1 — guarda contra corrida entre cargas: cada troca de mês
  // dispara load() (dois useEffect chamavam load, ver abaixo), e trocas
  // rápidas empilham mais cargas em voo. Cada load aguarda um
  // Promise.all de 10 requisições — a do relatório mensal é a mais
  // lenta (rota auditada no serverless) — e aplicava o resultado
  // incondicionalmente: uma carga do mês ANTERIOR terminando por último
  // sobrescrevia o estado com o mês anterior (o recibo mostrava o mês
  // errado). Só a carga mais recente pode aplicar o resultado; as
  // demais retornam sem tocar no estado. A carga mais recente é dona
  // do flag loading, então o retorno antecipado não mexe nele.
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const mySeq = ++loadSeq.current;
    setLoading(true); setError("");
    // v1.31.0: try/finally — se um fetch da carga falhar na rede, o await
    // lança e o setLoading(false) nunca rodava: o "Carregando…" ficava
    // preso no topo para sempre. Só a carga mais recente mexe no flag.
    try {
      const { data: sess } = await supabase.auth.getSession();
      const uid = sess.session?.user.id ?? "";
      const [{ data: tx, error: e1 }, { data: bd, error: e2 }, { data: gl, error: e3 }, { data: fb, error: e4 }, ipRes, { data: pf }, projRes, recRes, progRes, repRes] = await Promise.all([
        // v1.34.1: carga paginada sem teto (fetchAllTransactions) — o
        // .limit(1000) anterior deixava os lançamentos mais antigos fora
        // (incluindo a abertura do backfill) e o saldo da tela saía
        // errado. O shouldContinue aborta as páginas restantes se uma
        // carga mais recente começou (guarda de sequência).
        fetchAllTransactions<Transaction>(supabase, { shouldContinue: () => mySeq === loadSeq.current }),
        supabase.from("budgets").select("*").eq("month", month),
        supabase.from("goals").select("*").order("created_at", { ascending: true }),
        supabase.from("fixed_bills").select("*").order("due_day", { ascending: true }),
        apiFetch("/api/installments"),
        supabase.from("profiles").select("monthly_income").eq("id", uid).single(),
        apiFetch("/api/projection"),
        apiFetch("/api/recurrences"),
        apiFetch("/api/onboarding/progress"),
        apiFetch(`/api/monthly-report?month=${month}`),
      ]);
      if (mySeq !== loadSeq.current) return;
      const err = e1 ?? e2 ?? e3 ?? e4;
      if (err) setError(err.message);
      else {
        setTransactions((tx ?? []) as Transaction[]);
        setBudgets((bd ?? []) as Budget[]);
        setGoals((gl ?? []) as Goal[]);
        setFixedBills((fb ?? []) as FixedBill[]);
        setInstallmentPlans(Array.isArray(ipRes.json) ? (ipRes.json as InstallmentPlan[]) : []);
        setRecurrences(Array.isArray(recRes.json) ? (recRes.json as RecurrenceData[]) : []);
        const inc = (pf as { monthly_income: number | null } | null)?.monthly_income ?? null;
        setMonthlyIncome(inc);
        setIncomeInput(inc === null ? "" : String(inc).replace(".", ","));
        const pj = projRes.json as Partial<ProjectionData>;
        if (typeof pj.projected3 === "number") setProjection(pj as ProjectionData);
        const pg = progRes.json as Partial<OnboardingProgressData>;
        if (typeof pg.done === "number" && Array.isArray(pg.steps)) setProgress(pg as OnboardingProgressData);
        const rep = repRes.json as Partial<MonthlyReport>;
        if (typeof rep.month === "string" && typeof rep.balance === "number") setMonthlyReport(rep as MonthlyReport);
      }
    } catch (err) {
      if (mySeq === loadSeq.current) {
        setError(err instanceof Error ? err.message : "Não consegui carregar os dados.");
      }
    } finally {
      if (mySeq === loadSeq.current) {
        setLoading(false);
        setLoadedOnce(true);
      }
    }
  }, [month]);

  // v1.26.1 — ao trocar de mês, o recibo do mês anterior não pode
  // continuar na tela como se fosse o atual: zera o relatório para o
  // cartão mostrar "Carregando…" até a carga do mês novo responder.
  useEffect(() => { setMonthlyReport(null); }, [month]);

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

  useEffect(() => { if (pathname === "/auditoria") void loadAudit(); }, [pathname, loadAudit]);

  // Casa: carrega a casa e os membros (uma vez; atualiza ao abrir a aba).
  const loadHousehold = useCallback(async () => {
    setCasaLoading(true); setCasaMsg("");
    const me = await apiFetch("/api/households/me");
    if (me.status !== 200) { setError(String(me.json.error ?? "Não consegui carregar a casa.")); setCasaLoading(false); return; }
    setHousehold(me.json as unknown as Household);
    const list = await apiFetch("/api/households/members");
    if (list.status === 200) setMembers((list.json.members ?? []) as HouseholdMember[]);
    setCasaLoading(false);
  }, []);

  useEffect(() => { void loadHousehold(); }, [loadHousehold]);
  useEffect(() => { if (pathname === "/casa") void loadHousehold(); }, [pathname, loadHousehold]);
  useEffect(() => {
    void supabase.auth.getSession().then(({ data }) => setCurrentUserId(data.session?.user.id ?? ""));
  }, []);

  // Simulação "posso comprar isso?" (v1.18.0): só calcula, não salva
  // nada — nem lançamento, nem plano. O valor aceita formato
  // brasileiro ("2.000", "2.000,50").
  async function runSimulation(e: React.FormEvent) {
    e.preventDefault();
    setSimMsg(""); setSimResult(null);
    const amount = Number(simAmount.trim().replace(/\./g, "").replace(",", "."));
    const n = Number(simCount);
    if (!Number.isFinite(amount) || amount <= 0) { setSimMsg("Informe um valor maior que zero."); return; }
    if (!Number.isInteger(n) || n < 1 || n > 48) { setSimMsg("Parcelas de 1 a 48."); return; }
    setSimLoading(true);
    const res = await apiFetch(`/api/simulate?amount=${amount}&installments=${n}`);
    setSimLoading(false);
    if (res.status !== 200) { setSimMsg(String(res.json.error ?? "Não consegui simular.")); return; }
    setSimResult(res.json as unknown as SimulationData);
  }

  async function generateInvite(e: React.FormEvent) {
    e.preventDefault();
    setCasaMsg(""); setInviteUrl(""); setInviteCopied(false);
    const res = await apiFetch("/api/households/invites", {
      method: "POST",
      body: JSON.stringify({ can_add: inviteCanAdd }),
    });
    if (res.status !== 200) setCasaMsg(String(res.json.error ?? "Não consegui gerar o convite."));
    else {
      setInviteUrl(String(res.json.invite_url ?? ""));
      setInviteExpires(String(res.json.expires_at ?? ""));
      setCasaMsg("Convite gerado. Ele só pode ser usado uma vez.");
    }
  }

  async function copyInvite() {
    try { await navigator.clipboard.writeText(inviteUrl); setInviteCopied(true); }
    catch { setCasaMsg("Não consegui copiar. Selecione o link e copie manualmente."); }
  }

  async function toggleMemberCanAdd(m: HouseholdMember) {
    setCasaMsg("");
    const res = await apiFetch("/api/households/members", {
      method: "PATCH",
      body: JSON.stringify({ user_id: m.user_id, can_add: !m.can_add }),
    });
    if (res.status !== 200) setCasaMsg(String(res.json.error ?? "Não consegui mudar a permissão."));
    else await loadHousehold();
  }

  async function removeMember(m: HouseholdMember) {
    setCasaMsg("");
    const res = await apiFetch("/api/households/members", {
      method: "DELETE",
      body: JSON.stringify({ user_id: m.user_id }),
    });
    if (res.status !== 200) setCasaMsg(String(res.json.error ?? "Não consegui remover o membro."));
    else { setCasaMsg("Membro removido."); await loadHousehold(); }
  }

  // Vincular Telegram (v1.14.0): o bot ganha uma sessão PRÓPRIA do
  // Supabase, criada aqui com a senha do app (usada uma só vez, nunca
  // guardada). Compartilhar a sessão do app matava o vínculo: o Supabase
  // rotaciona o refresh token a cada renovação, então quando o app
  // renovava a sessão, a cópia guardada do bot morria — e vice-versa.
  // O cliente efêmero é descartado após o sign-in; NÃO dar signOut nele,
  // pois isso revogaria a sessão entregue ao bot.
  async function generateLinkCode(e?: React.FormEvent) {
    e?.preventDefault();
    setLinkMsg(""); setLinkCode(""); setLinkLoading(true);
    if (!linkPassword) { setLinkMsg("Digite sua senha do app para criar a sessão do bot."); setLinkLoading(false); return; }
    const botClient = createEphemeralClient();
    const { data, error } = await botClient.auth.signInWithPassword({ email, password: linkPassword });
    setLinkPassword("");
    const refreshToken = data.session?.refresh_token;
    if (error || !refreshToken) {
      setLinkMsg(error?.message === "Invalid login credentials" ? "Senha incorreta." : "Não consegui entrar para criar a sessão do bot. Confira a senha e tente de novo.");
      setLinkLoading(false);
      return;
    }
    const res = await apiFetch("/api/telegram/link-code", {
      method: "POST",
      body: JSON.stringify({ refresh_token: refreshToken }),
    });
    if (res.status !== 200) setLinkMsg(String(res.json.error ?? "Não consegui gerar o código."));
    else {
      setLinkCode(String(res.json.code ?? ""));
      setLinkExpires(String(res.json.expires_at ?? ""));
      setLinkMsg("Código gerado. Ele vale 10 minutos e só pode ser usado uma vez.");
    }
    setLinkLoading(false);
  }

  const monthTx = useMemo(
    () => transactions.filter((t) => t.date.startsWith(month)),
    [transactions, month]
  );
  const totalReceitas = monthTx.filter((t) => t.type === "receita").reduce((s, t) => s + Number(t.amount), 0);
  const totalDespesas = monthTx.filter((t) => t.type === "despesa").reduce((s, t) => s + Number(t.amount), 0);
  const totalEssenciais = monthTx.filter((t) => t.type === "despesa" && isEssentialCategory(t.category)).reduce((s, t) => s + Number(t.amount), 0);
  const totalNaoEssenciais = totalDespesas - totalEssenciais;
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
    const category = fCategory === "__custom" ? fCustomCategory.trim() || (fType === "receita" ? "Outros" : "Diversos") : fCategory;
    const { data: session } = await supabase.auth.getSession();
    const userId = session.session?.user.id;
    if (!userId || !household) { router.push("/login"); return; }
    const { error } = await supabase.from("transactions").insert({
      user_id: userId, household_id: household.id, type: fType, description: fDesc.trim(), amount, category, date: fDate,
    });
    if (error) setError(error.message);
    else { setFDesc(""); setFAmount(""); await load(); }
  }

  async function deleteTransaction(id: string) {
    const { error } = await supabase.from("transactions").delete().eq("id", id);
    if (error) setError(error.message); else await load();
  }

  /** Exportação CSV do mês (v1.24.0): baixa financas-YYYY-MM.csv
   * pela rota do back-end (JWT da sessão; RLS + JWT como as demais
   * rotas). O nome do arquivo vem do Content-Disposition. */
  async function exportCsv() {
    setExportMsg("");
    setExportLoading(true);
    try {
      const { data: session } = await supabase.auth.getSession();
      const token = session.session?.access_token;
      const res = await fetch(`/api/export?month=${month}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) {
        setExportMsg("Não consegui exportar o CSV agora.");
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `financas-${month}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      setExportMsg("Não consegui exportar o CSV agora.");
    } finally {
      setExportLoading(false);
    }
  }

  /** Exportar todos os dados (v1.25.0): baixa financas-dados.json
   * pela rota do back-end (JWT da sessão; RLS + JWT como as demais
   * rotas). O JSON só tem o que o usuário vê no app — sem tokens,
   * hashes ou senhas. */
  async function exportAccount() {
    setAccountExportMsg("");
    setAccountExportLoading(true);
    try {
      const { data: session } = await supabase.auth.getSession();
      const token = session.session?.access_token;
      const res = await fetch("/api/account/export", {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) {
        setAccountExportMsg("Não consegui exportar seus dados agora.");
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "financas-dados.json";
      a.click();
      URL.revokeObjectURL(url);
      setAccountExportMsg("Arquivo baixado: financas-dados.json.");
    } catch {
      setAccountExportMsg("Não consegui exportar seus dados agora.");
    } finally {
      setAccountExportLoading(false);
    }
  }

  /** Excluir a conta (v1.25.0): DELETE /api/account com confirmação
   * explícita. Depois de excluir (ou da tentativa), faz sign-out e
   * volta para o login. Se o Auth recusar apagar o login, avisa com
   * o fallback — sem inventar sucesso. */
  async function deleteAccount() {
    setDeleteMsg("");
    setDeleteLoading(true);
    try {
      const { data: session } = await supabase.auth.getSession();
      const token = session.session?.access_token;
      const res = await fetch("/api/account", {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ confirm: true }),
      });
      const r = (await res.json().catch(() => ({}))) as { error?: string; authDeleted?: boolean };
      if (!res.ok) {
        setDeleteMsg(r.error ?? "Não consegui excluir sua conta.");
        return;
      }
      if (r.authDeleted === false) {
        setDeleteMsg("Seus dados foram apagados. O login ficou sem dados — remova-o em Supabase > Authentication se quiser.");
      }
      setDeleteConfirm(false);
      await supabase.auth.signOut();
      router.push("/login");
    } catch {
      setDeleteMsg("Não consegui excluir sua conta.");
    } finally {
      setDeleteLoading(false);
    }
  }

  async function setBudget(e: React.FormEvent) {
    e.preventDefault();
    const limit = Number(bLimit.replace(",", "."));
    if (!(limit > 0)) { setError("Informe um limite maior que zero."); return; }
    const { data: session } = await supabase.auth.getSession();
    const userId = session.session?.user.id;
    if (!userId || !household) { router.push("/login"); return; }
    const { error } = await supabase.from("budgets").upsert(
      { user_id: userId, household_id: household.id, category: bCategory, monthly_limit: limit, month },
      { onConflict: "household_id,category,month" }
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
    if (!userId || !household) { router.push("/login"); return; }
    const { error } = await supabase.from("goals").insert({
      user_id: userId, household_id: household.id, title: gTitle.trim(), target_amount: target, saved_amount: 0,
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
    const { error } = await supabase.from("goals").delete().eq("id", id);
    if (error) setError(error.message); else await load();
  }

  // Contas fixas (v1.12.0): escrita passa pelo back-end (auditada);
  // a leitura é direta do Supabase, como orçamentos e metas.
  function fixedBillStatus(b: FixedBill): string {
    const today = todayISO();
    const thisMonth = today.slice(0, 7);
    if (b.last_paid_month === thisMonth) return "Paga neste mês ✓";
    const [y, m] = thisMonth.split("-").map(Number);
    const lastDay = new Date(y, m, 0).getDate();
    const due = new Date(y, m - 1, Math.min(b.due_day, lastDay));
    const now = new Date(today + "T00:00:00");
    const diff = Math.round((due.getTime() - now.getTime()) / 86_400_000);
    if (diff === 0) return "Vence hoje";
    if (diff > 0) return `Vence em ${diff} dia${diff === 1 ? "" : "s"}`;
    return `Vencida há ${-diff} dia${diff === -1 ? "" : "s"}`;
  }

  async function addFixedBill(e: React.FormEvent) {
    e.preventDefault();
    setFbMsg("");
    const amount = Number(fbAmount.replace(",", "."));
    const dueDay = Number(fbDueDay);
    if (!fbName.trim() || !(amount > 0) || !(dueDay >= 1 && dueDay <= 31)) {
      setFbMsg("Informe nome, valor maior que zero e dia do vencimento (1–31).");
      return;
    }
    const res = await apiFetch("/api/fixed-bills", {
      method: "POST",
      body: JSON.stringify({ name: fbName.trim(), amount, due_day: dueDay, category: fbCategory }),
    });
    if (res.status !== 200) setFbMsg(String(res.json.error ?? "Não consegui salvar a conta fixa."));
    else { setFbName(""); setFbAmount(""); setFbMsg("Conta fixa salva."); await load(); }
  }

  async function deleteFixedBill(id: string) {
    setFbMsg("");
    const res = await apiFetch(`/api/fixed-bills/${id}`, { method: "DELETE" });
    if (res.status !== 200) setFbMsg(String(res.json.error ?? "Não consegui excluir a conta fixa."));
    else await load();
  }

  async function payFixedBill(id: string) {
    setFbMsg("");
    const res = await apiFetch(`/api/fixed-bills/${id}/pay`, { method: "POST" });
    if (res.status !== 200) setFbMsg(String(res.json.error ?? "Não consegui registrar o pagamento."));
    else { setFbMsg("Pagamento registrado como lançamento de despesa."); await load(); }
  }

  async function testFixedBillReminder() {
    setFbMsg("");
    const res = await apiFetch("/api/fixed-bills/remind", { method: "POST" });
    if (res.status !== 200) setFbMsg(String(res.json.error ?? "Não consegui enviar o lembrete."));
    else {
      const bills = Number(res.json.bills ?? 0);
      setFbMsg(bills > 0 ? `Lembrete enviado no Telegram (${bills} conta${bills === 1 ? "" : "s"} vencendo).` : "Nenhuma conta vencendo nos próximos 3 dias — nada enviado.");
    }
  }

  // Recorrências (v1.19.0): cria a conta fixa sugerida pelo back-end
  // (auditada); ao recarregar, a linha some da lista porque o nome
  // dela passou a ser o de uma conta fixa.
  async function createFixedBillFromRecurrence(r: RecurrenceData) {
    setFbMsg("");
    const res = await apiFetch("/api/fixed-bills", {
      method: "POST",
      body: JSON.stringify({ name: r.name, amount: r.amount, due_day: r.day, category: r.category }),
    });
    if (res.status !== 200) setFbMsg(String(res.json.error ?? "Não consegui criar a conta fixa."));
    else { setFbMsg(`Conta fixa ${r.name} criada.`); await load(); }
  }

  // Parcelas (v1.13.0): escrita passa pelo back-end (auditada); a
  // listagem também (o progresso é calculado no servidor).
  async function addInstallmentPlan(e: React.FormEvent) {
    e.preventDefault();
    setIpMsg("");
    const total = Number(ipTotal.replace(",", "."));
    const count = Number(ipCount);
    if (!ipDesc.trim() || !(total > 0) || !Number.isInteger(count) || count < 2 || count > 48 || !/^\d{4}-\d{2}-\d{2}$/.test(ipStartDate)) {
      setIpMsg("Informe descrição, valor total maior que zero, de 2 a 48 parcelas e a data da 1ª parcela.");
      return;
    }
    const res = await apiFetch("/api/installments", {
      method: "POST",
      body: JSON.stringify({ description: ipDesc.trim(), total_amount: total, installments: count, category: ipCategory, start_date: ipStartDate }),
    });
    if (res.status !== 200) setIpMsg(String(res.json.error ?? "Não consegui salvar o parcelamento."));
    else { setIpDesc(""); setIpTotal(""); setIpMsg("Parcelamento salvo — as parcelas já aparecem nos meses certos."); await load(); }
  }

  async function deleteInstallmentPlan(id: string) {
    setIpMsg("");
    const res = await apiFetch(`/api/installments/${id}`, { method: "DELETE" });
    if (res.status !== 200) setIpMsg(String(res.json.error ?? "Não consegui excluir o plano."));
    else { setIpMsg("Plano excluído — as parcelas futuras foram apagadas; as já vencidas ficam."); await load(); }
  }

  // Renda mensal (v1.15.0): alimenta o "quanto posso gastar" no Resumo e
  // no bot. Só quem pode escrever na casa altera a própria renda.
  async function saveIncome(e: React.FormEvent) {
    e.preventDefault();
    setIncomeMsg("");
    const value = Number(incomeInput.replace(",", "."));
    if (!(value > 0)) { setIncomeMsg("Informe uma renda maior que zero."); return; }
    const res = await apiFetch("/api/profile/income", { method: "POST", body: JSON.stringify({ monthly_income: value }) });
    if (res.status !== 200) setIncomeMsg(String(res.json.error ?? "Não consegui salvar a renda."));
    else { setMonthlyIncome(value); setIncomeMsg("Renda salva."); await load(); }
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


  const value: FinanceContextValue = {
    email, month, setMonth, transactions, monthTx, budgets, goals, fixedBills,
    installmentPlans, recurrences, auditLogs, auditLoading, household, members,
    currentUserId, monthlyIncome, projection, progress, monthlyReport, loading, loadedOnce, error,
    canWrite, load, loadAudit, loadHousehold,
    totalReceitas, totalDespesas, totalEssenciais, totalNaoEssenciais, saldoMes,
    saldoAcumulado, byCategory, categoriesInUse,
    fType, setFType, fDesc, setFDesc, fAmount, setFAmount, fCategory, setFCategory,
    fCustomCategory, setFCustomCategory, fDate, setFDate, addTransaction, deleteTransaction,
    splitTx, setSplitTx, splitParts, setSplitParts, splitMsg, setSplitMsg, splitLoading, splitReady,
    splitRemainingCents, openSplit, submitSplit,
    exportCsv, exportLoading, exportMsg,
    bCategory, setBCategory, bLimit, setBLimit, setBudget, deleteBudget,
    gTitle, setGTitle, gTarget, setGTarget, gDeadline, setGDeadline, addGoal, moveGoal, deleteGoal,
    fbName, setFbName, fbAmount, setFbAmount, fbDueDay, setFbDueDay, fbCategory, setFbCategory,
    fbMsg, pendingPay, setPendingPay, fixedBillStatus, addFixedBill, deleteFixedBill,
    payFixedBill, testFixedBillReminder, createFixedBillFromRecurrence,
    ipDesc, setIpDesc, ipTotal, setIpTotal, ipCount, setIpCount, ipStartDate, setIpStartDate,
    ipCategory, setIpCategory, ipMsg, addInstallmentPlan, deleteInstallmentPlan,
    inviteCanAdd, setInviteCanAdd, inviteUrl, inviteExpires, inviteCopied, casaMsg,
    casaLoading, generateInvite, copyInvite, toggleMemberCanAdd, removeMember,
    newPassword, setNewPassword, confirmPassword, setConfirmPassword, passMsg,
    changePassword, incomeInput, setIncomeInput, incomeMsg, saveIncome, signOut,
    linkCode, linkPassword, setLinkPassword, linkExpires, linkMsg, linkLoading, generateLinkCode,
    accountExportLoading, accountExportMsg, exportAccount,
    deleteConfirm, setDeleteConfirm, deleteLoading, deleteMsg, setDeleteMsg, deleteAccount,
    simAmount, setSimAmount, simDesc, setSimDesc, simCount, setSimCount,
    simResult, simMsg, simLoading, runSimulation,
    deleteButton,
  };
  return <FinanceContext.Provider value={value}>{children}</FinanceContext.Provider>;
}

export interface FinanceContextValue {
  email: string;
  month: string; setMonth: (m: string) => void;
  transactions: Transaction[]; monthTx: Transaction[];
  budgets: Budget[]; goals: Goal[]; fixedBills: FixedBill[];
  installmentPlans: InstallmentPlan[]; recurrences: RecurrenceData[];
  auditLogs: AuditLog[]; auditLoading: boolean;
  household: Household | null; members: HouseholdMember[]; currentUserId: string;
  monthlyIncome: number | null; projection: ProjectionData | null;
  progress: OnboardingProgressData | null; monthlyReport: MonthlyReport | null;
  loading: boolean; loadedOnce: boolean; error: string; canWrite: boolean;
  load: () => Promise<void>; loadAudit: () => Promise<void>; loadHousehold: () => Promise<void>;
  totalReceitas: number; totalDespesas: number; totalEssenciais: number;
  totalNaoEssenciais: number; saldoMes: number; saldoAcumulado: number;
  byCategory: { category: string; total: number }[]; categoriesInUse: string[];
  fType: TransactionType; setFType: (v: TransactionType) => void;
  fDesc: string; setFDesc: (v: string) => void;
  fAmount: string; setFAmount: (v: string) => void;
  fCategory: string; setFCategory: (v: string) => void;
  fCustomCategory: string; setFCustomCategory: (v: string) => void;
  fDate: string; setFDate: (v: string) => void;
  addTransaction: (e: React.FormEvent) => Promise<void>;
  deleteTransaction: (id: string) => Promise<void>;
  splitTx: Transaction | null; setSplitTx: (v: Transaction | null) => void;
  splitParts: SplitPartForm[]; setSplitParts: (v: SplitPartForm[]) => void;
  splitMsg: string; setSplitMsg: (v: string) => void; splitLoading: boolean; splitReady: boolean; splitRemainingCents: number;
  openSplit: (t: Transaction) => void; submitSplit: (e: React.FormEvent) => Promise<void>;
  exportCsv: () => Promise<void>; exportLoading: boolean; exportMsg: string;
  bCategory: string; setBCategory: (v: string) => void;
  bLimit: string; setBLimit: (v: string) => void;
  setBudget: (e: React.FormEvent) => Promise<void>; deleteBudget: (id: string) => Promise<void>;
  gTitle: string; setGTitle: (v: string) => void;
  gTarget: string; setGTarget: (v: string) => void;
  gDeadline: string; setGDeadline: (v: string) => void;
  addGoal: (e: React.FormEvent) => Promise<void>;
  moveGoal: (goal: Goal, delta: number) => Promise<void>;
  deleteGoal: (id: string) => Promise<void>;
  fbName: string; setFbName: (v: string) => void;
  fbAmount: string; setFbAmount: (v: string) => void;
  fbDueDay: string; setFbDueDay: (v: string) => void;
  fbCategory: string; setFbCategory: (v: string) => void;
  fbMsg: string; pendingPay: string | null; setPendingPay: (v: string | null) => void;
  fixedBillStatus: (b: FixedBill) => string;
  addFixedBill: (e: React.FormEvent) => Promise<void>;
  deleteFixedBill: (id: string) => Promise<void>;
  payFixedBill: (id: string) => Promise<void>;
  testFixedBillReminder: () => Promise<void>;
  createFixedBillFromRecurrence: (r: RecurrenceData) => Promise<void>;
  ipDesc: string; setIpDesc: (v: string) => void;
  ipTotal: string; setIpTotal: (v: string) => void;
  ipCount: string; setIpCount: (v: string) => void;
  ipStartDate: string; setIpStartDate: (v: string) => void;
  ipCategory: string; setIpCategory: (v: string) => void;
  ipMsg: string;
  addInstallmentPlan: (e: React.FormEvent) => Promise<void>;
  deleteInstallmentPlan: (id: string) => Promise<void>;
  inviteCanAdd: boolean; setInviteCanAdd: (v: boolean) => void;
  inviteUrl: string; inviteExpires: string; inviteCopied: boolean;
  casaMsg: string; casaLoading: boolean;
  generateInvite: (e: React.FormEvent) => Promise<void>;
  copyInvite: () => Promise<void>;
  toggleMemberCanAdd: (m: HouseholdMember) => Promise<void>;
  removeMember: (m: HouseholdMember) => Promise<void>;
  newPassword: string; setNewPassword: (v: string) => void;
  confirmPassword: string; setConfirmPassword: (v: string) => void;
  passMsg: string; changePassword: (e: React.FormEvent) => Promise<void>;
  incomeInput: string; setIncomeInput: (v: string) => void;
  incomeMsg: string; saveIncome: (e: React.FormEvent) => Promise<void>;
  signOut: () => Promise<void>;
  linkCode: string; linkPassword: string; setLinkPassword: (v: string) => void;
  linkExpires: string; linkMsg: string; linkLoading: boolean;
  generateLinkCode: (e?: React.FormEvent) => Promise<void>;
  accountExportLoading: boolean; accountExportMsg: string;
  exportAccount: () => Promise<void>;
  deleteConfirm: boolean; setDeleteConfirm: (v: boolean) => void;
  deleteLoading: boolean; deleteMsg: string; setDeleteMsg: (v: string) => void; deleteAccount: () => Promise<void>;
  simAmount: string; setSimAmount: (v: string) => void;
  simDesc: string; setSimDesc: (v: string) => void;
  simCount: string; setSimCount: (v: string) => void;
  simResult: SimulationData | null; simMsg: string; simLoading: boolean;
  runSimulation: (e: React.FormEvent) => Promise<void>;
  deleteButton: (kind: PendingDelete["kind"], id: string, label: string, onDelete: () => void, opts?: { icon?: LucideIcon; iconLabel?: string; tone?: "danger" | "primary" }) => React.ReactNode;
}

const FinanceContext = createContext<FinanceContextValue | null>(null);

export function useFinance(): FinanceContextValue {
  const ctx = useContext(FinanceContext);
  if (!ctx) throw new Error("useFinance fora do FinanceProvider");
  return ctx;
}

/** Rota de cada aba (v1.30.0): a ordem nova é Resumo, Lançamentos,
 *  Contas fixas, Parcelas, Orçamentos, Metas, Casa, Auditoria, Conta. */
export const TAB_META: { id: Tab; label: string; href: string }[] = [
  { id: "resumo", label: "Resumo", href: "/resumo" },
  { id: "lancamentos", label: "Lançamentos", href: "/lancamentos" },
  { id: "contas-fixas", label: "Contas fixas", href: "/contas-fixas" },
  { id: "parcelas", label: "Parcelas", href: "/parcelas" },
  { id: "orcamentos", label: "Orçamentos", href: "/orcamentos" },
  { id: "metas", label: "Metas de economia", href: "/metas" },
  { id: "casa", label: "Casa", href: "/casa" },
  { id: "auditoria", label: "Auditoria", href: "/auditoria" },
  { id: "conta", label: "Conta", href: "/conta" },
];

export function tabHref(tab: Tab): string {
  return TAB_META.find((t) => t.id === tab)?.href ?? "/resumo";
}

export type SplitPartForm = { category: string; amount: string };
export type PendingDelete = { kind: "transaction" | "budget" | "budget_migrate" | "goal" | "member" | "fixed_bill" | "installment_plan"; id: string };
