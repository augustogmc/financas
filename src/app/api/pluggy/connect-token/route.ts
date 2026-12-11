import { NextResponse } from "next/server";
import { createPluggyConnectToken, runAudited } from "@/lib/server/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Connect token da Pluggy (v1.32.0): gera o token no servidor para o
 * widget Pluggy Connect abrir no app.
 *
 * POST /api/pluggy/connect-token — JWT do app no Authorization.
 * O clientUserId é derivado do usuário autenticado (nunca do corpo).
 * Devolve { accessToken } (vale 30 minutos). Credenciais
 * (PLUGGY_CLIENT_ID / PLUGGY_CLIENT_SECRET) só no servidor: sem elas
 * a rota responde 503 com erro claro, sem chamar a Pluggy.
 */
export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const result = await runAudited(
    "pluggy_connect_token",
    req.headers.get("authorization"),
    body,
    {},
    createPluggyConnectToken
  );
  return NextResponse.json(result.json, { status: result.status });
}
