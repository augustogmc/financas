import { NextResponse } from "next/server";
import { listPluggyAccounts, runAudited } from "@/lib/server/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Contas sincronizadas da Pluggy (v1.33.0): GET /api/pluggy/accounts.
 * Lista as contas (nome, tipo, saldo) dos itens do usuário, para a
 * seção "Conectar banco" da Conta. Exige o JWT do app; RLS restringe
 * às contas do próprio usuário.
 */
export async function GET(req: Request) {
  const result = await runAudited(
    "list_pluggy_accounts",
    req.headers.get("authorization"),
    {},
    {},
    listPluggyAccounts
  );
  return NextResponse.json(result.json, { status: result.status });
}
