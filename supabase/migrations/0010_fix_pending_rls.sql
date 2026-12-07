-- Gerenciamento Financeiro — migração 0010: política de update em telegram_pending.
-- v1.8.1: o estado do gasto salvo (corrigir/desfazer) é reescrito na
-- mesma linha a cada gasto e a cada correção. Sem política de update, o
-- upsert falha com "new row violates row-level security policy" na 2ª
-- escrita da linha — foi o que quebrou o botão [Valor] e o salvar do
-- gasto seguinte no bot em 07/12/2026. O código da v1.8.1 passou a
-- gravar por delete+insert (não depende desta migração), mas a política
-- deixa a tabela consistente com telegram_onboarding (0007), que já tem
-- update, e protege qualquer escrita futura por upsert.
-- EXECUTAR no SQL Editor do Supabase (projeto financas), DEPOIS do
-- deploy da v1.8.1 (a ordem não importa — o código não depende dela).
-- NÃO colar nenhuma chave real neste arquivo.

drop policy if exists "telegram_pending_update_own" on public.telegram_pending;
create policy "telegram_pending_update_own" on public.telegram_pending
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
