import { NextResponse } from "next/server";
import { authenticate, requireNoServiceRole } from "@/lib/server/backend";
import { runPluggySync } from "@/lib/server/pluggySync";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Sincronização manual da Pluggy (v1.33.0): POST /api/pluggy/sync.
 * Exige o JWT do app e sincroniza só os itens do usuário autenticado.
 *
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
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Erro interno.";
    const status = message.includes("não configurada") ? 503 : 500;
    console.error("[pluggy-sync]", message);
    return NextResponse.json({ error: message }, { status });
  }
}
