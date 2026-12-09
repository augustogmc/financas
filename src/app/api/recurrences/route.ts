import { NextResponse } from "next/server";
import { getRecurrences, runAudited } from "@/lib/server/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: Request) {
  const result = await runAudited("get_recurrences", req.headers.get("authorization"), {}, {}, getRecurrences);
  return NextResponse.json(result.json, { status: result.status });
}
