import { NextResponse } from "next/server";
import { exportAccountData, runAudited } from "@/lib/server/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: Request) {
  const result = await runAudited(
    "export_account_data",
    req.headers.get("authorization"),
    {},
    {},
    exportAccountData
  );
  if (result.status !== 200) return NextResponse.json(result.json, { status: result.status });
  const { filename, data } = result.json as { filename: string; data: unknown };
  return new NextResponse(JSON.stringify(data, null, 2), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
    },
  });
}
