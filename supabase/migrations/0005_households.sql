-- Gerenciamento Financeiro — migração 0005: casas compartilhadas (v1.4).
-- Projeto: financas-vercel-supabase-mcp
-- Executar no SQL Editor do Supabase DEPOIS da 0004_telegram_pending.sql
-- (ou via Supabase CLI: supabase db push).
-- NÃO colar nenhuma chave real neste arquivo.
--
-- O QUE MUDA: o modelo deixa de ser "um usuário = seus dados" e passa a
-- ser "uma casa = dados compartilhados; cada usuário é membro de uma
-- casa". O dono convida pessoas por um link gerado no app; cada membro
-- tem permissão própria (can_add = pode adicionar, ou só consultar).
-- O vínculo do bot e a lista de autorizados saem das envs da Vercel e
-- passam a viver no banco (telegram_links / telegram_link_codes), então
-- convidar não exige mais variável nova nem redeploy.
--
-- ORDEM DE DEPLOY: aplique esta migração ANTES de subir o código v1.4.
-- O back-end v1.4 exige household_id em transactions/budgets/goals/
-- audit_logs e as tabelas novas; sem ela, as rotas falham.
--
-- Compatibilidade com dados existentes: cada usuário que já existe ganha
-- uma casa ("Casa de <e-mail>") com ele como owner, e as linhas dele em
-- transactions/budgets/goals/audit_logs passam a pertencer a essa casa.
-- Usuários sem nenhuma linha também ganham casa (backfill por auth.users).
-- Novos cadastros ganham casa pela trigger handle_new_user atualizada.
--
-- SEGURANÇA:
-- - Nada aqui usa service_role. As funções SECURITY DEFINER abaixo só
--   devolvem o mínimo necessário e têm search_path fixo.
-- - telegram_link_codes NUNCA pode ser lido via API direta: RLS ativado
--   e só política de INSERT próprio (o front grava o código; só a função
--   consume_link_code lê/apaga). O valor cifrado sem BOT_LINK_SECRET
--   (segredo só no servidor) não serve para nada.
-- - get_telegram_link_by_chat devolve o refresh token CIFRADO de um chat
--   a quem chamar a função com a anon key — o cifrado só é útil com
--   BOT_LINK_SECRET, que nunca sai do servidor. O chat_id não é segredo:
--   qualquer pessoa pode mandar /start no bot e descobrir o próprio.

create extension if not exists "pgcrypto";

