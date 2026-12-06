"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { supabase } from "@/lib/supabase";

export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [mode, setMode] = useState<"login" | "signup">("login");
  const [error, setError] = useState("");
  const [info, setInfo] = useState("");
  const [loading, setLoading] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(""); setInfo(""); setLoading(true);
    try {
      if (mode === "signup") {
        const { error } = await supabase.auth.signUp({ email, password });
        if (error) throw error;
        setInfo("Conta criada. Se o Supabase pedir confirmação de e-mail, confirme e depois entre.");
      } else {
        const { error } = await supabase.auth.signInWithPassword({ email, password });
        if (error) throw error;
        // Volta para onde o usuário estava (ex.: /convite/<token>).
        const next = new URLSearchParams(window.location.search).get("next");
        router.push(next && next.startsWith("/") ? next : "/");
        router.refresh();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Não foi possível entrar.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <main>
      <h1>Gerenciamento Financeiro</h1>
      <p className="muted">Entre com seu e-mail e senha. Cada usuário só vê os próprios dados (RLS).</p>
      <div className="card">
        <form onSubmit={submit}>
          <label htmlFor="email">E-mail</label>
          <input id="email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
          <label htmlFor="password">Senha</label>
          <input id="password" type="password" required minLength={6} value={password} onChange={(e) => setPassword(e.target.value)} />
          {error && <p className="neg">{error}</p>}
          {info && <p>{info}</p>}
          <div className="row" style={{ marginTop: 12 }}>
            <button type="submit" disabled={loading}>{loading ? "Aguarde…" : mode === "login" ? "Entrar" : "Criar conta"}</button>
            <button type="button" className="ghost" onClick={() => setMode(mode === "login" ? "signup" : "login")}>
              {mode === "login" ? "Criar uma conta" : "Já tenho conta"}
            </button>
          </div>
        </form>
      </div>
      <p className="muted">A IA nunca recebe sua senha nem a chave do banco: ela só acessa pelo servidor MCP, com o seu token.</p>
    </main>
  );
}
