import { NextResponse } from "next/server";
import { markFixedBillPaid, runAudited } from "@/lib/server/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const result = await runAudited("pay_fixed_bill", req.headers.get("authorization"), {}, { id }, markFixedBillPaid);
  return NextResponse.json(result.json, { status: result.status });
}
