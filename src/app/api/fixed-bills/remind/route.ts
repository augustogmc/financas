import { NextResponse } from "next/server";
import { remindFixedBills, runAudited } from "@/lib/server/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(req: Request) {
  const result = await runAudited("remind_fixed_bills", req.headers.get("authorization"), {}, {}, remindFixedBills);
  return NextResponse.json(result.json, { status: result.status });
}
