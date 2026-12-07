-- Gerenciamento Financeiro — migração 0006: corrige as funções de vínculo do bot.
-- Projeto: financas-vercel-supabase-mcp
-- Executar no SQL Editor do Supabase DEPOIS da 0005_households.sql.
-- NÃO colar nenhuma chave real neste arquivo.
--
-- POR QUE: a 0005 criou consume_link_code e get_telegram_link_by_chat com
-- referências de coluna NÃO qualificadas (ex.: "returning user_id,
-- refresh_token_enc") que têm o MESMO NOME dos parâmetros de saída da
-- função (returns table (user_id, refresh_token_enc)). No PL/pgSQL e no
-- SQL do Postgres, esse conflito de nomes faz a função falhar para
-- QUALQUER código — por isso o bot respondia "Código inválido ou
-- expirado" mesmo com o código certo, gerado há menos de 1 minuto.
-- A correção qualifica todas as colunas com o nome/alias da tabela, o
-- que elimina a ambiguidade sem mudar a assinatura nem o comportamento.
-- As outras funções da 0005 (accept_invite, get_invite_info,
-- is_household_member, can_household_write) já usam referências
-- qualificadas e não precisam de correção.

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
  where telegram_link_codes.code = p_code
    and telegram_link_codes.expires_at > now()
  returning telegram_link_codes.user_id, telegram_link_codes.refresh_token_enc
    into v_user_id, v_enc;
  if v_user_id is null then
    raise exception 'Código inválido ou expirado.';
  end if;
  return query select v_user_id, v_enc;
end;
$$;

-- Vínculo do chat no webhook: devolve o refresh token CIFRADO do chat.
-- O cifrado sem BOT_LINK_SECRET (só no servidor) não serve para nada.
create or replace function public.get_telegram_link_by_chat(p_chat_id bigint)
returns table (user_id uuid, refresh_token_enc text)
language sql stable security definer
set search_path = public
as $$
  select l.user_id, l.refresh_token_enc
  from public.telegram_links l
  where l.chat_id = p_chat_id;
$$;
