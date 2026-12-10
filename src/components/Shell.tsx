"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { supabase } from "@/lib/supabase";
import { addMonths, monthKey, monthLabel } from "@/lib/format";
import { TAB_META, useFinance, type Tab } from "@/components/finance";
import ChatPanel from "@/components/ChatPanel";
import { ArrowLeftRight, CalendarClock, CreditCard, LayoutDashboard, Menu, Moon, PiggyBank, ScrollText, Sun, Target, UserCog, Users, Wallet, type LucideIcon } from "lucide-react";

// Ícones das abas (v1.28.0, lucide) — a ordem e os destinos vivem em
// TAB_META (finance.tsx); aqui só o ícone de cada aba.
const TAB_ICONS: Record<Tab, LucideIcon> = {
  resumo: LayoutDashboard,
  lancamentos: ArrowLeftRight,
  "contas-fixas": CalendarClock,
  parcelas: CreditCard,
  orcamentos: Wallet,
  metas: Target,
  casa: Users,
  auditoria: ScrollText,
  conta: UserCog,
};

// Layout compartilhado das páginas do app (v1.30.0): sidebar no desktop,
// drawer + topbar no mobile (com o fix da v1.29.1 — drawer fechado com
// visibility:hidden), seletor de mês no topo do conteúdo, tema e Sair.
export default function Shell({ children }: { children: React.ReactNode }) {
  const { email, month, setMonth, error, loading, loadedOnce, household, canWrite } = useFinance();
  const pathname = usePathname();
  const router = useRouter();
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

  async function signOut() {
    await supabase.auth.signOut();
    router.push("/login");
  }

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
          {TAB_META.map(({ id, label, href }) => {
            const Icon = TAB_ICONS[id];
            return (
              <Link key={id} href={href} className={pathname === href ? "active" : ""} onClick={() => setMenuAberto(false)}>
                <Icon size={17} /> {label}
              </Link>
            );
          })}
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
        {/* v1.31.0: "Carregando…" só antes da PRIMEIRA carga. Antes, toda
            navegação disparava load() e o texto reaparecia no topo do
            conteúdo já carregado (a carga mais lenta — relatório mensal —
            leva segundos). Em recargas de fundo, o conteúdo antigo fica. */}
        {loading && !loadedOnce && <p>Carregando…</p>}
        {household && !canWrite && (
          <p className="card">Você só pode consultar esta casa — adicionar, editar ou excluir está liberado só para quem o dono autorizou.</p>
        )}
        {children}
      </main>
      {/* Chat no site (v1.31.0): botão flutuante em todas as páginas. */}
      <ChatPanel />
    </div>
  );
}
