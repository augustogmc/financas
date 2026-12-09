"use client";
import { useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { supabase, createEphemeralClient } from "@/lib/supabase";
import { Check, CheckCircle2, KeyRound } from "lucide-react";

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
  const [linkCode, setLinkCode] = useState("");
  const [linkExpires, setLinkExpires] = useState("");
  const [linkMsg, setLinkMsg] = useState("");
  const [linkLoading, setLinkLoading] = useState(false);
  const [linkPassword, setLinkPassword] = useState("");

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

  // Vincular o Telegram da pessoa convidada logo após aceitar, sem
  // precisar procurar a aba Conta: gera o código e abre o bot com a
  // mensagem /vincular já digitada.
  // v1.16.0: mesmo fluxo da aba Conta (v1.14.0) — o bot ganha uma sessão
  // PRÓPRIA, criada com a senha do app uma só vez num cliente efêmero.
  // O fluxo antigo mandava o refresh token da sessão do app e o vínculo
  // morria na primeira renovação. NUNCA dar signOut no cliente efêmero.
  async function generateLinkCode(e?: React.FormEvent) {
    e?.preventDefault();
    setLinkMsg(""); setLinkCode(""); setLinkLoading(true);
    if (!linkPassword) { setLinkMsg("Digite sua senha do app para criar a sessão do bot."); setLinkLoading(false); return; }
    const { data: session } = await supabase.auth.getSession();
    const botClient = createEphemeralClient();
    const { data, error } = await botClient.auth.signInWithPassword({ email: session.session?.user.email ?? email, password: linkPassword });
    setLinkPassword("");
    const refreshToken = data.session?.refresh_token;
    if (error || !refreshToken) {
      setLinkMsg(error?.message === "Invalid login credentials" ? "Senha incorreta." : "Não consegui entrar para criar a sessão do bot. Confira a senha e tente de novo.");
      setLinkLoading(false);
      return;
    }
    const res = await fetch("/api/telegram/link-code", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.session?.access_token ?? ""}` },
      body: JSON.stringify({ refresh_token: refreshToken }),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) setLinkMsg(String(json.error ?? "Não consegui gerar o código."));
    else {
      setLinkCode(String(json.code ?? ""));
      setLinkExpires(String(json.expires_at ?? ""));
      setLinkMsg("Código gerado. Ele vale 10 minutos e só pode ser usado uma vez.");
    }
    setLinkLoading(false);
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
              <h2><CheckCircle2 size={20} className="ic" color="var(--green)" /> Você entrou na casa!</h2>
              <p>
                Agora você faz parte de “{acceptedName}”
                {info.can_add ? " e pode adicionar lançamentos." : " e só pode consultar os dados."}
              </p>
              <hr style={{ margin: "20px 0" }} />
              <h2>Conectar o Telegram</h2>
              <p className="muted">
                Para lançar gastos pelo bot @Fianceirobot, vincule o seu
                Telegram agora — é o mesmo passo que a aba Conta do app faz.
                Digite sua senha do app uma só vez: ela cria uma sessão
                própria para o bot e não fica guardada.
              </p>
              <form onSubmit={(e) => void generateLinkCode(e)}>
                <label>Sua senha do app</label>
                <input type="password" required minLength={6} value={linkPassword} onChange={(e) => setLinkPassword(e.target.value)} placeholder="Senha do app" autoComplete="current-password" />
                <div style={{ marginTop: 12 }}>
                  <button type="submit" className="btn-ic" disabled={linkLoading}>
                    <KeyRound size={16} /> {linkLoading ? "Gerando…" : "Gerar código e abrir o Telegram"}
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
              <p style={{ marginTop: 16 }}>
                <button onClick={() => router.push("/")}>Abrir o app</button>
              </p>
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
                    <button className="btn-ic" onClick={() => void accept()} disabled={accepting}>
                      <Check size={16} /> {accepting ? "Aceitando…" : "Aceitar convite"}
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
