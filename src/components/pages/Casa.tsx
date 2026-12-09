"use client";
import { useFinance } from "@/components/finance";
import { Link2 } from "lucide-react";

export default function CasaPage() {
const { household, casaLoading, casaMsg, loadHousehold, members, currentUserId, inviteCanAdd, setInviteCanAdd, generateInvite, inviteUrl, inviteExpires, inviteCopied, copyInvite, toggleMemberCanAdd, removeMember, deleteButton } = useFinance();
  return (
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
  );
}
