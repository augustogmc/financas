import { NextResponse } from "next/server";
import {
  listHouseholdMembers,
  removeHouseholdMember,
  runAudited,
  updateHouseholdMember,
} from "@/lib/server/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** GET /api/households/members — lista os membros da casa do usuário. */
export async function GET(req: Request) {
  const result = await listHouseholdMembers(req.headers.get("authorization"));
  return NextResponse.json(result.json, { status: result.status });
}

/**
 * PATCH /api/households/members — só o dono; muda can_add de um membro
 * (nunca do owner). Auditado.
 */
export async function PATCH(req: Request) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const result = await runAudited("household_member_update", req.headers.get("authorization"), body, {}, updateHouseholdMember);
  return NextResponse.json(result.json, { status: result.status });
}

/**
 * DELETE /api/households/members — só o dono; remove um membro (nunca o
 * owner) e corta o vínculo do bot dele. Auditado.
 */
export async function DELETE(req: Request) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const result = await runAudited("household_member_remove", req.headers.get("authorization"), body, {}, removeHouseholdMember);
  return NextResponse.json(result.json, { status: result.status });
}
