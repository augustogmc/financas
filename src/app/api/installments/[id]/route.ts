import { NextResponse } from "next/server";
import { deleteInstallmentPlan, runAudited } from "@/lib/server/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const result = await runAudited("delete_installment_plan", req.headers.get("authorization"), body, { id }, deleteInstallmentPlan);
  return NextResponse.json(result.json, { status: result.status });
}