-- ---------------------------------------------------------------------------
-- households: uma casa = uma conta financeira compartilhada.
-- owner_id é o dono (quem convida e define permissões).
-- ---------------------------------------------------------------------------
create table if not exists public.households (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users (id) on delete cascade,
  name text not null default 'Minha casa',
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- household_members: quem faz parte da casa e o que pode fazer.
-- role 'owner' sempre pode tudo; 'member' com can_add=false só consulta.
-- ---------------------------------------------------------------------------
create table if not exists public.household_members (
  household_id uuid not null references public.households (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  role text not null default 'member' check (role in ('owner', 'member')),
  can_add boolean not null default true,
  created_at timestamptz not null default now(),
  primary key (household_id, user_id)
);

-- ---------------------------------------------------------------------------
-- household_invites: convites por link. O token em claro NUNCA é gravado:
-- só o hash SHA-256 (token_hash). Quem tem o link tem o token; sem ele,
-- o hash não revela nada. Uso único, expira em 7 dias.
-- ---------------------------------------------------------------------------
create table if not exists public.household_invites (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households (id) on delete cascade,
  token_hash text not null unique,
  can_add boolean not null default true,
  expires_at timestamptz not null,
  used_by uuid references auth.users (id) on delete set null,
  used_at timestamptz,
  created_by uuid not null references auth.users (id) on delete cascade,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- telegram_links: vínculo bot <-> usuário, um por chat. O refresh token
-- fica CIFRADO (AES-256-GCM com BOT_LINK_SECRET); o bot decifra em
-- memória e renova o JWT a cada operação. Sem vínculo, o webhook não
-- atende o chat (só explica como vincular).
-- ---------------------------------------------------------------------------
create table if not exists public.telegram_links (
  chat_id bigint primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  refresh_token_enc text not null,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- telegram_link_codes: códigos de vínculo gerados no app (Conta >
-- Vincular Telegram). O usuário manda /vincular CÓDIGO no bot; o
-- webhook consome o código (apaga) e grava o vínculo em telegram_links.
-- Expira em 10 minutos. RLS: só INSERT próprio — ninguém lê via API.
-- ---------------------------------------------------------------------------
create table if not exists public.telegram_link_codes (
  code text primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  refresh_token_enc text not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Backfill: uma casa por usuário existente (auth.users), com ele como owner.
-- ---------------------------------------------------------------------------
insert into public.households (owner_id, name)
select u.id, 'Casa de ' || coalesce(nullif(u.email, ''), 'minha conta')
from auth.users u
where not exists (select 1 from public.households h where h.owner_id = u.id);

insert into public.household_members (household_id, user_id, role, can_add)
select h.id, h.owner_id, 'owner', true
from public.households h
on conflict (household_id, user_id) do nothing;

-- ---------------------------------------------------------------------------
-- household_id nas tabelas de dados + audit_logs (backfill pela casa do
-- usuário) e troca da unique de budgets para a casa.
-- ---------------------------------------------------------------------------
alter table public.transactions add column if not exists household_id uuid;
alter table public.budgets add column if not exists household_id uuid;
alter table public.goals add column if not exists household_id uuid;
alter table public.audit_logs add column if not exists household_id uuid;

update public.transactions t
set household_id = (
  select hm.household_id from public.household_members hm
  where hm.user_id = t.user_id order by hm.created_at limit 1
)
where t.household_id is null;

update public.budgets b
set household_id = (
  select hm.household_id from public.household_members hm
  where hm.user_id = b.user_id order by hm.created_at limit 1
)
where b.household_id is null;

update public.goals g
set household_id = (
  select hm.household_id from public.household_members hm
  where hm.user_id = g.user_id order by hm.created_at limit 1
)
where g.household_id is null;

update public.audit_logs a
set household_id = (
  select hm.household_id from public.household_members hm
  where hm.user_id = a.user_id order by hm.created_at limit 1
)
where a.household_id is null;

alter table public.transactions alter column household_id set not null;
alter table public.budgets alter column household_id set not null;
alter table public.goals alter column household_id set not null;
alter table public.audit_logs alter column household_id set not null;

alter table public.transactions
  add constraint fk_transactions_household
  foreign key (household_id) references public.households (id) on delete cascade;
alter table public.budgets
  add constraint fk_budgets_household
  foreign key (household_id) references public.households (id) on delete cascade;
alter table public.goals
  add constraint fk_goals_household
  foreign key (household_id) references public.households (id) on delete cascade;
alter table public.audit_logs
  add constraint fk_audit_logs_household
  foreign key (household_id) references public.households (id) on delete cascade;

-- budgets: o limite passa a ser único por CASA, categoria e mês.
-- Remove qualquer unique antiga (qualquer que seja o nome) e cria a nova.
do $$
declare c record;
begin
  for c in
    select conname from pg_constraint
    where conrelid = 'public.budgets'::regclass and contype = 'u'
  loop
    execute 'alter table public.budgets drop constraint ' || quote_ident(c.conname);
  end loop;
end $$;
alter table public.budgets
  add constraint budgets_household_category_month_key unique (household_id, category, month);

create index if not exists idx_transactions_household_date
  on public.transactions (household_id, date desc);
create index if not exists idx_budgets_household_month
  on public.budgets (household_id, month);
create index if not exists idx_goals_household
  on public.goals (household_id);
create index if not exists idx_audit_logs_household_created
  on public.audit_logs (household_id, created_at desc);
create index if not exists idx_household_members_user
  on public.household_members (user_id);
create index if not exists idx_household_invites_household
  on public.household_invites (household_id);
create index if not exists idx_telegram_links_user
  on public.telegram_links (user_id);

-- ---------------------------------------------------------------------------
-- Helpers de RLS (SECURITY DEFINER com search_path fixo, para ler
-- household_members sem recursão nas políticas).
-- ---------------------------------------------------------------------------
create or replace function public.is_household_member(h uuid)
returns boolean
language sql stable security definer
set search_path = public
as $$
  select exists (
    select 1 from public.household_members
    where household_id = h and user_id = auth.uid()
  );
$$;

create or replace function public.can_household_write(h uuid)
returns boolean
language sql stable security definer
set search_path = public
as $$
  select exists (
    select 1 from public.household_members
    where household_id = h and user_id = auth.uid()
      and (role = 'owner' or can_add = true)
  );
$$;

-- ---------------------------------------------------------------------------
-- RLS das tabelas novas.
-- ---------------------------------------------------------------------------
alter table public.households enable row level security;
alter table public.household_members enable row level security;
alter table public.household_invites enable row level security;
alter table public.telegram_links enable row level security;
alter table public.telegram_link_codes enable row level security;

-- households: membros veem; só o dono cria/altera; ninguém apaga via API.
drop policy if exists "households_select_member" on public.households;
create policy "households_select_member" on public.households
  for select using (public.is_household_member(id));
drop policy if exists "households_insert_owner" on public.households;
create policy "households_insert_owner" on public.households
  for insert with check (auth.uid() = owner_id);
drop policy if exists "households_update_owner" on public.households;
create policy "households_update_owner" on public.households
  for update using (auth.uid() = owner_id) with check (auth.uid() = owner_id);

-- household_members: membros veem a lista; só o dono adiciona/altera/remove.
drop policy if exists "household_members_select_member" on public.household_members;
create policy "household_members_select_member" on public.household_members
  for select using (public.is_household_member(household_id));
drop policy if exists "household_members_insert_owner" on public.household_members;
create policy "household_members_insert_owner" on public.household_members
  for insert with check (
    exists (select 1 from public.households h where h.id = household_id and h.owner_id = auth.uid())
  );
drop policy if exists "household_members_update_owner" on public.household_members;
create policy "household_members_update_owner" on public.household_members
  for update using (
    exists (select 1 from public.households h where h.id = household_id and h.owner_id = auth.uid())
  ) with check (
    exists (select 1 from public.households h where h.id = household_id and h.owner_id = auth.uid())
  );
drop policy if exists "household_members_delete_owner" on public.household_members;
create policy "household_members_delete_owner" on public.household_members
  for delete using (
    exists (select 1 from public.households h where h.id = household_id and h.owner_id = auth.uid())
  );

-- household_invites: só o dono gerencia os convites da casa dele.
drop policy if exists "household_invites_owner_all" on public.household_invites;
create policy "household_invites_owner_all" on public.household_invites
  for all using (
    exists (select 1 from public.households h where h.id = household_id and h.owner_id = auth.uid())
  ) with check (
    exists (select 1 from public.households h where h.id = household_id and h.owner_id = auth.uid())
  );

-- telegram_links: cada usuário só gerencia o próprio vínculo.
drop policy if exists "telegram_links_select_own" on public.telegram_links;
create policy "telegram_links_select_own" on public.telegram_links
  for select using (auth.uid() = user_id);
drop policy if exists "telegram_links_insert_own" on public.telegram_links;
create policy "telegram_links_insert_own" on public.telegram_links
  for insert with check (auth.uid() = user_id);
drop policy if exists "telegram_links_update_own" on public.telegram_links;
create policy "telegram_links_update_own" on public.telegram_links
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
drop policy if exists "telegram_links_delete_own" on public.telegram_links;
create policy "telegram_links_delete_own" on public.telegram_links
  for delete using (auth.uid() = user_id);

-- telegram_link_codes: SÓ insert próprio. Sem select/update/delete:
-- ninguém lê códigos via API — só a função consume_link_code.
drop policy if exists "telegram_link_codes_insert_own" on public.telegram_link_codes;
create policy "telegram_link_codes_insert_own" on public.telegram_link_codes
  for insert with check (auth.uid() = user_id);

-- ---------------------------------------------------------------------------
-- RLS das tabelas de dados: de "só o dono da linha" para "membros da casa".
-- Leitura: qualquer membro. Escrita: só membro com can_add (ou owner).
-- profiles: membros da mesma casa veem o e-mail uns dos outros (para a
-- lista de membros mostrar quem é quem); o resto não muda.
-- ---------------------------------------------------------------------------
drop policy if exists "profiles_select_household" on public.profiles;
create policy "profiles_select_household" on public.profiles
  for select using (
    auth.uid() = id
    or exists (
      select 1 from public.household_members hm1
      join public.household_members hm2 on hm1.household_id = hm2.household_id
      where hm1.user_id = auth.uid() and hm2.user_id = profiles.id
    )
  );

-- transactions
drop policy if exists "transactions_select_own" on public.transactions;
drop policy if exists "transactions_insert_own" on public.transactions;
drop policy if exists "transactions_update_own" on public.transactions;
drop policy if exists "transactions_delete_own" on public.transactions;
create policy "transactions_select_household" on public.transactions
  for select using (public.is_household_member(household_id));
create policy "transactions_insert_household" on public.transactions
  for insert with check (
    auth.uid() = user_id
    and public.is_household_member(household_id)
    and public.can_household_write(household_id)
  );
create policy "transactions_update_household" on public.transactions
  for update using (
    public.is_household_member(household_id) and public.can_household_write(household_id)
  ) with check (
    auth.uid() = user_id
    and public.is_household_member(household_id)
    and public.can_household_write(household_id)
  );
create policy "transactions_delete_household" on public.transactions
  for delete using (
    public.is_household_member(household_id) and public.can_household_write(household_id)
  );

-- budgets
drop policy if exists "budgets_select_own" on public.budgets;
drop policy if exists "budgets_insert_own" on public.budgets;
drop policy if exists "budgets_update_own" on public.budgets;
drop policy if exists "budgets_delete_own" on public.budgets;
create policy "budgets_select_household" on public.budgets
  for select using (public.is_household_member(household_id));
create policy "budgets_insert_household" on public.budgets
  for insert with check (
    auth.uid() = user_id
    and public.is_household_member(household_id)
    and public.can_household_write(household_id)
  );
create policy "budgets_update_household" on public.budgets
  for update using (
    public.is_household_member(household_id) and public.can_household_write(household_id)
  ) with check (
    auth.uid() = user_id
    and public.is_household_member(household_id)
    and public.can_household_write(household_id)
  );
create policy "budgets_delete_household" on public.budgets
  for delete using (
    public.is_household_member(household_id) and public.can_household_write(household_id)
  );

-- goals
drop policy if exists "goals_select_own" on public.goals;
drop policy if exists "goals_insert_own" on public.goals;
drop policy if exists "goals_update_own" on public.goals;
drop policy if exists "goals_delete_own" on public.goals;
create policy "goals_select_household" on public.goals
  for select using (public.is_household_member(household_id));
create policy "goals_insert_household" on public.goals
  for insert with check (
    auth.uid() = user_id
    and public.is_household_member(household_id)
    and public.can_household_write(household_id)
  );
create policy "goals_update_household" on public.goals
  for update using (
    public.is_household_member(household_id) and public.can_household_write(household_id)
  ) with check (
    auth.uid() = user_id
    and public.is_household_member(household_id)
    and public.can_household_write(household_id)
  );
create policy "goals_delete_household" on public.goals
  for delete using (
    public.is_household_member(household_id) and public.can_household_write(household_id)
  );

-- audit_logs: membros da casa veem o log da casa (inclusive ações dos
-- outros membros — a auditoria mostra QUEM fez cada ação). Insert só
-- pelo back-end, com o JWT do ator, na casa dele. Sem update/delete.
drop policy if exists "audit_logs_select_own" on public.audit_logs;
drop policy if exists "audit_logs_insert_own" on public.audit_logs;
create policy "audit_logs_select_household" on public.audit_logs
  for select using (public.is_household_member(household_id));
create policy "audit_logs_insert_household" on public.audit_logs
  for insert with check (
    auth.uid() = user_id and public.is_household_member(household_id)
  );

-- ---------------------------------------------------------------------------
-- Novos cadastros ganham casa automaticamente (trigger atualizada).
-- ---------------------------------------------------------------------------
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_household_id uuid;
begin
  insert into public.profiles (id, email)
  values (new.id, new.email)
  on conflict (id) do nothing;
  if not exists (select 1 from public.households where owner_id = new.id) then
    insert into public.households (owner_id, name)
    values (new.id, 'Casa de ' || coalesce(nullif(new.email, ''), 'minha conta'))
    returning id into v_household_id;
    insert into public.household_members (household_id, user_id, role, can_add)
    values (v_household_id, new.id, 'owner', true)
    on conflict (household_id, user_id) do nothing;
  end if;
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- Funções SECURITY DEFINER (search_path fixo). Só devolvem o mínimo.
-- ---------------------------------------------------------------------------

-- Vínculo do chat no webhook: devolve o refresh token CIFRADO do chat.
-- O cifrado sem BOT_LINK_SECRET (só no servidor) não serve para nada.
create or replace function public.get_telegram_link_by_chat(p_chat_id bigint)
returns table (user_id uuid, refresh_token_enc text)
language sql stable security definer
set search_path = public
as $$
  select user_id, refresh_token_enc
  from public.telegram_links
  where chat_id = p_chat_id;
$$;

-- Consome um código de vínculo (uso único): valida, apaga e devolve o
-- vínculo cifrado. Código inválido ou expirado -> erro.
create or replace function public.consume_link_code(p_code text)
returns table (user_id uuid, refresh_token_enc text)
language plpgsql security definer
set search_path = public
as $$
declare
  v_user_id uuid;
  v_enc text;
begin
  delete from public.telegram_link_codes
  where code = p_code and expires_at > now()
  returning user_id, refresh_token_enc into v_user_id, v_enc;
  if v_user_id is null then
    raise exception 'Código inválido ou expirado.';
  end if;
  return query select v_user_id, v_enc;
end;
$$;

-- Aceita um convite: valida o token (pelo hash), insere o membro e marca
-- o convite como usado. Uso único; expiração e reuso dão erro.
create or replace function public.accept_invite(p_token text)
returns table (household_id uuid, can_add boolean)
language plpgsql security definer
set search_path = public
as $$
declare
  v_invite public.household_invites%rowtype;
  v_hash text := encode(digest(convert_to(p_token, 'UTF8'), 'sha256'), 'hex');
begin
  select * into v_invite
  from public.household_invites
  where token_hash = v_hash;
  if v_invite.id is null then
    raise exception 'Convite inválido.';
  end if;
  if v_invite.expires_at <= now() then
    raise exception 'Convite expirado.';
  end if;
  if v_invite.used_by is not null then
    raise exception 'Convite já utilizado.';
  end if;
  if exists (
    select 1 from public.household_members
    where household_id = v_invite.household_id and user_id = auth.uid()
  ) then
    raise exception 'Você já faz parte desta casa.';
  end if;
  insert into public.household_members (household_id, user_id, role, can_add)
  values (v_invite.household_id, auth.uid(), 'member', v_invite.can_add);
  update public.household_invites
  set used_by = auth.uid(), used_at = now()
  where id = v_invite.id and used_by is null;
  if not found then
    raise exception 'Convite já utilizado.';
  end if;
  return query select v_invite.household_id, v_invite.can_add;
end;
$$;

-- Dados públicos do convite (para a página /convite/[token] mostrar de
-- quem é a casa antes de aceitar). O token é o segredo: sem ele, nada
-- é revelado.
create or replace function public.get_invite_info(p_token text)
returns table (
  household_id uuid,
  household_name text,
  owner_email text,
  can_add boolean,
  expires_at timestamptz,
  is_used boolean
)
language sql stable security definer
set search_path = public
as $$
  select
    h.id,
    h.name,
    p.email,
    i.can_add,
    i.expires_at,
    (i.used_by is not null)
  from public.household_invites i
  join public.households h on h.id = i.household_id
  join public.profiles p on p.id = h.owner_id
  where i.token_hash = encode(digest(convert_to(p_token, 'UTF8'), 'sha256'), 'hex');
$$;

grant execute on function public.is_household_member(uuid) to anon, authenticated;
grant execute on function public.can_household_write(uuid) to anon, authenticated;
grant execute on function public.get_telegram_link_by_chat(bigint) to anon, authenticated;
grant execute on function public.consume_link_code(text) to anon, authenticated;
grant execute on function public.accept_invite(text) to authenticated;
grant execute on function public.get_invite_info(text) to anon, authenticated;
