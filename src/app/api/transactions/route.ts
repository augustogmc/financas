import { NextResponse } from "next/server";
import { addTransaction, runAudited } from "@/lib/server/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const result = await runAudited("add_transaction", req.headers.get("authorization"), body, {}, addTransaction);
  return NextResponse.json(result.json, { status: result.status });
}
