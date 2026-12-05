-- Gerenciamento Financeiro — migração 0002: auditoria das ações via MCP.
-- Projeto: financas-vercel-supabase-mcp
-- Executar no SQL Editor do Supabase DEPOIS da 0001_init.sql
-- (ou via Supabase CLI: supabase db push).
-- NÃO colar nenhuma chave real neste arquivo.
--
-- Desenho aprovado pelo Augusto:
--   IA -> MCP -> Backend -> Supabase (RLS)
-- O backend é a única origem das ações do MCP. Cada chamada autenticada
-- do backend grava UMA linha em public.audit_logs — inclusive quando a
-- operação falha (status = 'error', com a mensagem em `error`).
-- Chamadas sem JWT válido não chegam a gravar linha: não há usuário a
-- quem atribuir a ação (auth.uid() é nulo); essas tentativas ficam só
-- no log do servidor (console), com 401. Isso é documentado no README.
--
-- NUNCA são gravados segredos: o backend remove (redact) qualquer campo
-- com nome de token/senha/chave antes de gravar `arguments`.

create table if not exists public.audit_logs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  tool text not null,
  entity_type text not null,
  entity_id uuid,
  arguments jsonb not null default '{}'::jsonb,
  status text not null check (status in ('success', 'error')),
  error text,
  created_at timestamptz not null default now()
);

create index if not exists idx_audit_logs_user_created
  on public.audit_logs (user_id, created_at desc);
create index if not exists idx_audit_logs_tool_created
  on public.audit_logs (tool, created_at desc);

-- ---------------------------------------------------------------------------
-- RLS: cada usuário só vê as PRÓPRIAS linhas de auditoria.
-- Insert só com auth.uid() = user_id, para o backend não conseguir
-- gravar auditoria em nome de outro usuário nem com JWT alheio.
-- Não há política de update/delete: o log é append-only. Nem o dono
-- consegue alterar ou apagar as próprias linhas de auditoria.
-- ---------------------------------------------------------------------------
alter table public.audit_logs enable row level security;

drop policy if exists "audit_logs_select_own" on public.audit_logs;
create policy "audit_logs_select_own" on public.audit_logs
  for select using (auth.uid() = user_id);

drop policy if exists "audit_logs_insert_own" on public.audit_logs;
create policy "audit_logs_insert_own" on public.audit_logs
  for insert with check (auth.uid() = user_id);

-- Sem políticas de update/delete de propósito: auditoria é imutável.
