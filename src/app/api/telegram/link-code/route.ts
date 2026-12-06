import { NextResponse } from "next/server";
import { createTelegramLinkCode } from "@/lib/server/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * POST /api/telegram/link-code — gera o código de vínculo do Telegram
 * (8 caracteres, válido por 10 minutos). O front envia o refresh token
 * da sessão atual; o servidor cifra com BOT_LINK_SECRET e grava em
 * telegram_link_codes. Só o código volta — nunca o token, cifrado ou
 * em claro. Sem auditoria de propósito: os argumentos conteriam o
 * refresh token (mesmo redigido, não vale o risco).
 */
export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const result = await createTelegramLinkCode(req.headers.get("authorization"), body);
  return NextResponse.json(result.json, { status: result.status });
}
