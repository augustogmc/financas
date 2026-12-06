import { NextResponse } from "next/server";
import { handleTelegramUpdate, type TelegramUpdate } from "@/lib/server/telegramBot";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * Webhook do bot do Telegram (v1.3, serverless na Vercel).
 *
 * O Telegram chama POST /api/telegram/webhook a cada mensagem. O bot NÃO
 * usa polling na Vercel: não há processo persistente.
 *
 * SEGURANÇA: o Telegram envia o header
 * X-Telegram-Bot-Api-Secret-Token com o valor configurado no setWebhook.
 * Sem TELEGRAM_WEBHOOK_SECRET configurado no servidor, ou com o header
 * ausente/divergente, TUDO é recusado com 401 — ninguém consegue mandar
 * gasto falso se passando pelo Telegram. O segredo vive em variável de
 * ambiente da Vercel (não NEXT_PUBLIC_), nunca no código.
 */
export async function POST(req: Request) {
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
  const received = req.headers.get("x-telegram-bot-api-secret-token");
  if (!secret || !received || received !== secret) {
    return NextResponse.json({ error: "Não autorizado." }, { status: 401 });
  }
  const update = (await req.json().catch(() => null)) as TelegramUpdate | null;
  if (!update || typeof update !== "object") {
    return NextResponse.json({ error: "Update inválido." }, { status: 400 });
  }
  await handleTelegramUpdate(update);
  return NextResponse.json({ ok: true });
}
