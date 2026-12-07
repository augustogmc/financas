import { NextResponse } from "next/server";
import { importTransactions, runAudited } from "@/lib/server/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

// POST /api/transactions/import — importa um lote de transações de um
// extrato já confirmado no bot (v1.6). O lote passa por dedupe contra o
// que a casa já tem (mesma data, valor e descrição). Uma só linha de
// auditoria para o lote.
export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const result = await runAudited("import_transactions", req.headers.get("authorization"), body, {}, importTransactions);
  return NextResponse.json(result.json, { status: result.status });
}
