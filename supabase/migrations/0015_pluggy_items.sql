-- ---------------------------------------------------------------------------
-- 0015_pluggy_items.sql — Conexão de banco via Pluggy (v1.32.0).
--
-- pluggy_items: os itens (conexões com instituições) que o usuário criou
-- pelo widget Pluggy Connect, um por banco conectado no Meu Pluggy.
-- O itemId é a única ponte entre o app e a Pluggy: o GET /v2/items NÃO
-- existe para contas do Meu Pluggy, então o app PRECISA persistir o
-- itemId no onSuccess do widget (rota POST /api/pluggy/items) — sem
-- isso a conexão se perde e não há como redescobri-la.
--
-- RLS: igual a telegram_links (migração 0005): cada usuário só gerencia
-- os PRÓPRIOS itens. A política de update existe porque o salvamento é
-- um upsert por (user_id, item_id) — reconectar (ou reautorizar após o
-- vencimento anual) atualiza a linha em vez de duplicar. Sem política
-- de update o upsert falharia no conflito.
--
-- Somente leitura: nada aqui inicia pagamento nem Pix. A revogação da
-- autorização é no Meu Pluggy / app do banco — remover a linha daqui só
-- desliga a nossa ponta (o botão [Desconectar] avisa isso no app).
-- ---------------------------------------------------------------------------

create table if not exists public.pluggy_items (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  household_id uuid not null references public.households (id) on delete cascade,
  item_id text not null,
  institution_name text,
  status text not null default 'active' check (status in ('active', 'error', 'revoked')),
  consent_expires_at timestamptz,
  created_at timestamptz not null default now(),
  unique (user_id, item_id)
);

alter table public.pluggy_items enable row level security;

drop policy if exists "pluggy_items_select_own" on public.pluggy_items;
create policy "pluggy_items_select_own" on public.pluggy_items
  for select using (
    auth.uid() = user_id
    and public.is_household_member(household_id)
  );
drop policy if exists "pluggy_items_insert_own" on public.pluggy_items;
create policy "pluggy_items_insert_own" on public.pluggy_items
  for insert with check (
    auth.uid() = user_id
    and public.is_household_member(household_id)
  );
drop policy if exists "pluggy_items_update_own" on public.pluggy_items;
create policy "pluggy_items_update_own" on public.pluggy_items
  for update using (auth.uid() = user_id)
  with check (auth.uid() = user_id);
drop policy if exists "pluggy_items_delete_own" on public.pluggy_items;
create policy "pluggy_items_delete_own" on public.pluggy_items
  for delete using (auth.uid() = user_id);

create index if not exists pluggy_items_user_household_created_idx
  on public.pluggy_items (user_id, household_id, created_at);
