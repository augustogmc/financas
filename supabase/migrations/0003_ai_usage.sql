-- Gerenciamento Financeiro — migração 0003: medição de custo de IA por usuário.
-- Projeto: financas-vercel-supabase-mcp
-- Executar no SQL Editor do Supabase DEPOIS da 0002_audit.sql
-- (ou via Supabase CLI: supabase db push).
-- NÃO colar nenhuma chave real neste arquivo.
--
-- Desenho aprovado pelo Augusto (v1.2, sem MCP no caminho crítico):
--   Bot do Telegram -> Backend -> Supabase (RLS)
-- Cada chamada ao Gemini feita em nome de um usuário (hoje só via bot,
-- amanhã qualquer origem) gera UMA linha em public.ai_usage, gravada
-- pelo backend com o JWT do usuário — igual ao padrão de audit_logs.
-- Com ela dá para saber o custo de IA por usuário por mês:
--   select user_id, sum(cost_usd) from public.ai_usage
--   where created_at >= date_trunc('month', now())
--   group by user_id;
-- O custo é ESTIMADO pelo chamador (tokens x preço do modelo). O preço
-- de referência vive no código do bot (telegram-bot/src/pricing.ts) e
-- deve ser conferido no Google AI Studio — o backend só soma o que
-- recebe, depois de validar com zod (tokens >= 0, cost_usd >= 0).
-- A cota gratuita do Gemini é POR PROJETO (compartilhada por todos os
-- usuários), não por usuário — por isso o backend impõe um teto mensal
-- por usuário (AI_MONTHLY_CAP_USD) antes de aceitar novos registros.

create table if not exists public.ai_usage (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  source text not null,
  model text not null,
  tokens_in integer not null default 0 check (tokens_in >= 0),
  tokens_out integer not null default 0 check (tokens_out >= 0),
  cost_usd numeric(10, 6) not null default 0 check (cost_usd >= 0),
  created_at timestamptz not null default now()
);

create index if not exists idx_ai_usage_user_created
  on public.ai_usage (user_id, created_at desc);

-- ---------------------------------------------------------------------------
-- RLS: cada usuário só vê as PRÓPRIAS linhas de uso de IA.
-- Insert só com auth.uid() = user_id, para o backend não conseguir
-- gravar uso em nome de outro usuário nem com JWT alheio.
-- Não há política de update/delete: o registro é append-only, igual a
-- audit_logs. Nem o dono consegue alterar ou apagar o próprio uso.
-- ---------------------------------------------------------------------------
alter table public.ai_usage enable row level security;

drop policy if exists "ai_usage_select_own" on public.ai_usage;
create policy "ai_usage_select_own" on public.ai_usage
  for select using (auth.uid() = user_id);

drop policy if exists "ai_usage_insert_own" on public.ai_usage;
create policy "ai_usage_insert_own" on public.ai_usage
  for insert with check (auth.uid() = user_id);

-- Sem políticas de update/delete de propósito: medição é imutável.
