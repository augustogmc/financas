"use client";
import { useCallback, useEffect, useState } from "react";
import dynamic from "next/dynamic";
import { useFinance } from "@/components/finance";
import { brl } from "@/lib/format";
import { supabase } from "@/lib/supabase";
import { Download, KeyRound, Landmark, Save } from "lucide-react";

/** Widget Pluggy Connect (v1.32.0): só no cliente — o SDK usa window. */
const PluggyConnect = dynamic(
  () => import("react-pluggy-connect").then((m) => m.PluggyConnect),
  { ssr: false }
);

type PluggyItemRow = {
  id: string;
  item_id: string;
  institution_name: string | null;
  status: string;
  consent_expires_at: string | null;
  last_synced_at: string | null;
  created_at: string;
};

/** Conta da Pluggy sincronizada (v1.33.0): saldo exibido na Conta. */
type PluggyAccountRow = {
  id: string;
  item_id: string;
  account_id: string;
  name: string;
  type: string;
  subtype: string | null;
  balance: number;
  currency: string;
  updated_at: string;
};

/** Rótulo do subtipo da conta da Pluggy. */
function pluggyAccountLabel(a: PluggyAccountRow): string {
  if (a.subtype === "CHECKING_ACCOUNT") return "Conta corrente";
  if (a.subtype === "SAVINGS_ACCOUNT") return "Poupança";
  if (a.subtype === "CREDIT_CARD") return "Cartão de crédito";
  return a.type === "CREDIT" ? "Crédito" : "Conta";
}

/** Chama a API do back-end com o JWT da sessão (mesmo padrão do ChatPanel). */
async function pluggyFetch(
  path: string,
  method: "GET" | "POST" | "DELETE",
  body?: Record<string, unknown>
): Promise<{ status: number; json: Record<string, unknown> }> {
  const { data: session } = await supabase.auth.getSession();
  const token = session.session?.access_token;
  const res = await fetch(path, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, json };
}

