import { NextResponse } from "next/server";
import { getProjection, runAudited } from "@/lib/server/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: Request) {
  const result = await runAudited("get_projection", req.headers.get("authorization"), {}, {}, getProjection);
  return NextResponse.json(result.json, { status: result.status });
}
