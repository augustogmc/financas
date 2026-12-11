import { NextResponse } from "next/server";
import { anonClient, requireNoServiceRole } from "@/lib/server/backend";
import { runPluggySync } from "@/lib/server/pluggySync";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

// Sincronização diária da Pluggy (v1.33.0), disparada pelo cron da
// Vercel (vercel.json: 0 12 * * * UTC = 09:00 -03). A Vercel envia
// Authorization: Bearer <CRON_SECRET> automaticamente; sem o segredo
// (ou sem ele configurado) a rota falha fechado — ninguém dispara a
// sincronização de fora sem ele. Percorre todos os pluggy_items com
// status 'active' (função SECURITY DEFINER get_active_pluggy_items).
// Não usa JWT de usuário: as credenciais Pluggy são do servidor.
export async function GET(req: Request) {
  try {
    requireNoServiceRole();
    const secret = process.env.CRON_SECRET;
    if (!secret) return NextResponse.json({ error: "CRON_SECRET não configurado." }, { status: 500 });
    const auth = req.headers.get("authorization");
    if (auth !== `Bearer ${secret}`) return NextResponse.json({ error: "Não autorizado." }, { status: 401 });
    const result = await runPluggySync({ db: anonClient() });
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Erro interno.";
    console.error("[pluggy-sync]", message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