export default function ContaPage() {
const { email, household, members, canWrite, load, newPassword, setNewPassword, confirmPassword, setConfirmPassword, passMsg, changePassword, incomeInput, setIncomeInput, incomeMsg, saveIncome, linkPassword, setLinkPassword, generateLinkCode, linkLoading, linkMsg, linkCode, linkExpires, exportAccount, accountExportLoading, accountExportMsg, deleteAccount, deleteLoading, deleteConfirm, setDeleteConfirm, deleteMsg, setDeleteMsg } = useFinance();

  // Conectar banco via Pluggy (v1.32.0): o connect token vem do servidor
  // e o widget abre aqui; o itemId é guardado no onSuccess, porque o
  // GET /v2/items não existe para contas do Meu Pluggy.
  const [pluggyItems, setPluggyItems] = useState<PluggyItemRow[]>([]);
  const [pluggyAccounts, setPluggyAccounts] = useState<PluggyAccountRow[]>([]);
  const [pluggyMsg, setPluggyMsg] = useState("");
  const [pluggyLoading, setPluggyLoading] = useState(false);
  const [pluggySyncing, setPluggySyncing] = useState(false);
  const [pluggyBackfilling, setPluggyBackfilling] = useState(false);
  const [connectToken, setConnectToken] = useState<string | null>(null);
  const [widgetOpen, setWidgetOpen] = useState(false);

  const loadPluggyItems = useCallback(async () => {
    const { status, json } = await pluggyFetch("/api/pluggy/items", "GET");
    if (status === 200 && Array.isArray(json.items)) {
      setPluggyItems(json.items as PluggyItemRow[]);
    }
  }, []);
  const loadPluggyAccounts = useCallback(async () => {
    const { status, json } = await pluggyFetch("/api/pluggy/accounts", "GET");
    if (status === 200 && Array.isArray(json.accounts)) {
      setPluggyAccounts(json.accounts as PluggyAccountRow[]);
    }
  }, []);
  useEffect(() => { void loadPluggyItems(); void loadPluggyAccounts(); }, [loadPluggyItems, loadPluggyAccounts]);

  /** Sincronização manual da Pluggy (v1.33.0, erro honesto na v1.33.1):
   * importa as transações e saldos agora, sem esperar o cron diário.
   * Mesmo com falha a sincronização pode ter atualizado saldos (as
   * contas são gravadas antes das transações) — recarregar sempre, e
   * mostrar a mensagem de erro do item em vez de "Sincronizado". */
  async function syncPluggyNow() {
    setPluggyMsg("");
    setPluggySyncing(true);
    try {
      const { status, json } = await pluggyFetch("/api/pluggy/sync", "POST", {});
      await loadPluggyItems();
      await loadPluggyAccounts();
      await load();
      if (status !== 200) {
        setPluggyMsg(typeof json.error === "string" ? json.error : "Não consegui sincronizar com o banco agora.");
        return;
      }
      const imported = typeof json.imported === "number" ? json.imported : 0;
      const existing = typeof json.existing === "number" ? json.existing : 0;
      const accounts = typeof json.accounts === "number" ? json.accounts : 0;
      setPluggyMsg(
        imported > 0
          ? `Sincronizado: ${imported} lançamento(s) novo(s) do banco (${existing} já existiam, ${accounts} conta(s) atualizada(s)).`
          : `Sincronizado: nenhum lançamento novo (${existing} já existiam, ${accounts} conta(s) atualizada(s)).`
      );
    } finally {
      setPluggySyncing(false);
    }
  }

  /** Backfill da Pluggy (v1.34.0): importa os últimos 12 meses e, ao
   * final, cria o saldo inicial para o saldo do app bater com o da
   * conta corrente. O pagamento da fatura não é importado (quita as
   * parcelas já contadas). Reexecutar é seguro: o dedupe marca os já
   * importados como existentes e a abertura não é recriada. */
  async function backfillPluggy() {
    setPluggyMsg("");
    setPluggyBackfilling(true);
    try {
      const { status, json } = await pluggyFetch("/api/pluggy/backfill", "POST", {});
      await loadPluggyItems();
      await loadPluggyAccounts();
      await load();
      if (status !== 200) {
        setPluggyMsg(typeof json.error === "string" ? json.error : "Não consegui importar o histórico do banco agora.");
        return;
      }
      const imported = typeof json.imported === "number" ? json.imported : 0;
      const existing = typeof json.existing === "number" ? json.existing : 0;
      const accounts = typeof json.accounts === "number" ? json.accounts : 0;
      const openingCreated =
        Array.isArray(json.items) &&
        (json.items as { openingCreated?: boolean }[]).some((i) => i.openingCreated === true);
      setPluggyMsg(
        `Histórico importado: ${imported} lançamento(s) novo(s) dos últimos 12 meses (${existing} já existiam, ${accounts} conta(s) atualizada(s)).` +
          (openingCreated
            ? " Saldo inicial criado — o saldo do app agora bate com o da conta corrente."
            : "")
      );
    } finally {
      setPluggyBackfilling(false);
    }
  }

  async function openPluggyWidget() {
    setPluggyMsg("");
    setPluggyLoading(true);
    try {
      const { status, json } = await pluggyFetch("/api/pluggy/connect-token", "POST", {});
      if (status !== 200 || typeof json.accessToken !== "string") {
        setPluggyMsg(typeof json.error === "string" ? json.error : "Não consegui abrir a conexão com o banco agora.");
        return;
      }
      setConnectToken(json.accessToken);
      setWidgetOpen(true);
    } finally {
      setPluggyLoading(false);
    }
  }

  async function onPluggySuccess(data: { item: { id: string; connector?: { name?: string } } }) {
    setWidgetOpen(false);
    setConnectToken(null);
    const name = data.item.connector?.name;
    const { status, json } = await pluggyFetch("/api/pluggy/items", "POST", { itemId: data.item.id, institutionName: name });
    if (status === 200) {
      setPluggyMsg(`Banco conectado${name ? `: ${name}` : ""}.`);
      await loadPluggyItems();
      await loadPluggyAccounts();
    } else {
      setPluggyMsg(typeof json.error === "string" ? json.error : "O banco conectou, mas não consegui guardar a conexão. Tente de novo.");
    }
  }

  function onPluggyError() {
    setWidgetOpen(false);
    setConnectToken(null);
    setPluggyMsg("Não consegui concluir a conexão com o banco. Tente de novo.");
  }

  function onPluggyClose() {
    setWidgetOpen(false);
    setConnectToken(null);
  }

  async function disconnectPluggyItem(itemId: string) {
    setPluggyMsg("");
    const { status, json } = await pluggyFetch("/api/pluggy/items", "DELETE", { itemId });
    if (status === 200) {
      setPluggyMsg("Conexão removida do app. A autorização continua na Pluggy — para revogar, faça no Meu Pluggy ou no app do banco.");
      await loadPluggyItems();
      await loadPluggyAccounts();
    } else {
      setPluggyMsg(typeof json.error === "string" ? json.error : "Não consegui remover a conexão agora.");
    }
  }
  return (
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
  <h2>Conectar banco (Pluggy)</h2>
  <p className="muted">
    Conecte seus bancos pelo Meu Pluggy — só leitura, nada de Pix nem
    pagamento. A autorização dura 1 ano. No widget, escolha{" "}
    <strong>MeuPluggy</strong> — não o banco direto, nem o Sandbox.
    Cada banco que você já conectou no Meu Pluggy vira uma conexão aqui.
  </p>
  <div style={{ marginTop: 12, display: "flex", gap: 8, flexWrap: "wrap" }}>
    <button className="btn-ic" onClick={() => void openPluggyWidget()} disabled={pluggyLoading}>
      <Landmark size={16} /> {pluggyLoading ? "Abrindo…" : "Conectar banco"}
    </button>
    {pluggyItems.length > 0 && (
      <button className="btn-ic" onClick={() => void syncPluggyNow()} disabled={pluggySyncing}>
        {pluggySyncing ? "Sincronizando…" : "Sincronizar agora"}
      </button>
    )}
    {pluggyItems.length > 0 && (
      <button className="btn-ic" onClick={() => void backfillPluggy()} disabled={pluggyBackfilling}>
        {pluggyBackfilling ? "Importando…" : "Importar últimos 12 meses"}
      </button>
    )}
  </div>
  <p className="muted" style={{ marginTop: 8 }}>
    “Importar últimos 12 meses” traz o histórico do banco e cria o saldo
    inicial, para o saldo e as despesas do app baterem com o banco. O
    pagamento da fatura do cartão não é importado — ele quita as parcelas
    já contadas. Pode rodar de novo sem duplicar nada.
  </p>
  {pluggyMsg && <p>{pluggyMsg}</p>}
  {pluggyItems.length > 0 && (
    <div style={{ marginTop: 12 }}>
      <p><strong>Bancos conectados</strong></p>
      {pluggyItems.map((item) => (
        <div key={item.id} style={{ marginBottom: 8 }}>
          <p style={{ margin: "0 0 4px" }}>
            {item.institution_name ?? "Banco"} — {item.status === "active" ? "ativo" : item.status}
            {item.consent_expires_at ? ` · autorização até ${new Date(item.consent_expires_at).toLocaleDateString("pt-BR")}` : ""}
            {item.last_synced_at ? ` · última sincronização ${new Date(item.last_synced_at).toLocaleDateString("pt-BR")}` : ""}
            {" "}
            <button className="ghost" onClick={() => void disconnectPluggyItem(item.item_id)}>Desconectar</button>
          </p>
          {pluggyAccounts.filter((a) => a.item_id === item.id).map((a) => (
            <p key={a.id} className="muted" style={{ margin: "0 0 2px 12px" }}>
              {a.name} · {pluggyAccountLabel(a)} · {brl(Number(a.balance))}
              {` · atualizado em ${new Date(a.updated_at).toLocaleDateString("pt-BR")}`}
            </p>
          ))}
        </div>
      ))}
      <p className="muted">
        Desconectar remove a conexão só daqui: a autorização continua na
        Pluggy — para revogar, faça no Meu Pluggy ou no app do banco.
      </p>
    </div>
  )}
  {widgetOpen && connectToken && (
    <PluggyConnect
      connectToken={connectToken}
      language="pt-BR"
      onSuccess={(data) => void onPluggySuccess(data)}
      onError={() => onPluggyError()}
      onClose={() => onPluggyClose()}
    />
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
  );
}
