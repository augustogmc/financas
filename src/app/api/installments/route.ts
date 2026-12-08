import { NextResponse } from "next/server";
import { createInstallmentPlan, listInstallmentPlans, runAudited } from "@/lib/server/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: Request) {
  const result = await runAudited("list_installment_plans", req.headers.get("authorization"), {}, {}, listInstallmentPlans);
  return NextResponse.json(result.json, { status: result.status });
}

export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const result = await runAudited("create_installment_plan", req.headers.get("authorization"), body, {}, createInstallmentPlan);
  return NextResponse.json(result.json, { status: result.status });
}
