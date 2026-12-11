-- ---------------------------------------------------------------------------
-- 0016_pluggy_sync.sql — Sincronização Pluggy: transações e saldos (v1.33.0).
--
-- pluggy_accounts: contas (corrente, poupança, cartão) de cada item
-- conectado, com o saldo atual. A sincronização (cron diário + botão
-- manual na Conta) lê contas e transações da Pluggy e grava aqui.
--
-- transactions ganha source ('manual' | 'pluggy') e external_id (id da
-- transação na Pluggy). Dedupe pelo índice único
-- (household_id, source, external_id): reimportar a mesma transação não
-- duplica. Linhas manuais têm external_id NULL — e NULLs não conflitam
-- no índice único, então nada muda para os lançamentos existentes.
--
-- As funções SECURITY DEFINER abaixo são o único caminho do cron (sem
-- JWT de usuário) para ler os itens ativos e gravar os dados
-- sincronizados — mesmo padrão da get_due_fixed_bills (migração 0011).
-- Nenhuma delas recebe segredo nem devolve dado sensível: só ids e
-- contagens. O conteúdo sensível (descrições/valores) nunca vai para a
-- auditoria: log_pluggy_sync grava só item_id e contagens.
--
-- Escopo mínimo: só contas + transações. Nada de identidade, CPF,
-- agência/conta, crédito, empréstimos ou investimentos é persistido
-- (owner/taxNumber da conta e paymentData da transação são descartados).
-- ---------------------------------------------------------------------------

