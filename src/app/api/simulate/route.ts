import { NextResponse } from "next/server";
import { runAudited, simulatePurchase } from "@/lib/server/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: Request) {
  const params = new URL(req.url).searchParams;
  const body = {
    amount: Number(params.get("amount") ?? ""),
    installments: params.get("installments") === null ? 1 : Number(params.get("installments")),
  };
  const result = await runAudited("simulate_purchase", req.headers.get("authorization"), body, {}, simulatePurchase);
  return NextResponse.json(result.json, { status: result.status });
}
