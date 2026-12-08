import { NextResponse } from "next/server";
import { anonClient, requireNoServiceRole } from "@/lib/server/backend";
import { runFixedBillReminders } from "@/lib/server/fixedBillReminders";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

// Lembrete diário de contas fixas (v1.12.0), disparado pelo cron da
// Vercel (vercel.json: 0 11 * * * UTC = 08:00 -03). A Vercel envia
// Authorization: Bearer <CRON_SECRET> automaticamente; sem o segredo
// (ou sem ele configurado) a rota falha fechado — ninguém dispara o
// lembrete de fora sem ele.
export async function GET(req: Request) {
  try {
    requireNoServiceRole();
    const secret = process.env.CRON_SECRET;
    if (!secret) return NextResponse.json({ error: "CRON_SECRET não configurado." }, { status: 500 });
    const auth = req.headers.get("authorization");
    if (auth !== `Bearer ${secret}`) return NextResponse.json({ error: "Não autorizado." }, { status: 401 });
    const result = await runFixedBillReminders(anonClient());
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Erro interno.";
    console.error("[fixed-bill-reminders]", message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
