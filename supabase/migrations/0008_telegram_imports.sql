-- Gerenciamento Financeiro — migração 0008: rascunho de importação de extrato (v1.6).
-- Projeto: financas-vercel-supabase-mcp
-- Executar no SQL Editor do Supabase DEPOIS da 0007_onboarding.sql.
-- NÃO colar nenhuma chave real neste arquivo.
--
-- Por que esta tabela existe: o bot como webhook serverless não tem
-- memória entre invocações. O extrato importado (lista de transações
-- extraída do documento) aguarda confirmação com botões
-- [Importar tudo] / [Cancelar]: um rascunho por (usuário, chat),
-- expira em 30 minutos (o back-end descarta o vencido ao ler). Nada é
-- salvo em `transactions` antes da confirmação; a linha é apagada ao
-- confirmar, cancelar ou expirar.
--
-- PRIVACIDADE: aqui ficam SÓ as transações extraídas do texto já
-- anonimizado (descrição genérica, valor, data, categoria). NENHUM byte
-- de imagem, áudio ou documento é guardado aqui nem em nenhuma outra
-- tabela — não há Storage, coluna bytea nem arquivo em disco no fluxo
-- do bot. Os buffers vivem só em memória durante o processamento.
--
-- Não reutilizamos telegram_pending: o formato é outro (lista, não um
-- gasto único) e o callback de confirmação é outro ("import_confirm").

create table if not exists public.telegram_imports (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  chat_id bigint not null,
  transactions jsonb not null,
  created_at timestamptz not null default now(),
  unique (user_id, chat_id)
);

create index if not exists idx_telegram_imports_user_chat
  on public.telegram_imports (user_id, chat_id);

-- ---------------------------------------------------------------------------
-- RLS: cada usuário só vê as PRÓPRIAS importações pendentes.
-- Select/insert/delete só com auth.uid() = user_id. Não há política de
-- update: o rascunho é substituído por upsert, nunca editado.
-- ---------------------------------------------------------------------------
alter table public.telegram_imports enable row level security;

drop policy if exists "telegram_imports_select_own" on public.telegram_imports;
create policy "telegram_imports_select_own" on public.telegram_imports
  for select using (auth.uid() = user_id);

drop policy if exists "telegram_imports_insert_own" on public.telegram_imports;
create policy "telegram_imports_insert_own" on public.telegram_imports
  for insert with check (auth.uid() = user_id);

drop policy if exists "telegram_imports_delete_own" on public.telegram_imports;
create policy "telegram_imports_delete_own" on public.telegram_imports
  for delete using (auth.uid() = user_id);

-- Sem política de update de propósito: rascunho não é editável.
