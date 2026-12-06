import { NextResponse } from "next/server";
import { acceptHouseholdInvite, runAudited } from "@/lib/server/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * POST /api/households/accept — entra na casa do convite. O token vai
 * no body (nunca na URL de uma chamada autenticada) e é validado pela
 * função accept_invite no banco (hash, expiração, uso único). Auditado.
 */
export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const result = await runAudited("household_invite_accept", req.headers.get("authorization"), body, {}, acceptHouseholdInvite);
  return NextResponse.json(result.json, { status: result.status });
}
