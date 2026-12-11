import { NextResponse } from "next/server";
import { authenticate, requireNoServiceRole } from "@/lib/server/backend";
import { runPluggySync, pluggySyncResponse } from "@/lib/server/pluggySync";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Backfill da Pluggy (v1.34.0): POST /api/pluggy/backfill. Exige o JWT
 * do app e importa os últimos 12 meses dos itens do usuário
 * autenticado, com o mesmo motor e dedupe da sincronização normal —
 * reexecutar é seguro (os já importados voltam como "existing"). Ao
 * final de um backfill completo e sem erro, cada item ganha UM
 * lançamento de abertura ("Saldo inicial — sincronização com o
 * banco", 2025-12-10) para o saldo do app bater com o saldo da conta
 * corrente no banco. O pagamento da fatura do cartão não é importado
 * (quita parcelas já contadas). Se algum item falhar, a resposta
 * carrega ok: false + a mensagem do item (ver pluggySyncResponse) —
 * e nenhum lançamento de abertura é criado para esse item.
 * Não usa runAudited de propósito: a auditoria é uma linha por item,
 * com item_id e contagens, gravada pelo motor via log_pluggy_sync
 * (migração 0016) — mesmo padrão da rota /api/pluggy/sync.
 */
export async function POST(req: Request) {
  try {
    requireNoServiceRole();
    const auth = await authenticate(req.headers.get("authorization"));
    const result = await runPluggySync({
      db: auth.db,
      userIdFilter: auth.userId,
      backfill: true,
    });
    const { status, body } = pluggySyncResponse(result);
    return NextResponse.json(body, { status });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Erro interno.";
    const status = message.includes("não configurada") ? 503 : 500;
    console.error("[pluggy-backfill]", message);
    return NextResponse.json({ error: message }, { status });
  }
}
