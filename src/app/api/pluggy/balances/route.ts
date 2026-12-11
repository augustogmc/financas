import { NextResponse } from "next/server";
import { getPluggyBalances, runAudited } from "@/lib/server/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Saldos do banco para o bot (v1.33.2): GET /api/pluggy/balances.
 * Contas sincronizadas + vencimento da autorização do item ativo.
 * Exige o JWT do app; só o dono do item vê as próprias contas.
 * Leitura determinística, sem IA — usada pela consulta "qual o saldo
 * do meu banco?" do Telegram e do chat do site.
 */
export async function GET(req: Request) {
  const result = await runAudited(
    "get_pluggy_balances",
    req.headers.get("authorization"),
    {},
    {},
    getPluggyBalances
  );
  return NextResponse.json(result.json, { status: result.status });
}
