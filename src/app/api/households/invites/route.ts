import { NextResponse } from "next/server";
import { createHouseholdInvite, getInviteInfo, runAudited } from "@/lib/server/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * POST /api/households/invites — só o dono da casa. Gera um convite
 * (link de uso único, válido por 7 dias) com a permissão escolhida.
 * O token em claro só aparece na resposta; no banco fica só o hash.
 * A criação é auditada (household_invite_create).
 */
export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const result = await runAudited("household_invite_create", req.headers.get("authorization"), body, {}, createHouseholdInvite);
  return NextResponse.json(result.json, { status: result.status });
}

/**
 * GET /api/households/invites?token=<token> — dados do convite para a
 * página /convite/[token] mostrar de quem é a casa antes de aceitar.
 * Sem login: o token é o segredo; sem ele, nada é revelado.
 */
export async function GET(req: Request) {
  const token = new URL(req.url).searchParams.get("token") ?? "";
  if (!token) return NextResponse.json({ error: "Falta o token do convite." }, { status: 400 });
  const result = await getInviteInfo(token);
  return NextResponse.json(result.json, { status: result.status });
}
