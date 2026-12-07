-- Gerenciamento Financeiro — migração 0009: lock distribuído de renovação do vínculo do Telegram (v1.7.1).
-- Projeto: financas-vercel-supabase-mcp
-- Executar no SQL Editor do Supabase DEPOIS da 0008_telegram_imports.sql.
-- NÃO colar nenhuma chave real neste arquivo.
--
-- POR QUE: em 2026-12-07 o vínculo do bot quebrou sozinho. O webhook é
-- serverless (várias instâncias em paralelo, cada uma com seu próprio
-- cache em memória) e o Supabase rotaciona o refresh token a cada
-- refreshSession, com detecção de reuso: se duas instâncias renovarem
-- com o MESMO token antigo ao mesmo tempo, a segunda falha e a família
-- de tokens pode ser revogada — o token armazenado em telegram_links
-- fica permanentemente inválido e TODAS as mensagens passam a falhar
-- com "Não consegui renovar o login" (13 erros seguidos em 15:16–15:21
-- de 2026-12-07, inclusive /uso e saudações, que nem usam IA).
-- O upsert do token rotacionado também era um ponto frágil: se ele
-- falhasse (RLS/rede), o banco ficava com o token antigo enquanto o
-- Supabase já tinha rotacionado — a mesma quebra, silenciosa.
--
-- COMO FUNCIONA (v1.7.1): antes de renovar, o webhook adquire um lock
-- por chat com claim ATÔMICO (um único UPDATE ... WHERE lock livre ...
-- RETURNING): só uma instância renova com o token armazenado por vez.
-- Quem ganha o lock renova, persiste o token novo cifrado e libera o
-- lock; quem perde espera ~1s, tenta de novo e relê o token já
-- rotacionado. O lock tem TTL curto (~60s) e um id aleatório (lease):
-- só quem detém o lease pode concluir/liberar, e o lock expira
-- sozinho se a instância morrer no meio da renovação. O vínculo NUNCA
-- é apagado por falha de renovação.
--
-- SEGURANÇA: as funções são SECURITY DEFINER (o lock precisa funcionar
-- ANTES de existir JWT — a renovação é o que cria o JWT) com
-- search_path fixo, como get_telegram_link_by_chat. Elas devolvem o
-- token CIFRADO (inútil sem BOT_LINK_SECRET, que nunca sai do
-- servidor) e só aceitam token novo NÃO vazio. O complete só funciona
-- com o lock_id do lease vigente, então ninguém consegue sobrescrever
-- o vínculo de outro chat fora de uma renovação que ele mesmo iniciou.
-- Nenhuma função apaga linhas de telegram_links.

alter table public.telegram_links
  add column if not exists refresh_lock_until timestamptz;
alter table public.telegram_links
  add column if not exists refresh_lock_id uuid;

-- Adquire o lock de renovação do chat (atômico) e devolve o token
-- cifrado vigente. acquired=false quando outro processo já detém o
-- lock (lock_until no futuro) ou quando não há vínculo para o chat.
create or replace function public.claim_telegram_refresh_lock(
  p_chat_id bigint,
  p_lock_seconds integer default 60
)
returns table (acquired boolean, refresh_token_enc text, lock_id uuid)
language plpgsql security definer
set search_path = public
as $$
declare
  v_secs integer := greatest(5, least(300, coalesce(p_lock_seconds, 60)));
  v_enc text;
  v_lock uuid;
begin
  update public.telegram_links l
     set refresh_lock_until = now() + make_interval(secs => v_secs),
         refresh_lock_id = gen_random_uuid()
   where l.chat_id = p_chat_id
     and (l.refresh_lock_until is null or l.refresh_lock_until < now())
  returning l.refresh_token_enc, l.refresh_lock_id
    into v_enc, v_lock;
  if v_lock is not null then
    return query select true, v_enc, v_lock;
  end if;
  return query select false, null::text, null::uuid;
end;
$$;

-- Conclui a renovação: persiste o token novo cifrado e libera o lock.
-- Só funciona com o lock_id do lease vigente e dentro do TTL. Nunca
-- aceita token vazio/nulo. Devolve false quando o lease não vale mais
-- (expirou ou é de outro processo) — nesse caso o chamador registra o
-- problema em voz alta e NÃO apaga o vínculo.
create or replace function public.complete_telegram_refresh(
  p_chat_id bigint,
  p_lock_id uuid,
  p_refresh_token_enc text
)
returns boolean
language plpgsql security definer
set search_path = public
as $$
declare
  v_updated boolean := false;
begin
  if p_refresh_token_enc is null or btrim(p_refresh_token_enc) = '' then
    raise exception 'Token vazio.';
  end if;
  update public.telegram_links
     set refresh_token_enc = p_refresh_token_enc,
         refresh_lock_until = null,
         refresh_lock_id = null
   where chat_id = p_chat_id
     and refresh_lock_id = p_lock_id
     and refresh_lock_until > now();
  v_updated := found;
  return v_updated;
end;
$$;

-- Libera o lock sem trocar o token (caminho de falha da renovação).
-- Só funciona com o lock_id do lease vigente.
create or replace function public.release_telegram_refresh_lock(
  p_chat_id bigint,
  p_lock_id uuid
)
returns boolean
language plpgsql security definer
set search_path = public
as $$
declare
  v_updated boolean := false;
begin
  update public.telegram_links
     set refresh_lock_until = null,
         refresh_lock_id = null
   where chat_id = p_chat_id
     and refresh_lock_id = p_lock_id;
  v_updated := found;
  return v_updated;
end;
$$;

grant execute on function public.claim_telegram_refresh_lock(bigint, integer) to anon, authenticated;
grant execute on function public.complete_telegram_refresh(bigint, uuid, text) to anon, authenticated;
grant execute on function public.release_telegram_refresh_lock(bigint, uuid) to anon, authenticated;
