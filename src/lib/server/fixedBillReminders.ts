// Envio do lembrete diário de contas fixas (v1.12.0).
//
// Chamado pelo cron da Vercel (1×/dia, 08:00–08:59 -03) e pelo botão
// "Testar lembrete" (app) / "🔔 Testar lembrete" (bot), que mandam o
// lembrete na hora para a própria casa — mesmo código, mesmo caminho.
//
// Fonte: função SECURITY DEFINER get_due_fixed_bills(p_month) (migração
// 0011): contas ativas não pagas no mês + chat vinculado de cada membro
// da casa. A janela (vence em até 3 dias ou vencida) é filtrada aqui
// pela lógica pura de telegram-bot/src/fixedBills.ts. Uma mensagem por
// chat, com um botão [Pagar] por conta. Sem IA, sem custo do limite.
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  billsToRemind,
  formatReminderMessage,
  type FixedBill,
} from "../../../telegram-bot/src/fixedBills.js";
import { formatBRL, todayBrasilia } from "../../../telegram-bot/src/parse.js";

export interface ReminderRunResult {
  households: number;
  chats: number;
  bills: number;
}

interface DueRow {
  household_id: string;
  chat_id: number;
  bill_id: string;
  name: string;
  amount: number;
  due_day: number;
  category: string;
  last_paid_month: string | null;
}

export async function runFixedBillReminders(
  db: SupabaseClient,
  householdId?: string
): Promise<ReminderRunResult> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN não configurado no servidor.");
  const today = todayBrasilia();
  const { data, error } = await db.rpc("get_due_fixed_bills", { p_month: today.slice(0, 7) });
  if (error) throw new Error(error.message);
  const rows = ((data ?? []) as DueRow[]).filter((r) => !householdId || r.household_id === householdId);

  const byChat = new Map<number, { householdId: string; bills: FixedBill[] }>();
  for (const r of rows) {
    const entry = byChat.get(r.chat_id) ?? { householdId: r.household_id, bills: [] };
    entry.bills.push({
      id: r.bill_id,
      name: r.name,
      amount: Number(r.amount),
      due_day: r.due_day,
      category: r.category,
      is_active: true,
      last_paid_month: r.last_paid_month,
    });
    byChat.set(r.chat_id, entry);
  }

  let chats = 0;
  let bills = 0;
  const households = new Set<string>();
  for (const [chatId, { householdId: hid, bills: list }] of byChat) {
    const text = formatReminderMessage(list, today);
    if (!text) continue;
    const due = billsToRemind(list, today);
    const keyboard = due.map((b) => [{ text: `Pagar ${b.name} (${formatBRL(Number(b.amount))})`, callback_data: `fb:pay:${b.id}` }]);
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text, reply_markup: { inline_keyboard: keyboard } }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`Falha ao enviar lembrete para o chat ${chatId}: ${res.status} ${detail}`);
    }
    households.add(hid);
    chats += 1;
    bills += due.length;
  }
  return { households: households.size, chats, bills };
}
