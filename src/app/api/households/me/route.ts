import { NextResponse } from "next/server";
import { getHouseholdMe } from "@/lib/server/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: Request) {
  const result = await getHouseholdMe(req.headers.get("authorization"));
  return NextResponse.json(result.json, { status: result.status });
}
