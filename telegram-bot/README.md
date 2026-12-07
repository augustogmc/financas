# Bot do Telegram — Gerenciamento Financeiro

Entende gastos por **texto, foto ou voz** com o Gemini, salva na hora
e permite corrigir ou desfazer (v1.8.0), pelo back-end (JWT do usuário,
RLS). O MCP **não** está no caminho: o bot chama `POST /api/transactions`
no back-end direto.

## Dois modos — mesmo fluxo

| Modo | Onde | Como recebe | Gasto salvo (corrigir/desfazer, 30 min) | Freio diário | Vínculo |
| --- | --- | --- | --- | --- | --- |
| **Webhook (padrão, v1.3)** | Vercel Functions (`src/app/api/telegram/webhook`) | `POST /api/telegram/webhook` do Telegram | Tabela `telegram_pending` (migração 0004), expira em 30 min | Linhas de `ai_usage` criadas hoje | Por chat, no banco (`telegram_links`, via `/vincular`, v1.4) |
| **Polling (local)** | `telegram-bot/` na sua máquina | Polling na Bot API | Memória (Map) | Arquivo `data/daily-usage.json` | Por env, um usuário só (`TELEGRAM_LINKED_REFRESH_TOKEN_ENC`, legado) |

> Desde a v1.4, o modo polling é **single-user legado**: serve para validar
> local com uma conta só. O modo webhook é multiusuário — cada chat vincula
> a própria conta pelo app (Conta > Vincular Telegram, depois `/vincular
> CÓDIGO` no bot). Não use o polling para atender mais de uma pessoa.

A lógica é a mesma nos dois modos (mesmo prompt do Gemini, mesmas
categorias, mesmo salvar na hora com corrigir/desfazer, mesmo registro
de uso). Só muda o transporte e onde o estado do gasto salvo e o
contador vivem — porque função serverless não tem memória nem disco
persistente entre chamadas.

## Como funciona (v1.6: anonimizado)

```
Você no Telegram (texto / foto da nota / voz / extrato)
  -> Texto: mascarado (CPF, conta, e-mail etc.) antes da IA
  -> Foto: OCR LOCAL (tesseract.js) — a imagem nunca vai para a IA;
     só o texto lido, mascarado, segue
  -> Voz: vai ao Gemini SÓ para transcrever; o texto transcrito é
     mascarado antes de qualquer outro uso da IA; o áudio é descartado
  -> Extrato (PDF/CSV/OFX/TXT): texto extraído 100% localmente,
     mascarado, e só o texto mascarado vai ao Gemini
  -> Gemini devolve JSON: {type, description, amount, category, date}
     (ou a lista, no caso do extrato)
  -> Gasto único: salva NA HORA (POST /api/transactions no back-end
     com o JWT do usuário) e mostra [Corrigir] [Desfazer] por 30 min
  -> Extrato: mostra o resumo e só importa após [Importar tudo ✅]
  -> Supabase com RLS + linha em audit_logs (gravada pelo back-end)
```

Nenhum byte de imagem, áudio ou documento é persistido: nada em
Storage, nenhuma coluna com bytes, nenhum arquivo em disco, nada em
logs — só em memória, descartado em seguida. Detalhes e limites (ex.:
nomes em texto livre não são mascaráveis) no `README.md` principal,
seção "Privacidade e anonimização (v1.6)".

- **Categorias:** exatamente as do app (`src/lib/categories.ts`,
  copiadas em `src/categories.ts`). Categoria fora da lista vira `Outros`.
- **Data:** se o Gemini não informar, usa hoje (America/Sao_Paulo).
- **Sem valor:** o bot responde pedindo para reenviar com o valor —
  nunca salva um lançamento sem valor.
- **Comandos:** `/start`, `/ajuda`, `/uso` (uso de IA no mês) e
  `/vincular CÓDIGO` (só no webhook: vincula o chat à conta do app).

## Custo de IA por usuário

Cada chamada ao Gemini é registrada em `POST /api/ai-usage` (tabela
`ai_usage`, migração `0003_ai_usage.sql`): modelo, tokens de entrada e
saída e custo **estimado** em USD (preços de referência em
`src/pricing.ts` — confira no Google AI Studio, preço e modelo mudam).

Freios, nesta ordem:
1. **Limite diário** (`AI_DAILY_LIMIT`, padrão 20/dia por usuário):
   no webhook, conta as linhas de `ai_usage` criadas hoje; no polling
   local, é contado pelo bot em `data/daily-usage.json` (fora do git).
2. **Teto mensal** (`AI_MONTHLY_CAP_USD`, padrão US$ 1,00): antes de
   chamar o Gemini, o bot consulta `GET /api/ai-usage` do mês e recusa
   educadamente se o teto foi atingido. O back-end impõe o mesmo teto
   em `POST /api/ai-usage` (429) — é o teto que vale de verdade.
