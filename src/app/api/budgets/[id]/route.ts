import { NextResponse } from "next/server";
import { deleteBudget, runAudited } from "@/lib/server/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const result = await runAudited("delete_budget", req.headers.get("authorization"), {}, { id }, deleteBudget);
  return NextResponse.json(result.json, { status: result.status });
}
