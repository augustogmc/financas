-- ---------------------------------------------------------------------------
-- 0012_installments.sql — Parcelas manuais com plano de parcelamento
-- (v1.13.0, item 3 do Kanban Visor/Pierre).
--
-- installment_plans: plano de parcelamento da casa (descrição, categoria
-- de despesa, valor total, nº de parcelas, valor da parcela, data da 1ª
-- parcela). Ao criar o plano, o backend materializa as N transações
-- (uma por mês, descrição "X (i/N)", data no mês correspondente) — assim
-- Resumo, orçamentos e consultas do mês já enxergam as parcelas futuras
-- sem cron. As transações carregam installment_plan_id + installment_number
-- para agrupar e excluir o plano.
--
-- RLS: igual a budgets/goals/fixed_bills (migração 0005): leitura para
-- qualquer membro da casa; escrita só para membro com can_add (ou owner).
-- ---------------------------------------------------------------------------

create table if not exists public.installment_plans (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  household_id uuid not null references public.households (id) on delete cascade,
  description text not null,
  category text not null,
  total_amount numeric(12, 2) not null check (total_amount > 0),
  installments_total smallint not null check (installments_total between 2 and 48),
  installment_amount numeric(12, 2) not null check (installment_amount > 0),
  start_date date not null,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (household_id, description, start_date)
);

alter table public.installment_plans enable row level security;

drop policy if exists "installment_plans_select_household" on public.installment_plans;
create policy "installment_plans_select_household" on public.installment_plans
  for select using (public.is_household_member(household_id));
drop policy if exists "installment_plans_insert_household" on public.installment_plans;
create policy "installment_plans_insert_household" on public.installment_plans
  for insert with check (
    auth.uid() = user_id
    and public.is_household_member(household_id)
    and public.can_household_write(household_id)
  );
drop policy if exists "installment_plans_update_household" on public.installment_plans;
create policy "installment_plans_update_household" on public.installment_plans
  for update using (
    public.is_household_member(household_id) and public.can_household_write(household_id)
  ) with check (
    auth.uid() = user_id
    and public.is_household_member(household_id)
    and public.can_household_write(household_id)
  );
drop policy if exists "installment_plans_delete_household" on public.installment_plans;
create policy "installment_plans_delete_household" on public.installment_plans
  for delete using (
    public.is_household_member(household_id) and public.can_household_write(household_id)
  );

-- Colunas de vínculo nas transações (para agrupar e excluir o plano).
alter table public.transactions
  add column if not exists installment_plan_id uuid references public.installment_plans (id) on delete set null;
alter table public.transactions
  add column if not exists installment_number smallint check (installment_number is null or installment_number between 1 and 48);
