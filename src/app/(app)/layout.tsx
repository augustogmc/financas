"use client";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { supabase } from "@/lib/supabase";
import { FinanceProvider } from "@/components/finance";
import Shell from "@/components/Shell";

// Layout das páginas do app (v1.30.0): confere a sessão (como a antiga
// page.tsx fazia) e envolve cada página no provider de dados + shell.
// /login e /convite/[token] ficam fora deste grupo e não passam por aqui.
export default function AppLayout({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const [email, setEmail] = useState<string | null>(null);
  const [checking, setChecking] = useState(true);

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => {
      const user = data.session?.user ?? null;
      if (!user) {
        router.push("/login");
      } else {
        setEmail(user.email ?? null);
        // Garante a linha em profiles (a trigger do banco já cria; o upsert é um reforço).
        void supabase.from("profiles").upsert({ id: user.id, email: user.email ?? "" });
      }
      setChecking(false);
    });
    const { data: listener } = supabase.auth.onAuthStateChange((_e, session) => {
      if (!session) router.push("/login");
      else setEmail(session.user.email ?? null);
    });
    return () => listener.subscription.unsubscribe();
  }, [router]);

  if (checking) return <main><p>Carregando…</p></main>;
  if (!email) return <main><p>Redirecionando para o login…</p></main>;
  return (
    <FinanceProvider email={email}>
      <Shell>{children}</Shell>
    </FinanceProvider>
  );
}
