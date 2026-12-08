-- ---------------------------------------------------------------------------
-- 0011_fixed_bills.sql — Contas fixas com lembrete (v1.12.0, item 2 do
-- Kanban Visor/Pierre).
--
-- fixed_bills: conta fixa da casa (nome, valor, dia do vencimento,
-- categoria de despesa). last_paid_month (YYYY-MM) marca o mês em que a
-- conta foi paga; marcar como paga cria o lançamento de despesa e preenche
-- esse campo — uma vez por mês.
--
-- RLS: igual a budgets/goals (migração 0005): leitura para qualquer membro
-- da casa; escrita só para membro com can_add (ou owner).
--
-- get_due_fixed_bills(p_month): SECURITY DEFINER, devolve as contas
-- ATIVAS não pagas no mês dado, com o chat do Telegram vinculado ao
-- usuário dono da conta. O filtro de janela (vence em até N dias ou
-- vencida) fica no TypeScript (telegram-bot/src/fixedBills.ts), para a
-- regra viver num só lugar. A rota de cron usa essa função; o lembrete
-- nunca sai sem vínculo.
-- ---------------------------------------------------------------------------

create table if not exists public.fixed_bills (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  household_id uuid not null references public.households (id) on delete cascade,
  name text not null,
  amount numeric(12, 2) not null check (amount > 0),
  due_day smallint not null check (due_day between 1 and 31),
  category text not null,
  is_active boolean not null default true,
  last_paid_month text check (last_paid_month ~ '^[0-9]{4}-[0-9]{2}$'),
  created_at timestamptz not null default now(),
  unique (household_id, name)
);

alter table public.fixed_bills enable row level security;

drop policy if exists "fixed_bills_select_household" on public.fixed_bills;
create policy "fixed_bills_select_household" on public.fixed_bills
  for select using (public.is_household_member(household_id));
drop policy if exists "fixed_bills_insert_household" on public.fixed_bills;
create policy "fixed_bills_insert_household" on public.fixed_bills
  for insert with check (
    auth.uid() = user_id
    and public.is_household_member(household_id)
    and public.can_household_write(household_id)
  );
drop policy if exists "fixed_bills_update_household" on public.fixed_bills;
create policy "fixed_bills_update_household" on public.fixed_bills
  for update using (
    public.is_household_member(household_id) and public.can_household_write(household_id)
  ) with check (
    auth.uid() = user_id
    and public.is_household_member(household_id)
    and public.can_household_write(household_id)
  );
drop policy if exists "fixed_bills_delete_household" on public.fixed_bills;
create policy "fixed_bills_delete_household" on public.fixed_bills
  for delete using (
    public.is_household_member(household_id) and public.can_household_write(household_id)
  );

-- Contas ativas não pagas no mês + chat vinculado (para o lembrete).
create or replace function public.get_due_fixed_bills(p_month text)
returns table (
  household_id uuid,
  chat_id bigint,
  bill_id uuid,
  name text,
  amount numeric,
  due_day smallint,
  category text,
  last_paid_month text
)
language sql stable security definer
set search_path = public
as $$
  select fb.household_id, tl.chat_id, fb.id, fb.name, fb.amount,
    fb.due_day, fb.category, fb.last_paid_month
  from public.fixed_bills fb
  join public.household_members hm on hm.household_id = fb.household_id
  join public.telegram_links tl on tl.user_id = hm.user_id
  where fb.is_active
    and fb.last_paid_month is distinct from p_month;
$$;
