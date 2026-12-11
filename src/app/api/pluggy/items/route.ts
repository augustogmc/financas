import { NextResponse } from "next/server";
import {
  deletePluggyItem,
  listPluggyItems,
  runAudited,
  savePluggyItem,
} from "@/lib/server/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Itens Pluggy (v1.32.0): persistir/listar/remover as conexões de banco.
 * O GET /v2/items não existe para contas do Meu Pluggy, então o itemId
 * precisa ser guardado no onSuccess do widget (POST) — sem ele a
 * conexão se perde. Todas as rotas exigem o JWT do app.
 *
 * GET /api/pluggy/items — lista os itens do usuário.
 * POST /api/pluggy/items — corpo { itemId, institutionName? }; upsert
 *   por (user_id, item_id); preenche consent_expires_at quando a Pluggy
 *   responde (se falhar, grava sem ele).
 * DELETE /api/pluggy/items — corpo { itemId }; remove só da nossa
 *   tabela (não revoga a autorização na Pluggy — isso é no Meu Pluggy
 *   ou no app do banco).
 */
export async function GET(req: Request) {
  const result = await runAudited(
    "list_pluggy_items",
    req.headers.get("authorization"),
    {},
    {},
    listPluggyItems
  );
  return NextResponse.json(result.json, { status: result.status });
}

export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const result = await runAudited(
    "save_pluggy_item",
    req.headers.get("authorization"),
    body,
    {},
    savePluggyItem
  );
  return NextResponse.json(result.json, { status: result.status });
}

export async function DELETE(req: Request) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const result = await runAudited(
    "delete_pluggy_item",
    req.headers.get("authorization"),
    body,
    {},
    deletePluggyItem
  );
  return NextResponse.json(result.json, { status: result.status });
}
