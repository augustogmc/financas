-- ---------------------------------------------------------------------------
-- 0014_web_chat_messages.sql — Chat no site (v1.31.0).
--
-- web_chat_messages: histórico do chat no site, por usuário dentro da
-- casa. O painel de chat (botão flutuante, sem aba nova) usa o mesmo
-- assistente do Telegram; o histórico precisa persistir porque as
-- confirmações pendentes do assistente vivem em estado persistido
-- (telegram_pending) e a conversa deve continuar depois de recarregar.
--
-- RLS: igual a budgets/goals/fixed_bills (migração 0005/0011): cada
-- usuário só lê o PRÓPRIO histórico dentro da casa (um usuário não vê
-- o chat do outro membro, como cada chat do Telegram é só do seu dono);
-- escrita só para o próprio usuário dentro da casa. Sem política de
-- update (append-only): o histórico nunca é editado, só inserido e
-- apagado pelo próprio dono.
-- ---------------------------------------------------------------------------

create table if not exists public.web_chat_messages (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  household_id uuid not null references public.households (id) on delete cascade,
  role text not null check (role in ('user', 'assistant')),
  content text not null check (char_length(content) <= 4000),
  actions jsonb,
  created_at timestamptz not null default now()
);

alter table public.web_chat_messages enable row level security;

drop policy if exists "web_chat_messages_select_own" on public.web_chat_messages;
create policy "web_chat_messages_select_own" on public.web_chat_messages
  for select using (
    auth.uid() = user_id
    and public.is_household_member(household_id)
  );
drop policy if exists "web_chat_messages_insert_own" on public.web_chat_messages;
create policy "web_chat_messages_insert_own" on public.web_chat_messages
  for insert with check (
    auth.uid() = user_id
    and public.is_household_member(household_id)
  );
drop policy if exists "web_chat_messages_delete_own" on public.web_chat_messages;
create policy "web_chat_messages_delete_own" on public.web_chat_messages
  for delete using (auth.uid() = user_id);

create index if not exists web_chat_messages_user_household_created_idx
  on public.web_chat_messages (user_id, household_id, created_at);
