"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { supabase, createEphemeralClient } from "@/lib/supabase";
import { addMonths, brl, monthKey, monthLabel, todayISO } from "@/lib/format";
import { DEFAULT_CATEGORIES, INCOME_CATEGORIES, isEssentialCategory } from "@/lib/categories";
import { computeGoalProgress, formatDateBr, goalProgressDetail } from "../../telegram-bot/src/goalProgress.js";
import { formatMonthlyReport, type MonthlyReport } from "../../telegram-bot/src/monthlyReport.js";
import type { AuditLog, Budget, FixedBill, Goal, Household, HouseholdMember, InstallmentPlan, Transaction, TransactionType } from "@/lib/types";
import { ArrowLeftRight, Calculator, CalendarClock, Check, CheckCircle2, Circle, CreditCard, Download, KeyRound, LayoutDashboard, Link2, Menu, Moon, PiggyBank, Plus, Save, ScrollText, Sun, Target, UserCog, Users, Wallet, X, type LucideIcon } from "lucide-react";

type Tab = "resumo" | "lancamentos" | "orcamentos" | "metas" | "auditoria" | "conta" | "casa" | "contas-fixas" | "parcelas";

/** Abas com ícone de linha (v1.28.0, lucide): rótulos inalterados. */
const TAB_META: { id: Tab; label: string; Icon: LucideIcon }[] = [
  { id: "resumo", label: "Resumo", Icon: LayoutDashboard },
  { id: "lancamentos", label: "Lançamentos", Icon: ArrowLeftRight },
  { id: "orcamentos", label: "Orçamentos", Icon: Wallet },
  { id: "metas", label: "Metas de economia", Icon: Target },
  { id: "contas-fixas", label: "Contas fixas", Icon: CalendarClock },
  { id: "parcelas", label: "Parcelas", Icon: CreditCard },
  { id: "auditoria", label: "Auditoria", Icon: ScrollText },
  { id: "casa", label: "Casa", Icon: Users },
  { id: "conta", label: "Conta", Icon: UserCog },
];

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

