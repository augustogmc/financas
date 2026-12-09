"use client";
import { useFinance } from "@/components/finance";

export default function AuditoriaPage() {
const { auditLogs, auditLoading, loadAudit, currentUserId } = useFinance();
  return (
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
  );
}
