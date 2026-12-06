-- Gerenciamento Financeiro — migração 0004: confirmações pendentes do bot.
-- Projeto: financas-vercel-supabase-mcp
-- Executar no SQL Editor do Supabase DEPOIS da 0003_ai_usage.sql
-- (ou via Supabase CLI: supabase db push).
-- NÃO colar nenhuma chave real neste arquivo.
--
-- Por que esta tabela existe: o bot como webhook serverless na Vercel
-- não tem memória entre invocações — cada update do Telegram pode cair
-- numa instância diferente. O gasto que aguarda confirmação (botões
-- Confirmar/Cancelar) vive aqui: um por (usuário, chat), expira em
-- 30 minutos (o back-end descarta o vencido ao ler). O bot de polling
-- local continua usando memória (Map) e não precisa desta tabela.
-- O gasto só é salvo em `transactions` depois do Confirmar; aqui fica
-- só o rascunho. A linha é apagada ao confirmar, cancelar ou expirar.
-- NÃO colar nenhuma chave real neste arquivo.

create table if not exists public.telegram_pending (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  chat_id bigint not null,
  expense jsonb not null,
  created_at timestamptz not null default now(),
  unique (user_id, chat_id)
);

create index if not exists idx_telegram_pending_user_chat
  on public.telegram_pending (user_id, chat_id);

-- ---------------------------------------------------------------------------
-- RLS: cada usuário só vê as PRÓPRIAS confirmações pendentes.
-- Select/insert/delete só com auth.uid() = user_id. Não há política de
-- update: o rascunho é substituído por upsert, nunca editado.
-- ---------------------------------------------------------------------------
alter table public.telegram_pending enable row level security;

drop policy if exists "telegram_pending_select_own" on public.telegram_pending;
create policy "telegram_pending_select_own" on public.telegram_pending
  for select using (auth.uid() = user_id);

drop policy if exists "telegram_pending_insert_own" on public.telegram_pending;
create policy "telegram_pending_insert_own" on public.telegram_pending
  for insert with check (auth.uid() = user_id);

drop policy if exists "telegram_pending_delete_own" on public.telegram_pending;
create policy "telegram_pending_delete_own" on public.telegram_pending
  for delete using (auth.uid() = user_id);

-- Sem política de update de propósito: rascunho não é editável.
