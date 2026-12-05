"use client";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { supabase } from "@/lib/supabase";
import Dashboard from "@/components/Dashboard";

export default function Home() {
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
  return <Dashboard email={email} />;
}
