"use client";
import { useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { supabase } from "@/lib/supabase";

interface InviteInfo {
  household_id: string;
  household_name: string;
  owner_email: string;
  can_add: boolean;
  expires_at: string;
  is_used: boolean;
}

/**
 * Página de convite (/convite/<token>).
 * - Sem login: mostra de quem é a casa e pede para entrar ou criar conta
 *   (o login volta para cá com ?next=).
 * - Logado: mostra a casa, a permissão e o botão Aceitar.
 * O token é o segredo: sem ele, o servidor não revela nada.
 */
export default function ConvitePage() {
  const params = useParams();
  const router = useRouter();
  const token = String(params.token ?? "");
  const [info, setInfo] = useState<InviteInfo | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [loggedIn, setLoggedIn] = useState(false);
  const [email, setEmail] = useState("");
  const [accepting, setAccepting] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [acceptedName, setAcceptedName] = useState("");

  useEffect(() => {
    if (!token) { setError("Link de convite inválido."); setLoading(false); return; }
    void fetch(`/api/households/invites?token=${encodeURIComponent(token)}`)
      .then(async (res) => {
        const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (!res.ok) throw new Error(String(json.error ?? "Convite inválido."));
        setInfo(json as unknown as InviteInfo);
      })
      .catch((err) => setError(err instanceof Error ? err.message : "Convite inválido."))
      .finally(() => setLoading(false));
    void supabase.auth.getSession().then(({ data }) => {
      const user = data.session?.user ?? null;
      setLoggedIn(!!user);
      setEmail(user?.email ?? "");
    });
  }, [token]);

  async function accept() {
    setError(""); setAccepting(true);
    try {
      const { data: session } = await supabase.auth.getSession();
      const accessToken = session.session?.access_token;
      if (!accessToken) { router.push(`/login?next=/convite/${encodeURIComponent(token)}`); return; }
      const res = await fetch("/api/households/accept", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ token }),
      });
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) throw new Error(String(json.error ?? "Não consegui aceitar o convite."));
      setAcceptedName(String(json.name ?? info?.household_name ?? "a casa"));
      setAccepted(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Não consegui aceitar o convite.");
    } finally {
      setAccepting(false);
    }
  }

  return (
    <main>
      <h1>Convite para a casa</h1>
      {loading && <p>Carregando…</p>}
      {error && <p className="neg">{error}</p>}
      {!loading && !error && info && (
        <div className="card">
          {accepted ? (
            <>
              <h2>Você entrou na casa! ✅</h2>
              <p>
                Agora você faz parte de “{acceptedName}”
                {info.can_add ? " e pode adicionar lançamentos." : " e só pode consultar os dados."}
              </p>
              <button onClick={() => router.push("/")}>Abrir o app</button>
            </>
          ) : (
            <>
              <h2>{info.household_name}</h2>
              <p>
                <strong>{info.owner_email}</strong> convidou você para participar
                desta conta financeira compartilhada.
              </p>
              <p>
                Permissão: <strong>{info.can_add ? "Pode adicionar" : "Só consultar"}</strong>
                {info.can_add
                  ? " — você poderá lançar gastos, editar e excluir."
                  : " — você verá tudo, mas não poderá alterar nada."}
              </p>
              <p className="muted">
                {info.is_used
                  ? "Este convite já foi usado."
                  : `Válido até ${new Date(info.expires_at).toLocaleString("pt-BR")}. Uso único.`}
              </p>
              {!info.is_used && (
                loggedIn ? (
                  <>
                    <p className="muted">Você está logado como {email}.</p>
                    <button onClick={() => void accept()} disabled={accepting}>
                      {accepting ? "Aceitando…" : "Aceitar convite"}
                    </button>
                  </>
                ) : (
                  <>
                    <p>Entre com sua conta (ou crie uma) para aceitar o convite.</p>
                    <button onClick={() => router.push(`/login?next=/convite/${encodeURIComponent(token)}`)}>
                      Entrar / criar conta
                    </button>
                  </>
                )
              )}
            </>
          )}
        </div>
      )}
    </main>
  );
}
