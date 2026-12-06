import { NextResponse } from "next/server";
import { deleteGoal, runAudited, updateGoal } from "@/lib/server/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const result = await runAudited("update_goal", req.headers.get("authorization"), body, { id }, updateGoal);
  return NextResponse.json(result.json, { status: result.status });
}

export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const result = await runAudited("delete_goal", req.headers.get("authorization"), {}, { id }, deleteGoal);
  return NextResponse.json(result.json, { status: result.status });
}
