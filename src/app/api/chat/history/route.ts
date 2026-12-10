import { NextResponse } from "next/server";
import { authenticate, HttpError } from "@/lib/server/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Histórico do chat no site (v1.31.0, migração 0014).
 *
 * GET /api/chat/history — JWT do app no Authorization. Devolve as últimas
 * 100 mensagens do PRÓPRIO usuário na casa atual, em ordem cronológica:
 * { ok: true, messages: [{ role, content, actions, created_at }] }.
 * Cada usuário só vê o próprio histórico (RLS por usuário/casa).
 */
export async function GET(req: Request) {
  let auth;
  try {
    auth = await authenticate(req.headers.get("authorization"));
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 401;
    const message = err instanceof Error ? err.message : "Não autorizado.";
    return NextResponse.json({ error: message }, { status });
  }
  const { data, error } = await auth.db
    .from("web_chat_messages")
    .select("role, content, actions, created_at")
    .eq("user_id", auth.userId)
    .eq("household_id", auth.household.id)
    .order("created_at", { ascending: true })
    .limit(100);
  if (error) {
    console.error("Histórico do chat não carregado:", error.message);
    return NextResponse.json(
      { error: "Não consegui carregar o histórico do chat." },
      { status: 500 }
    );
  }
  return NextResponse.json({ ok: true, messages: data ?? [] });
}
