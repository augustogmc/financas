"use client";
import { useFinance } from "@/components/finance";
import { Download, KeyRound, Save } from "lucide-react";

export default function ContaPage() {
const { email, household, members, canWrite, newPassword, setNewPassword, confirmPassword, setConfirmPassword, passMsg, changePassword, incomeInput, setIncomeInput, incomeMsg, saveIncome, linkPassword, setLinkPassword, generateLinkCode, linkLoading, linkMsg, linkCode, linkExpires, exportAccount, accountExportLoading, accountExportMsg, deleteAccount, deleteLoading, deleteConfirm, setDeleteConfirm, deleteMsg, setDeleteMsg } = useFinance();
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