3. A cota gratuita do Gemini é **por projeto**, compartilhada por todos
   os usuários — sem teto por usuário, um usuário pesado esgota a cota
   de todo mundo.

Consulte o uso a qualquer momento: `/uso` no bot, ou
`GET /api/ai-usage?month=YYYY-MM` no back-end com o JWT.

## Setup (validação local)

```bash
cd telegram-bot
npm install
cp .env.example .env   # preencha: token do bot, chave do Gemini, etc.
```

Pré-requisitos:
- **Bot no Telegram:** crie no `@BotFather` e copie o token para
  `TELEGRAM_BOT_TOKEN`. Descubra seu chat id com `@userinfobot` e
  coloque em `TELEGRAM_CHAT_ID` — só esse chat é atendido.
- **Gemini:** chave em [Google AI Studio](https://aistudio.google.com)
  (plano gratuito, sem cartão), em `GEMINI_API_KEY`.
- **Back-end rodando:** `cd ../backend && npm run dev` (porta 3002),
  com as migrações `0003_ai_usage.sql` e `0004_telegram_pending.sql` já
  aplicadas no Supabase. (No modo webhook, o back-end é o serverless da
  Vercel — este passo só vale para validar local.)
- **Vínculo com o usuário do app** (abaixo).

### Vínculo (uma vez, só para o polling local)

> No webhook (padrão), NÃO use este vínculo: cada pessoa vincula pelo
> app (Conta > Vincular Telegram) e manda `/vincular CÓDIGO` no bot.
> O `npm run link` abaixo só vale para o bot de polling local, que é
> single-user.

```bash
npm run link
```

O script pede o e-mail e a senha do app (Supabase Auth) no terminal,
faz login e grava o refresh token **cifrado** (AES-256-GCM, chave
`BOT_LINK_SECRET`) em `.env.link`. O token nunca é impresso e nunca
vai para o git. Copie a linha gerada para o `.env` do bot:

```
TELEGRAM_LINKED_REFRESH_TOKEN_ENC=<valor cifrado>
```

O bot decifra em memória e renova o JWT com `refreshSession` a cada
operação. O JWT nunca é guardado em disco. Se trocar
`BOT_LINK_SECRET`, refaça o vínculo.

### Rodar

```bash
npm run dev    # polling (padrão) — ideal para validar local
npm run build && npm start
```

Com `TELEGRAM_WEBHOOK_URL` definida, o bot usa webhook (precisa de
URL pública HTTPS); sem ela, usa polling.

### Validar local (sem gastar cota à toa)

1. `npm test` — parse/confirmação com casos fixos, sem Gemini.
2. Suba o back-end (`../backend`, `npm run dev`) e o bot (`npm run dev`).
3. No Telegram, envie `gastei 45 no mercado` — o bot deve mostrar o
   gasto e os botões Confirmar/Cancelar.
4. Toque em Confirmar e confira o lançamento no app
   (https://financas-xi-beryl.vercel.app) e a linha em `audit_logs`.
5. Envie `/uso` — deve mostrar 1 leitura e o custo estimado do mês.
6. Envie uma foto de nota e um áudio com um gasto e repita 3–5.

## Hospedagem (v1.3: Vercel, plano Hobby gratuito)

O padrão é o webhook serverless na Vercel — sem serviço dedicado e sem
dormir. Passos (detalhes no `README.md` principal, seção 3):
1. Configure as envs do bot na Vercel (Production), incluindo
   `TELEGRAM_WEBHOOK_SECRET` (segredo longo, inventado por você) e
   `BOT_LINK_SECRET` (cifra dos vínculos). As envs legadas
   `TELEGRAM_CHAT_ID` e `TELEGRAM_LINKED_REFRESH_TOKEN_ENC` não são
   mais usadas desde a v1.4.
2. Faça o deploy (push para o `main` redeploya sozinho).
3. Registre o webhook com `setWebhook` para
   `https://financas-xi-beryl.vercel.app/api/telegram/webhook`, com o
   mesmo `secret_token`. Sem o segredo certo, o webhook recusa tudo
   com 401 — é a proteção contra gasto falso se passando pelo Telegram.
4. Cada pessoa vincula o próprio Telegram pelo app (Conta > Vincular
   Telegram) e manda `/vincular CÓDIGO` no bot.

O modo polling local continua existindo para validar sem deploy.
O `render.yaml` ficou como alternativa legada (o Render exige cartão
mesmo no plano free; o Augusto não quis cadastrar).

## Segurança

- No webhook, só chats com vínculo em `telegram_links` são atendidos
  (cada pessoa vincula a própria conta com `/vincular`). No polling
  local, só o chat `TELEGRAM_CHAT_ID` é atendido.
- Nunca `service_role`, nunca senha do Postgres, nunca acesso direto ao
  Supabase pelo bot — só o back-end, com o JWT do usuário.
- Segredos só em variáveis de ambiente (`.env`, `.env.link`), nunca no
  código e nunca no git (ver `.gitignore`).
