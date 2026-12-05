-- Gerenciamento Financeiro — migração inicial
-- Projeto: financas-vercel-supabase-mcp
-- Executar no SQL Editor do Supabase (ou via Supabase CLI: supabase db push).
-- NÃO colar nenhuma chave real neste arquivo. Não há dados de exemplo aqui:
-- o banco começa vazio. Exemplos de valores estão apenas no README, marcados
-- como exemplos, e nunca são inseridos por esta migração.

-- Extensão para gen_random_uuid() (já presente na maioria dos projetos; idempotente).
create extension if not exists "pgcrypto";

-- ---------------------------------------------------------------------------
-- profiles: um registro por usuário autenticado (auth.users).
-- id = auth.uid(). A linha só existe depois do cadastro via Supabase Auth.
-- ---------------------------------------------------------------------------
create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  email text not null,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- transactions: lançamentos de receita e despesa.
-- amount é sempre positivo; o sinal é dado por type.
-- date é a data do lançamento (não a data de criação do registro).
-- ---------------------------------------------------------------------------
create table if not exists public.transactions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  type text not null check (type in ('receita', 'despesa')),
  description text not null,
  amount numeric(12, 2) not null check (amount > 0),
  category text not null default 'Outros',
  date date not null,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- budgets: limite mensal por categoria de despesa.
-- month no formato 'YYYY-MM' (exemplo: '2026-12').
-- Um usuário só pode ter um limite por categoria em um mesmo mês.
-- ---------------------------------------------------------------------------
create table if not exists public.budgets (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  category text not null,
  monthly_limit numeric(12, 2) not null check (monthly_limit > 0),
  month text not null check (month ~ '^[0-9]{4}-[0-9]{2}$'),
  created_at timestamptz not null default now(),
  unique (user_id, category, month)
);

-- ---------------------------------------------------------------------------
-- goals: metas de economia.
-- saved_amount começa em 0 e nunca fica negativo (o MCP e o frontend
-- também travam retiradas acima do valor guardado).
-- deadline é opcional.
-- ---------------------------------------------------------------------------
create table if not exists public.goals (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  title text not null,
  target_amount numeric(12, 2) not null check (target_amount > 0),
  saved_amount numeric(12, 2) not null default 0 check (saved_amount >= 0),
  deadline date,
  created_at timestamptz not null default now()
);

-- Índices para as consultas do Resumo (por usuário + mês/data).
create index if not exists idx_transactions_user_date
  on public.transactions (user_id, date desc);
create index if not exists idx_budgets_user_month
  on public.budgets (user_id, month);
create index if not exists idx_goals_user
  on public.goals (user_id);

-- ---------------------------------------------------------------------------
-- RLS: ativado em TODAS as tabelas. Sem política, ninguém lê nem escreve.
-- Cada política só permite a linha quando auth.uid() = dono da linha.
-- Nenhum código do frontend ou do MCP usa service_role: ambos usam a
-- chave anon + o JWT do usuário logado, então o Postgres aplica o RLS.
-- ---------------------------------------------------------------------------
alter table public.profiles enable row level security;
alter table public.transactions enable row level security;
alter table public.budgets enable row level security;
alter table public.goals enable row level security;

-- profiles
drop policy if exists "profiles_select_own" on public.profiles;
create policy "profiles_select_own" on public.profiles
  for select using (auth.uid() = id);
drop policy if exists "profiles_insert_own" on public.profiles;
create policy "profiles_insert_own" on public.profiles
  for insert with check (auth.uid() = id);
drop policy if exists "profiles_update_own" on public.profiles;
create policy "profiles_update_own" on public.profiles
  for update using (auth.uid() = id) with check (auth.uid() = id);

-- transactions
drop policy if exists "transactions_select_own" on public.transactions;
create policy "transactions_select_own" on public.transactions
  for select using (auth.uid() = user_id);
drop policy if exists "transactions_insert_own" on public.transactions;
create policy "transactions_insert_own" on public.transactions
  for insert with check (auth.uid() = user_id);
drop policy if exists "transactions_update_own" on public.transactions;
create policy "transactions_update_own" on public.transactions
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
drop policy if exists "transactions_delete_own" on public.transactions;
create policy "transactions_delete_own" on public.transactions
  for delete using (auth.uid() = user_id);

-- budgets
drop policy if exists "budgets_select_own" on public.budgets;
create policy "budgets_select_own" on public.budgets
  for select using (auth.uid() = user_id);
drop policy if exists "budgets_insert_own" on public.budgets;
create policy "budgets_insert_own" on public.budgets
  for insert with check (auth.uid() = user_id);
drop policy if exists "budgets_update_own" on public.budgets;
create policy "budgets_update_own" on public.budgets
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
drop policy if exists "budgets_delete_own" on public.budgets;
create policy "budgets_delete_own" on public.budgets
  for delete using (auth.uid() = user_id);

-- goals
drop policy if exists "goals_select_own" on public.goals;
create policy "goals_select_own" on public.goals
  for select using (auth.uid() = user_id);
drop policy if exists "goals_insert_own" on public.goals;
create policy "goals_insert_own" on public.goals
  for insert with check (auth.uid() = user_id);
drop policy if exists "goals_update_own" on public.goals;
create policy "goals_update_own" on public.goals
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
drop policy if exists "goals_delete_own" on public.goals;
create policy "goals_delete_own" on public.goals
  for delete using (auth.uid() = user_id);

-- ---------------------------------------------------------------------------
-- Criação automática de profiles no cadastro.
-- Quando um usuário se cadastra no Supabase Auth, esta trigger cria a linha
-- correspondente em public.profiles. Se preferir criar o perfil no frontend
-- (upsert após o login), remova esta trigger — o frontend já faz upsert.
-- ---------------------------------------------------------------------------
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, email)
  values (new.id, new.email)
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();