-- pluggy_accounts: uma linha por conta da Pluggy dentro de um item.
create table if not exists public.pluggy_accounts (
  id uuid primary key default gen_random_uuid(),
  account_id text not null,
  item_id uuid not null references public.pluggy_items (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  household_id uuid not null references public.households (id) on delete cascade,
  name text not null,
  type text not null,
  subtype text,
  balance numeric(12, 2) not null default 0,
  currency text not null default 'BRL',
  updated_at timestamptz not null default now(),
  unique (item_id, account_id)
);

alter table public.pluggy_accounts enable row level security;

drop policy if exists "pluggy_accounts_select_own" on public.pluggy_accounts;
create policy "pluggy_accounts_select_own" on public.pluggy_accounts
  for select using (
    auth.uid() = user_id
    and public.is_household_member(household_id)
  );
drop policy if exists "pluggy_accounts_insert_own" on public.pluggy_accounts;
create policy "pluggy_accounts_insert_own" on public.pluggy_accounts
  for insert with check (
    auth.uid() = user_id
    and public.is_household_member(household_id)
  );
drop policy if exists "pluggy_accounts_update_own" on public.pluggy_accounts;
create policy "pluggy_accounts_update_own" on public.pluggy_accounts
  for update using (auth.uid() = user_id)
  with check (auth.uid() = user_id);
drop policy if exists "pluggy_accounts_delete_own" on public.pluggy_accounts;
create policy "pluggy_accounts_delete_own" on public.pluggy_accounts
  for delete using (auth.uid() = user_id);

create index if not exists pluggy_accounts_user_household_idx
  on public.pluggy_accounts (user_id, household_id);

-- transactions: origem do lançamento + id externo para dedupe.
alter table public.transactions
  add column if not exists source text not null default 'manual';
alter table public.transactions
  add column if not exists external_id text;

-- Índice único para o dedupe da sincronização. O ON CONFLICT da função
-- insert_pluggy_transaction depende dele. NULLs não conflitam, então os
-- lançamentos manuais (external_id NULL) não são afetados.
create unique index if not exists transactions_pluggy_dedupe_idx
  on public.transactions (household_id, source, external_id);

-- pluggy_items: quando foi a última sincronização bem-sucedida.
alter table public.pluggy_items
  add column if not exists last_synced_at timestamptz;

-- ---------------------------------------------------------------------------
-- get_active_pluggy_items(): itens ativos para o cron/manual, com o chat do
-- Telegram do dono (para o aviso de vencimento da autorização). Sem JWT:
-- o cron usa anonClient() + esta função SECURITY DEFINER.
-- ---------------------------------------------------------------------------
create or replace function public.get_active_pluggy_items()
returns table (
  id uuid,
  user_id uuid,
  household_id uuid,
  item_id text,
  institution_name text,
  status text,
  consent_expires_at timestamptz,
  chat_id bigint
)
language sql stable security definer
set search_path = public
as $$
  select pi.id, pi.user_id, pi.household_id, pi.item_id, pi.institution_name,
    pi.status, pi.consent_expires_at, tl.chat_id
  from public.pluggy_items pi
  left join public.telegram_links tl on tl.user_id = pi.user_id
  where pi.status = 'active';
$$;

-- ---------------------------------------------------------------------------
-- upsert_pluggy_account(): grava/atualiza uma conta da Pluggy. user_id e
-- household_id vêm do item (não dos argumentos) — o chamador nunca escolhe
-- a casa. Não persiste owner, taxNumber, número da conta nem bankData.
-- ---------------------------------------------------------------------------
create or replace function public.upsert_pluggy_account(
  p_item_id uuid,
  p_account_id text,
  p_name text,
  p_type text,
  p_subtype text,
  p_balance numeric,
  p_currency text
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid;
  v_household_id uuid;
  v_id uuid;
begin
  select user_id, household_id into v_user_id, v_household_id
    from public.pluggy_items where id = p_item_id;
  if v_user_id is null then
    raise exception 'item Pluggy não encontrado';
  end if;
  insert into public.pluggy_accounts
    (item_id, account_id, user_id, household_id, name, type, subtype, balance, currency, updated_at)
  values
    (p_item_id, p_account_id, v_user_id, v_household_id, p_name, p_type, p_subtype, p_balance, p_currency, now())
  on conflict (item_id, account_id) do update set
    name = excluded.name,
    type = excluded.type,
    subtype = excluded.subtype,
    balance = excluded.balance,
    currency = excluded.currency,
    updated_at = now()
  returning id into v_id;
  return v_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- insert_pluggy_transaction(): insere um lançamento importado, com dedupe
-- pelo índice único (household_id, source, external_id). Devolve true
-- quando inseriu e false quando já existia. user_id/household_id vêm do
-- item. A origem é sempre 'pluggy' (fixa aqui, nunca no argumento).
-- ---------------------------------------------------------------------------
create or replace function public.insert_pluggy_transaction(
  p_item_id uuid,
  p_type text,
  p_description text,
  p_amount numeric,
  p_category text,
  p_date date,
  p_external_id text
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid;
  v_household_id uuid;
  v_rowcount integer;
begin
  if p_type not in ('receita', 'despesa') then
    raise exception 'tipo de transação inválido';
  end if;
  if p_amount is null or p_amount <= 0 then
    raise exception 'valor da transação inválido';
  end if;
  if p_external_id is null or p_external_id = '' then
    raise exception 'external_id obrigatório';
  end if;
  select user_id, household_id into v_user_id, v_household_id
    from public.pluggy_items where id = p_item_id;
  if v_user_id is null then
    raise exception 'item Pluggy não encontrado';
  end if;
  insert into public.transactions
    (user_id, household_id, type, description, amount, category, date, source, external_id)
  values
    (v_user_id, v_household_id, p_type, p_description, p_amount, p_category, p_date, 'pluggy', p_external_id)
  on conflict (household_id, source, external_id) do nothing;
  get diagnostics v_rowcount = row_count;
  return v_rowcount > 0;
end;
$$;

-- ---------------------------------------------------------------------------
-- mark_pluggy_item_synced(): após uma sincronização bem-sucedida, atualiza
-- status, vencimento da autorização e last_synced_at. Quando o status não
-- é 'active', last_synced_at não muda (a última sincronização válida fica
-- preservada).
-- ---------------------------------------------------------------------------
create or replace function public.mark_pluggy_item_synced(
  p_item_id uuid,
  p_status text,
  p_consent_expires_at timestamptz
)
returns void
language sql
security definer
set search_path = public
as $$
  update public.pluggy_items
  set status = p_status,
      consent_expires_at = coalesce(p_consent_expires_at, consent_expires_at),
      last_synced_at = case when p_status = 'active' then now() else last_synced_at end
  where id = p_item_id;
$$;

-- ---------------------------------------------------------------------------
-- mark_pluggy_item_error(): item com erro de autorização (LOGIN_ERROR /
-- USER_AUTHORIZATION_EXPIRED): marca status 'error' sem tocar em
-- last_synced_at, para a próxima sincronização tentar de novo.
-- ---------------------------------------------------------------------------
create or replace function public.mark_pluggy_item_error(
  p_item_id uuid,
  p_consent_expires_at timestamptz
)
returns void
language sql
security definer
set search_path = public
as $$
  update public.pluggy_items
  set status = 'error',
      consent_expires_at = coalesce(p_consent_expires_at, consent_expires_at)
  where id = p_item_id;
$$;

-- ---------------------------------------------------------------------------
-- log_pluggy_sync(): uma linha em audit_logs por item sincronizado, com
-- item_id e contagens — sem descrições nem valores de transações.
-- ---------------------------------------------------------------------------
create or replace function public.log_pluggy_sync(
  p_user_id uuid,
  p_household_id uuid,
  p_item_id uuid,
  p_imported integer,
  p_existing integer,
  p_skipped integer,
  p_accounts integer,
  p_status text,
  p_error text
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_item_id text;
begin
  select item_id into v_item_id from public.pluggy_items where id = p_item_id;
  insert into public.audit_logs
    (user_id, household_id, tool, entity_type, entity_id, arguments, status, error)
  values (
    p_user_id,
    p_household_id,
    'pluggy_sync',
    'pluggy_item',
    p_item_id,
    jsonb_build_object(
      'item_id', coalesce(v_item_id, ''),
      'imported', p_imported,
      'existing', p_existing,
      'skipped', p_skipped,
      'accounts', p_accounts
    ),
    p_status,
    p_error
  );
end;
$$;
