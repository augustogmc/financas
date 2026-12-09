import { NextResponse } from "next/server";
import { getMonthlyReport, runAudited } from "@/lib/server/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: Request) {
  const params = new URL(req.url).searchParams;
  const month = params.get("month");
  if (month !== null && !/^\d{4}-\d{2}$/.test(month)) {
    return NextResponse.json({ error: "Mês inválido. Use YYYY-MM." }, { status: 400 });
  }
  const result = await runAudited(
    "get_monthly_report",
    req.headers.get("authorization"),
    { month: month ?? undefined },
    {},
    getMonthlyReport
  );
  return NextResponse.json(result.json, { status: result.status });
}
