-- Gerenciamento Financeiro — migração 0007: onboarding guiado do bot (v1.5).
-- Projeto: financas-vercel-supabase-mcp
-- Executar no SQL Editor do Supabase DEPOIS da 0006_fix_link_functions.sql
-- (ou via Supabase CLI: supabase db push).
-- NÃO colar nenhuma chave real neste arquivo.
--
-- O que esta migração cria:
-- - profiles.monthly_income: renda mensal do usuário, preenchida pelo
--   onboarding do Telegram (3 perguntas: renda, custos fixos, meta).
--   É dado do USUÁRIO, não da casa: cada membro tem a sua renda.
-- - telegram_onboarding: estado do onboarding por chat (o webhook
--   serverless não tem memória entre invocações). Uma linha por chat,
--   com o passo atual e os dados já respondidos em jsonb. Nada é salvo
--   em transactions/budgets/goals antes da confirmação no resumo — esta
--   tabela guarda só o rascunho, e a linha é apagada ao concluir ou
--   cancelar. O bot lê/grava com o JWT do usuário vinculado (auth.db),
--   nunca com anon sem RLS.

-- Renda mensal do usuário (nullable: quem pula a pergunta não tem renda).
alter table public.profiles
  add column if not exists monthly_income numeric(12, 2)
  check (monthly_income is null or monthly_income > 0);

-- ---------------------------------------------------------------------------
-- telegram_onboarding: estado do onboarding por chat.
-- step é o passo atual; data guarda as respostas (renda, custos fixos,
-- meta) em jsonb. updated_at só para depuração.
-- ---------------------------------------------------------------------------
create table if not exists public.telegram_onboarding (
  chat_id bigint primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  step text not null check (step in (
    'welcome', 'income', 'fixed_costs', 'fixed_cost_value',
    'goal_kind', 'goal_title', 'goal_amount', 'goal_deadline', 'summary'
  )),
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

create index if not exists idx_telegram_onboarding_user
  on public.telegram_onboarding (user_id);

-- ---------------------------------------------------------------------------
-- RLS: cada usuário só vê e altera o PRÓPRIO estado de onboarding.
-- Select/insert/update/delete só com auth.uid() = user_id. O upsert do
-- bot (uma linha por chat) precisa da política de update — diferente de
-- telegram_pending, aqui o rascunho É editado a cada resposta.
-- ---------------------------------------------------------------------------
alter table public.telegram_onboarding enable row level security;

drop policy if exists "telegram_onboarding_select_own" on public.telegram_onboarding;
create policy "telegram_onboarding_select_own" on public.telegram_onboarding
  for select using (auth.uid() = user_id);

drop policy if exists "telegram_onboarding_insert_own" on public.telegram_onboarding;
create policy "telegram_onboarding_insert_own" on public.telegram_onboarding
  for insert with check (auth.uid() = user_id);

drop policy if exists "telegram_onboarding_update_own" on public.telegram_onboarding;
create policy "telegram_onboarding_update_own" on public.telegram_onboarding
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);

drop policy if exists "telegram_onboarding_delete_own" on public.telegram_onboarding;
create policy "telegram_onboarding_delete_own" on public.telegram_onboarding
  for delete using (auth.uid() = user_id);
