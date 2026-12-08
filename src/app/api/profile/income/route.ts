import { NextResponse } from "next/server";
import { runAudited, setMonthlyIncome } from "@/lib/server/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const result = await runAudited("set_monthly_income", req.headers.get("authorization"), body, {}, setMonthlyIncome);
  return NextResponse.json(result.json, { status: result.status });
}
