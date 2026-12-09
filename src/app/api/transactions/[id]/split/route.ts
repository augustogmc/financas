import { NextResponse } from "next/server";
import { runAudited, splitTransaction } from "@/lib/server/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const result = await runAudited("split_transaction", req.headers.get("authorization"), body, { id }, splitTransaction);
  return NextResponse.json(result.json, { status: result.status });
}
