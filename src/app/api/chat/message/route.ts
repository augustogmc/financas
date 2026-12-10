import { NextResponse } from "next/server";
import { authenticate, HttpError, type Authed } from "@/lib/server/backend";
import {
  handleWebChatAction,
  handleWebChatMessage,
} from "@/lib/server/telegramBot";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

const MAX_MESSAGE_CHARS = 4000;

/**
 * Chat no site (v1.31.0): mesmo assistente do Telegram, sem Telegram.
 *
 * POST /api/chat/message — JWT do app no Authorization. Corpo:
 *   { "message": "gastei 30 de uber" } — texto do usuário, ou
 *   { "action": "sv:undo", "label": "Desfazer" } — toque num botão de ação.
 * Devolve { ok: true, messages: [{ text, buttons?, document? }] }.
 * Só TEXTO nesta versão (foto e voz ficam para depois).
 *
 * O histórico vai para web_chat_messages (migração 0014). A escrita do
 * histórico é um extra: se falhar (ex.: migração ainda não aplicada), o
 * chat continua funcionando — só não persiste. Nunca derruba a resposta.
 */
async function saveHistory(
  auth: Authed,
  role: "user" | "assistant",
  content: string,
  actions?: unknown
): Promise<void> {
  try {
    const { error } = await auth.db.from("web_chat_messages").insert({
      user_id: auth.userId,
      household_id: auth.household.id,
      role,
      content,
      actions: actions ?? null,
    });
    if (error) console.warn("Histórico do chat não salvo:", error.message);
  } catch (err) {
    console.warn("Histórico do chat não salvo:", err instanceof Error ? err.message : err);
  }
}

export async function POST(req: Request) {
  let auth: Authed;
  try {
    auth = await authenticate(req.headers.get("authorization"));
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 401;
    const message = err instanceof Error ? err.message : "Não autorizado.";
    return NextResponse.json({ error: message }, { status });
  }

  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const action = typeof body.action === "string" ? body.action : "";
  const label = typeof body.label === "string" ? body.label : "";
  const message = typeof body.message === "string" ? body.message.trim() : "";

  try {
    if (action) {
      const messages = await handleWebChatAction(auth, auth.token, action);
      await saveHistory(auth, "user", label || "Ação");
      for (const m of messages) await saveHistory(auth, "assistant", m.text, m.buttons ?? null);
      return NextResponse.json({ ok: true, messages });
    }
    if (!message) {
      return NextResponse.json({ error: "Envie uma mensagem ou uma ação." }, { status: 400 });
    }
    if (message.length > MAX_MESSAGE_CHARS) {
      return NextResponse.json(
        { error: `Mensagem longa demais (limite de ${MAX_MESSAGE_CHARS} caracteres).` },
        { status: 400 }
      );
    }
    const messages = await handleWebChatMessage(auth, auth.token, message);
    await saveHistory(auth, "user", message);
    for (const m of messages) await saveHistory(auth, "assistant", m.text, m.buttons ?? null);
    return NextResponse.json({ ok: true, messages });
  } catch (err) {
    console.error("Erro no chat no site:", err instanceof Error ? err.message : err);
    return NextResponse.json(
      { error: "Ops, algo deu errado por aqui. Pode tentar de novo?" },
      { status: 500 }
    );
  }
}
