import { NextResponse } from "next/server";
import { deleteAccount, runAudited } from "@/lib/server/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function DELETE(req: Request) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const result = await runAudited(
    "delete_account",
    req.headers.get("authorization"),
    body,
    {},
    deleteAccount
  );
  return NextResponse.json(result.json, { status: result.status });
}
