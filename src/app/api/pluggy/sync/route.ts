import { NextResponse } from "next/server";
import { authenticate, httpErrorStatus, requireNoServiceRole } from "@/lib/server/backend";
import { runPluggySync, pluggySyncResponse } from "@/lib/server/pluggySync";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Sincronização manual da Pluggy (v1.33.0, erro honesto na v1.33.1):
 * POST /api/pluggy/sync. Exige o JWT do app e sincroniza só os itens
 * do usuário autenticado. Se algum item falhar, a resposta carrega
 * ok: false + a mensagem do item (ver pluggySyncResponse) — nunca
 * "ok: true" com um item em erro.
 * Não usa runAudited de propósito: a auditoria da sincronização é uma
 * linha por item, com item_id e contagens (importadas / já existentes /
 * ignoradas), gravada pelo motor via log_pluggy_sync (migração 0016) —
 * o formato de uma linha por chamada do runAudited não carrega isso.
 * Chamadas sem JWT válido devolvem 401 sem gravar auditoria, como nas
 * demais rotas (ver migração 0002).
 */
export async function POST(req: Request) {
  try {
    requireNoServiceRole();
    const auth = await authenticate(req.headers.get("authorization"));
    const result = await runPluggySync({ db: auth.db, userIdFilter: auth.userId });
    const { status, body } = pluggySyncResponse(result);
    return NextResponse.json(body, { status });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Erro interno.";
    // v1.34.1: preserva o status do HttpError (401 sem JWT) em vez de
    // fixar 500 — ver httpErrorStatus (mesmo padrão da rota backfill).
    const status = httpErrorStatus(err);
    console.error("[pluggy-sync]", message);
    return NextResponse.json({ error: message }, { status });
  }
}
