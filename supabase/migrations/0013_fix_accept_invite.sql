-- 0013_fix_accept_invite.sql — v1.16.0
--
-- Corrige o erro "column reference "household_id" is ambiguous" (Postgres
-- 42702) ao clicar em "Aceitar convite" na página /convite/[token].
--
-- Causa: accept_invite tem RETURNS TABLE (household_id uuid, can_add
-- boolean), e a subquery EXISTS usava `household_id` e `user_id` sem
-- qualificar — o PL/pgSQL não sabe se é a coluna de saída ou a coluna de
-- household_members. Mesma classe de bug do consume_link_code corrigido
-- na 0006 (cujo cabeçalho afirmava, errado, que accept_invite já usava
-- referências qualificadas).
--
-- Correção: alias hm e referências qualificadas. Assinatura idêntica,
-- sem mudança de dados, rotas ou página. get_invite_info já estava
-- qualificada e não muda.

create or replace function public.accept_invite(p_token_hash text)
returns table (household_id uuid, can_add boolean)
language plpgsql security definer
set search_path = public
as $$
declare
  v_invite public.household_invites%rowtype;
begin
  select * into v_invite
  from public.household_invites
  where token_hash = p_token_hash;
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
    select 1 from public.household_members hm
    where hm.household_id = v_invite.household_id and hm.user_id = auth.uid()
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
