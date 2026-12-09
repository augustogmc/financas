import { NextResponse } from "next/server";
import { getExportCsv, runAudited } from "@/lib/server/backend";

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
    "get_export_csv",
    req.headers.get("authorization"),
    { month: month ?? undefined },
    {},
    getExportCsv
  );
  if (result.status !== 200) return NextResponse.json(result.json, { status: result.status });
  const { csv, filename, count } = result.json as { csv: string; filename: string; count: number };
  return new NextResponse(csv, {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "X-Lancamentos": String(count),
    },
  });
}