export default function Dashboard({ email }: { email: string }) {
  const router = useRouter();
  const [tab, setTab] = useState<Tab>("resumo");
  const [month, setMonth] = useState(() => monthKey(new Date()));
  // Tema claro/escuro (v1.27.0): padrão escuro; o script do layout já
  // aplicou a escolha salva em localStorage antes da primeira pintura —
  // aqui só sincronizamos o estado do React com o <html>.
  const [theme, setTheme] = useState<"dark" | "light">("dark");
  useEffect(() => {
    const t = document.documentElement.getAttribute("data-theme");
    if (t === "light" || t === "dark") setTheme(t);
  }, []);
  function toggleTheme() {
    const next = theme === "dark" ? "light" : "dark";
    setTheme(next);
    document.documentElement.setAttribute("data-theme", next);
    try { localStorage.setItem("financas-theme", next); } catch { /* sem storage: a troca vale só nesta sessão */ }
  }
  // Menu mobile (v1.29.0): no desktop a sidebar é fixa e sempre visível;
  // no mobile (<900px) ela vira drawer, aberto pelo sanduíche e fechado
  // pelo overlay, por toque numa aba, pelo sanduíche de novo ou por Escape.
  const [menuAberto, setMenuAberto] = useState(false);
  useEffect(() => {
    if (!menuAberto) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setMenuAberto(false); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [menuAberto]);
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
  const [error, setError] = useState("");
  const [filterType, setFilterType] = useState<"todos" | TransactionType>("todos");
  const [filterCategory, setFilterCategory] = useState("todas");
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
  type PendingDelete = { kind: "transaction" | "budget" | "goal" | "member" | "fixed_bill" | "installment_plan"; id: string };
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null);

  // Dividir transação (v1.21.0): formulário inline na aba Lançamentos.
  // splitTx é a despesa sendo dividida; cada parte tem categoria e
  // valor em texto (aceita vírgula, como os outros formulários).
  type SplitPartForm = { category: string; amount: string };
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
  function deleteButton(kind: PendingDelete["kind"], id: string, label: string, onDelete: () => void) {
    const armed = pendingDelete?.kind === kind && pendingDelete?.id === id;
    if (armed) {
      return (
        <span className="row">
          <button className="danger" onClick={() => { setPendingDelete(null); onDelete(); }}>Confirmar?</button>
          <button className="ghost" onClick={() => setPendingDelete(null)}>Cancelar</button>
        </span>
      );
    }
    return <button className="danger" onClick={() => setPendingDelete({ kind, id })}>{label}</button>;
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
    const { data: sess } = await supabase.auth.getSession();
    const uid = sess.session?.user.id ?? "";
    const [{ data: tx, error: e1 }, { data: bd, error: e2 }, { data: gl, error: e3 }, { data: fb, error: e4 }, ipRes, { data: pf }, projRes, recRes, progRes, repRes] = await Promise.all([
      supabase.from("transactions").select("*").order("date", { ascending: false }).limit(1000),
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
    setLoading(false);
  }, [month]);

  // v1.26.1 — ao trocar de mês, o recibo do mês anterior não pode
  // continuar na tela como se fosse o atual: zera o relatório para o
  // cartão mostrar "Carregando…" até a carga do mês novo responder.
  useEffect(() => { setMonthlyReport(null); }, [month]);

  useEffect(() => { void load(); }, [load]);

  // Resumo: recarregar ao voltar para a aba — a projeção vem de
  // GET /api/projection e ficava desatualizada quando o dado mudava
  // fora do app (ex.: plano criado pelo bot), até recarregar a página
  // (achado na validação da v1.17.1). Vale também para Metas, cujo
  // progresso automático (v1.22.0) usa a mesma projeção.
  // v1.26.1: este efeito depende só de [tab] — antes incluía `load`,
  // então cada troca de mês disparava UMA SEGUNDA carga concorrente
  // junto com o efeito de [load] acima (a corrida que deixava o recibo
  // um mês atrasado). A troca de mês já é coberta pelo efeito de
  // [load]; aqui só importa a troca de aba, e o `load` executado é o
  // do render atual, com o mês atual.
  useEffect(() => { if (tab === "resumo" || tab === "metas") void load(); }, [tab]); // eslint-disable-line react-hooks/exhaustive-deps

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
  useEffect(() => { if (tab === "casa") void loadHousehold(); }, [tab, loadHousehold]);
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

  const filtered = monthTx.filter((t) =>
    (filterType === "todos" || t.type === filterType) &&
    (filterCategory === "todas" || t.category === filterCategory)
  );

  return (
    <div className="shell">
      <div className="topbar">
        <button className="ghost icon-btn" aria-label="Abrir menu" aria-expanded={menuAberto} onClick={() => setMenuAberto(!menuAberto)}><Menu size={20} /></button>
        <strong>Gerenciamento Financeiro</strong>
      </div>
      {menuAberto && <div className="overlay" onClick={() => setMenuAberto(false)} />}
      <aside className={`sidebar${menuAberto ? " open" : ""}`}>
        <div className="brand"><PiggyBank size={22} /> <span>Gerenciamento Financeiro</span></div>
        <nav className="tabs">
          {TAB_META.map(({ id, label, Icon }) => (
            <button key={id} className={tab === id ? "active" : ""} onClick={() => { setTab(id); setMenuAberto(false); }}>
              <Icon size={17} /> {label}
            </button>
          ))}
        </nav>
        <div className="sidebar-footer">
          <p className="muted sidebar-email">{email}</p>
          <div className="row">
            <button className="ghost btn-ic" onClick={toggleTheme}>{theme === "dark" ? <><Sun size={16} /> Claro</> : <><Moon size={16} /> Escuro</>}</button>
            <button className="ghost" onClick={signOut}>Sair</button>
          </div>
        </div>
      </aside>
      <main>
        <div className="row card">
          <button className="ghost" onClick={() => setMonth(addMonths(month, -1))}>‹ Mês anterior</button>
          <strong>{monthLabel(month)}</strong>
          <button className="ghost" onClick={() => setMonth(addMonths(month, 1))}>Próximo mês ›</button>
          <button className="ghost" onClick={() => setMonth(monthKey(new Date()))}>Mês atual</button>
        </div>

      {error && <p className="neg">{error}</p>}
      {loading && <p>Carregando…</p>}
      {household && !canWrite && (
        <p className="card">Você só pode consultar esta casa — adicionar, editar ou excluir está liberado só para quem o dono autorizou.</p>
      )}

      {tab === "resumo" && (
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
                        <button type="button" onClick={() => setTab(s.tab)} style={{ background: "none", border: "none", padding: 0, cursor: "pointer", color: "inherit", font: "inherit", textDecoration: "underline" }}>{s.label}</button>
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
            <h2>Despesas por categoria</h2>
            {byCategory.length === 0 ? <p className="muted">Nenhuma despesa neste mês.</p> : byCategory.map((c) => (
              <div key={c.category} style={{ margin: "8px 0" }}>
                <div className="row" style={{ justifyContent: "space-between" }}><span>{c.category} <span className="muted">· {isEssentialCategory(c.category) ? "essencial" : "não essencial"}</span></span><strong>{brl(c.total)}</strong></div>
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
              <button className="ghost" onClick={() => void exportCsv()} disabled={exportLoading}>{exportLoading ? "Exportando…" : "Exportar CSV"}</button>
              {exportMsg && <span className="neg">{exportMsg}</span>}
            </div>
            {filtered.length === 0 ? <p className="muted">Nenhum lançamento com esses filtros.</p> : (
              <table><thead><tr><th>Data</th><th>Descrição</th><th>Categoria</th><th>Valor</th><th /></tr></thead>
                <tbody>{filtered.map((t) => (
                  <tr key={t.id}><td>{t.date}</td><td>{t.description}</td><td>{t.category}</td>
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
      )}

      {tab === "orcamentos" && (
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
            {budgets.length === 0 ? <p className="muted">Nenhum limite definido para este mês.</p> : budgets.map((b) => {
              const spent = monthTx.filter((t) => t.type === "despesa" && t.category === b.category).reduce((s, t) => s + Number(t.amount), 0);
              const ratio = Number(b.monthly_limit) ? spent / Number(b.monthly_limit) : 0;
              const over = spent > Number(b.monthly_limit);
              return (
                <div key={b.id} style={{ margin: "12px 0" }}>
                  <div className="row" style={{ justifyContent: "space-between" }}>
                    <span><strong>{b.category}</strong> — {brl(spent)} de {brl(Number(b.monthly_limit))}</span>
                    {canWrite && deleteButton("budget", b.id, "Excluir", () => void deleteBudget(b.id))}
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
      )}

      {tab === "contas-fixas" && (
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
      )}

      {tab === "parcelas" && (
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
      )}

      {tab === "casa" && (
        <>
          <div className="card">
            <h2>Casa — {household ? household.name : "…"}</h2>
            <p className="muted">
              Uma casa é uma conta financeira compartilhada. Quem faz parte vê os
              mesmos lançamentos, orçamentos e metas — e a Auditoria mostra quem
              fez cada ação. O dono define quem pode adicionar e quem só consulta.
            </p>
            {casaLoading && <p>Carregando…</p>}
            {casaMsg && <p>{casaMsg}</p>}
            <button className="ghost" onClick={() => void loadHousehold()}>Atualizar</button>
          </div>

          <div className="card">
            <h2>Membros</h2>
            {members.length === 0 ? <p className="muted">Nenhum membro carregado ainda.</p> : (
              <table><thead><tr><th>E-mail</th><th>Permissão</th><th /></tr></thead>
                <tbody>{members.map((m) => (
                  <tr key={m.user_id}>
                    <td>{m.email}{m.user_id === currentUserId ? " (você)" : ""}{m.role === "owner" ? " · dono" : ""}</td>
                    <td>{m.role === "owner" ? "Pode tudo" : m.can_add ? "Pode adicionar" : "Só consultar"}</td>
                    <td>
                      {household?.role === "owner" && m.role !== "owner" && (
                        <span className="row">
                          <button className="ghost" onClick={() => void toggleMemberCanAdd(m)}>
                            {m.can_add ? "Passar para só consultar" : "Liberar adição"}
                          </button>
                          {deleteButton("member", m.user_id, "Remover", () => void removeMember(m))}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}</tbody></table>
            )}
          </div>

          {household?.role === "owner" && (
            <div className="card">
              <h2>Gerar convite</h2>
              <p className="muted">
                O link vale 7 dias e só pode ser usado uma vez. Quem aceitar entra
                nesta casa com a permissão escolhida abaixo. Não precisa mexer na
                Vercel — o convite é gerenciado aqui.
              </p>
              <form onSubmit={generateInvite}>
                <label>Permissão de quem aceitar</label>
                <select value={inviteCanAdd ? "add" : "view"} onChange={(e) => setInviteCanAdd(e.target.value === "add")}>
                  <option value="add">Pode adicionar (lançar gastos, editar e excluir)</option>
                  <option value="view">Só consultar (vê tudo, não altera nada)</option>
                </select>
                <div style={{ marginTop: 12 }}><button type="submit" className="btn-ic"><Link2 size={16} /> Gerar link de convite</button></div>
              </form>
              {inviteUrl && (
                <>
                  <label>Link do convite {inviteExpires ? `(válido até ${new Date(inviteExpires).toLocaleString("pt-BR")})` : ""}</label>
                  <input readOnly value={inviteUrl} onClick={(e) => (e.target as HTMLInputElement).select()} />
                  <div style={{ marginTop: 12 }}><button className="ghost" onClick={() => void copyInvite()}>{inviteCopied ? "Copiado!" : "Copiar link"}</button></div>
                </>
              )}
            </div>
          )}
        </>
      )}

      {tab === "conta" && (
        <>
        <div className="card">
          <h2>Conta — {email}</h2>
          <p className="muted">
            No primeiro acesso, troque a senha temporária por uma senha só sua.
            {household ? ` Você faz parte da casa “${household.name}”${household.role === "owner" ? " (você é o dono)" : household.can_add ? " e pode adicionar lançamentos" : " e só pode consultar"}.` : ""}
          </p>
          <form onSubmit={changePassword}>
            <label>Nova senha</label>
            <input type="password" required minLength={6} value={newPassword} onChange={(e) => setNewPassword(e.target.value)} />
            <label>Confirmar nova senha</label>
            <input type="password" required minLength={6} value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)} />
            {passMsg && <p>{passMsg}</p>}
            <div style={{ marginTop: 12 }}><button type="submit" className="btn-ic"><KeyRound size={16} /> Trocar senha</button></div>
          </form>
        </div>

        {canWrite && (
        <div className="card">
          <h2>Renda mensal</h2>
          <p className="muted">
            Sua renda mensal alimenta o “Quanto posso gastar” no Resumo e no
            bot. É só sua — cada pessoa da casa tem a própria.
          </p>
          <form onSubmit={saveIncome}>
            <label>Renda mensal (R$)</label>
            <input inputMode="decimal" required placeholder="0,00" value={incomeInput} onChange={(e) => setIncomeInput(e.target.value)} />
            <div style={{ marginTop: 12 }}><button type="submit" className="btn-ic"><Save size={16} /> Salvar renda</button></div>
          </form>
          {incomeMsg && <p>{incomeMsg}</p>}
        </div>
        )}

        <div className="card">
          <h2>Vincular Telegram</h2>
          <p className="muted">
            Para usar o bot @Fianceirobot com a sua conta: digite sua senha
            do app uma vez e gere o código abaixo, depois envie{" "}
            <strong>/vincular CÓDIGO</strong> no bot. O código vale
            10 minutos e só pode ser usado uma vez. Cada pessoa da casa vincula
            o próprio Telegram com a própria conta — o bot passa a agir como
            você, com a sua permissão da casa. A senha só cria uma sessão
            própria do bot, separada da do app, e não é guardada: é ela que
            impede o vínculo de cair quando o app renova o login.
          </p>
          <form onSubmit={(e) => void generateLinkCode(e)}>
            <label>Sua senha do app</label>
            <input type="password" required minLength={6} value={linkPassword} onChange={(e) => setLinkPassword(e.target.value)} placeholder="Senha do app" autoComplete="current-password" />
            <div style={{ marginTop: 12 }}>
              <button type="submit" className="btn-ic" disabled={linkLoading}>
                <KeyRound size={16} /> {linkLoading ? "Gerando…" : "Gerar código de vínculo"}
              </button>
            </div>
          </form>
          {linkMsg && <p>{linkMsg}</p>}
          {linkCode && (
            <>
              <p style={{ fontSize: 32, letterSpacing: 6, margin: "12px 0 4px" }}><strong>{linkCode}</strong></p>
              <p className="muted">
                Envie no bot: <code>/vincular {linkCode}</code>
                {linkExpires ? ` · válido até ${new Date(linkExpires).toLocaleTimeString("pt-BR")}` : ""}
              </p>
              <p>
                <a
                  href={`https://t.me/Fianceirobot?text=${encodeURIComponent(`/vincular ${linkCode}`)}`}
                  target="_blank"
                  rel="noreferrer"
                  style={{ display: "inline-block", marginTop: 8, padding: "10px 16px", borderRadius: 8, background: "#229ed9", color: "#fff", textDecoration: "none", fontWeight: 600 }}
                >
                  Abrir no Telegram com a mensagem pronta
                </a>
              </p>
              <p className="muted">O Telegram abre o bot com <code>/vincular {linkCode}</code> já digitado — é só tocar em enviar.</p>
            </>
          )}
        </div>

        <div className="card">
          <h2>Seus dados</h2>
          <p className="muted">
            Leve tudo com você ou apague tudo: exporte seus dados em JSON
            ou exclua sua conta. A exportação tem tudo o que você vê no
            app — lançamentos, orçamentos, metas, contas fixas, parcelas
            e auditoria — sem senhas nem tokens.
          </p>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button className="btn-ic" onClick={() => void exportAccount()} disabled={accountExportLoading}>
              <Download size={16} /> {accountExportLoading ? "Exportando…" : "Exportar todos os meus dados"}
            </button>
            <button className="ghost" onClick={() => { setDeleteMsg(""); setDeleteConfirm(true); }}>
              Excluir minha conta
            </button>
          </div>
          {accountExportMsg && <p>{accountExportMsg}</p>}
          {deleteConfirm && (
            <div style={{ marginTop: 12, border: "1px solid #c00", borderRadius: 8, padding: 12 }}>
              <p><strong>Excluir sua conta apaga seus dados. Não dá para desfazer.</strong></p>
              <p>
                {members.length <= 1
                  ? "Você é o único membro da casa: isso apaga todos os lançamentos, orçamentos, metas, contas fixas, parcelas, convites e a casa. O login não é apagado automaticamente — remova-o manualmente em Supabase > Authentication."
                  : household?.role === "owner"
                    ? "Você é o dono da casa: a posse passa para o membro mais antigo e você sai da casa. Os dados da casa ficam com os outros membros. Seu perfil, vínculo do Telegram e uso de IA são apagados. O login não é apagado automaticamente — remova-o manualmente em Supabase > Authentication."
                    : "Você sai da casa; os dados da casa ficam com os outros membros. Seu perfil, vínculo do Telegram e uso de IA são apagados. O login não é apagado automaticamente — remova-o manualmente em Supabase > Authentication."}
              </p>
              <p className="muted">Antes de excluir, exporte seus dados no botão ao lado — depois não há como recuperar.</p>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button onClick={() => void deleteAccount()} disabled={deleteLoading}>
                  {deleteLoading ? "Excluindo…" : "Excluir tudo"}
                </button>
                <button className="ghost" onClick={() => setDeleteConfirm(false)}>Cancelar</button>
              </div>
            </div>
          )}
          {deleteMsg && <p>{deleteMsg}</p>}
        </div>
        </>
      )}

      {tab === "auditoria" && (
        <div className="card">
          <h2>Auditoria — ações feitas via MCP e bot</h2>
          <p className="muted">
            Cada ação de uma IA pelo MCP ou pelo bot passa pelo backend e grava
            uma linha aqui: quem, quando, qual ferramenta e o resultado. Todos
            os membros da casa veem o log da casa. Ações feitas direto no
            painel não entram neste log. O log é somente leitura e não pode ser
            alterado nem apagado.
          </p>
          <button className="ghost" onClick={() => void loadAudit()}>Atualizar</button>
          {auditLoading && <p>Carregando…</p>}
          {auditLogs.length === 0 && !auditLoading ? <p className="muted">Nenhuma ação via MCP registrada ainda.</p> : (
            <table><thead><tr><th>Quando</th><th>Quem</th><th>Ação</th><th>Entidade</th><th>Status</th><th>Detalhe</th></tr></thead>
              <tbody>{auditLogs.map((a) => (
                <tr key={a.id}>
                  <td>{new Date(a.created_at).toLocaleString("pt-BR")}</td>
                  <td>{a.user_id === currentUserId ? "Você" : `membro ${a.user_id.slice(0, 8)}…`}</td>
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
    </div>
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
