import { NextResponse } from "next/server";
import { getAiUsageTotals, logAiUsage, runAudited } from "@/lib/server/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: Request) {
  const month = new URL(req.url).searchParams.get("month") ?? undefined;
  const result = await getAiUsageTotals(req.headers.get("authorization"), month);
  return NextResponse.json(result.json, { status: result.status });
}

export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const result = await runAudited("ai_usage_log", req.headers.get("authorization"), body, {}, logAiUsage);
  return NextResponse.json(result.json, { status: result.status });
}
