import { NextResponse } from "next/server";
import { createFixedBill, listFixedBills, runAudited } from "@/lib/server/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: Request) {
  const result = await runAudited("list_fixed_bills", req.headers.get("authorization"), {}, {}, listFixedBills);
  return NextResponse.json(result.json, { status: result.status });
}

export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const result = await runAudited("create_fixed_bill", req.headers.get("authorization"), body, {}, createFixedBill);
  return NextResponse.json(result.json, { status: result.status });
}
