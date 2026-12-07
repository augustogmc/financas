# Gerenciamento Financeiro — Vercel + Supabase + Bot do Telegram

Sistema pessoal de finanças em português (pt-BR) e em reais (BRL), pronto para
hospedar fora do Muse: frontend no **Vercel**, dados no **Supabase** (Postgres
com RLS), e um **bot do Telegram** que entende gastos por texto, foto ou voz
com o Gemini e salva pelo **back-end** — nunca direto no Supabase. Desde a
v1.2, **o MCP está fora do caminho crítico**: ele continua no repo como
adaptador opcional para clientes de IA compatíveis com o protocolo, e
**toda ação do bot é auditável** (tabela `audit_logs`). Desde a v1.3,
**back-end e bot rodam como funções serverless na Vercel** (plano Hobby,
gratuito): o back-end são rotas de API do Next.js e o bot é um webhook em
`/api/telegram/webhook` — sem servidor dedicado e sem dormir. Desde a
v1.4, a conta financeira é uma **casa compartilhada**: o dono convida
pessoas autorizadas por um link gerado no app, define se cada uma pode
adicionar ou só consultar, e cada pessoa vincula o próprio Telegram pelo
app — sem mexer na Vercel a cada convite.

> **Regra de segurança deste projeto:** nenhum cliente de IA recebe a chave
> `service_role`, a senha do Postgres ou acesso direto ao banco. O bot e o
> MCP chamam o back-end com o JWT do usuário logado. O backend valida o JWT
> de novo, valida os dados, consulta o Supabase **com esse mesmo JWT** (então
> o RLS isola cada casa) e grava uma linha de
> auditoria por chamada — inclusive quando a operação falha. Membros da
> mesma casa veem os mesmos dados; quem não é membro não vê nada — e quem
> só pode consultar não consegue escrever, nem pelo app, nem pelo bot, nem
> pelo MCP (o RLS e o back-end bloqueiam os dois lados).

## Arquitetura (texto) — v1.6

```
Usuário (navegador)
  └─> Frontend Next.js na Vercel
        ├─> Supabase Auth (login e-mail/senha, emite JWT)
        └─> Supabase PostgREST (chave anon + JWT do usuário)
              └─> Postgres com RLS: membros da household veem os dados
              da casa; escrita só para membros com can_add (o frontend
              NÃO passa pelo backend e NÃO gera auditoria; a auditoria
              cobre só ações via back-end)

Usuário (Telegram)
  └─> Bot do Telegram via webhook (POST /api/telegram/webhook)
        ├─> Valida X-Telegram-Bot-Api-Secret-Token (sem ele, 401)
        ├─> Resolve o vínculo do chat em telegram_links (sem vínculo,
        │   explica como vincular; /vincular CÓDIGO cria o vínculo)
        ├─> Onboarding (v1.5): após /vincular, oferece configurar a
        │   conta em 3 perguntas (renda, custos fixos, meta); estado em
        │   telegram_onboarding; só salva no resumo, com auditoria
        ├─> Anonimização (v1.6): texto mascarado antes da IA; foto por
        │   OCR local (nunca enviada); voz transcrita e descartada;
        │   extrato com extração local + texto mascarado; nenhum byte
        │   de imagem/áudio/documento é persistido
        ├─> Gemini (extrai o gasto como JSON; custo medido em ai_usage)
        ├─> Salva na hora (v1.8.0); [Corrigir] [Desfazer] por 30 min
        │   (estado em telegram_pending; sem confirmação prévia)
        └─> Back-end serverless (rotas src/app/api/*, JWT do usuário)
              │  Valida o JWT de novo, valida os dados (zod), resolve a
              │  casa e a permissão (can_add), grava UMA linha em
              │  audit_logs por chamada (sucesso ou erro)
              └─> Supabase PostgREST (chave anon + JWT do usuário)
                    └─> Postgres com RLS por household (migração 0005)

IA cliente compatível com MCP (Claude Desktop, etc.) — OPCIONAL
  └─> Servidor MCP (Streamable HTTP, POST /mcp)
        │  Header obrigatório: Authorization: Bearer <JWT do usuário>
        │  O MCP valida o JWT e repassa o MESMO JWT ao backend
        └─> Back-end (mesmos endpoints acima)

Nenhum cliente tem: service_role, senha do Postgres, URL interna do banco,
acesso ao Dashboard do Supabase, nem acesso direto às tabelas.
```

### O que cada parte faz

| Parte | Onde roda | O que faz |
| --- | --- | --- |
| Frontend (`src/`, Next.js App Router + TypeScript) | Vercel | Resumo, Lançamentos, Orçamentos, Metas, Auditoria (leitura), Casa (convites e membros) e Conta (troca de senha e vínculo do Telegram); login Supabase Auth |
| Banco (`supabase/migrations/0001_init.sql` a `0005_households.sql`) | Supabase | `profiles`, `transactions`, `budgets`, `goals`, `audit_logs`, `ai_usage`, `telegram_pending`, `households`, `household_members`, `household_invites`, `telegram_links` e `telegram_link_codes`, com RLS |
| Backend (`src/app/api/*`, núcleo em `src/lib/server/backend.ts`) | Vercel Functions | Valida JWT e dados, resolve a casa e a permissão, executa as operações no Supabase com o JWT do usuário, grava auditoria e medição de custo de IA |
| Bot do Telegram (webhook `src/app/api/telegram/webhook`, lógica em `src/lib/server/telegramBot.ts`) | Vercel Functions | Entende gastos por texto, foto ou voz (Gemini), salva na hora e permite corrigir/desfazer por 30 min, pelo backend; vínculo por chat no banco (`/vincular`) |
| Backend Express (`backend/`) — modo local | Local (`:3002`) | Mesmo núcleo do backend serverless, como servidor Express, para validação local |
| Bot polling (`telegram-bot/`) — modo local | Local | Mesmo fluxo do webhook, com polling e contador diário em arquivo, para validação local — **modo single-user legado desde a v1.4** (vínculo por env, um usuário só) |
| MCP (`mcp-server/`, TypeScript) — opcional | Não hospedado por padrão | 8 ferramentas MCP, autenticadas por JWT; só chama o backend |

### Funcionalidades (iguais às do artefato original)

- **Resumo:** saldo do mês em destaque, receitas × despesas, saldo acumulado,
  despesas por categoria e lançamentos recentes, com navegação entre meses.
- **Lançamentos:** registrar receitas e despesas com descrição, valor,
  categoria (incluindo personalizada) e data, com filtros e exclusão.
- **Orçamentos:** limite mensal por categoria de despesa, barra de progresso
  e aviso de estouro.
- **Metas de economia:** criar metas com valor alvo e prazo opcional, guardar
  ou retirar valores e acompanhar o progresso (a retirada nunca deixa o
  guardado abaixo de zero).
- **Auditoria:** aba no painel listando as ações feitas via back-end (bot
  do Telegram e, opcionalmente, MCP) — data/hora, quem, ferramenta, entidade e
  status ok/erro, do mais recente ao mais antigo.
  Todos os membros da casa veem o log da casa. O log é append-only: não
  pode ser alterado nem apagado, nem pelo dono.
- **Casa (v1.4):** aba no painel com o nome da casa, a lista de membros e a
  permissão de cada um. Só o dono gera convites (link de uso único, válido
  por 7 dias, com a permissão escolhida), muda permissões e remove membros.
  Quem só pode consultar vê tudo, mas não adiciona, edita nem exclui — nem
  no app, nem no bot.
- **Vincular Telegram (v1.4):** na aba Conta, o botão "Vincular Telegram"
  gera um código de 8 caracteres (válido por 10 minutos). No bot, a pessoa
  envia `/vincular CÓDIGO` e o chat dela fica vinculado à conta dela — sem
  mexer na Vercel.

## Estrutura do projeto

```
financas-vercel-supabase-mcp/
├── README.md
├── package.json / next.config.mjs / tsconfig.json   # frontend Next.js + funções serverless
├── .env.example                                     # placeholders (Vercel: todas as envs)
├── src/
│   ├── app/
│   │   ├── layout.tsx / globals.css / page.tsx      # home = painel (exige login)
│   │   ├── login/page.tsx                           # login / criar conta
│   │   ├── convite/[token]/page.tsx                 # aceitar convite por link (v1.4)
│   │   └── api/                                     # BACK-END SERVERLESS (v1.3, v1.4)
│   │       ├── health/route.ts                      # GET /api/health (sem auth)
│   │       ├── month-data/route.ts                  # POST /api/month-data
│   │       ├── transactions/route.ts + [id]/route.ts
│   │       ├── budgets/route.ts + [id]/route.ts
│   │       ├── goals/route.ts + [id]/route.ts
│   │       ├── ai-usage/route.ts                    # GET + POST /api/ai-usage
│   │       ├── households/me/route.ts               # GET /api/households/me (v1.4)
│   │       ├── households/invites/route.ts          # POST criar + GET info do convite (v1.4)
│   │       ├── households/accept/route.ts           # POST /api/households/accept (v1.4)
│   │       ├── households/members/route.ts          # GET/PATCH/DELETE membros (v1.4)
│   │       └── telegram/                            # webhook + link-code (v1.4)
│   │           ├── webhook/route.ts                 # POST /api/telegram/webhook
│   │           └── link-code/route.ts               # POST /api/telegram/link-code
│   ├── components/Dashboard.tsx                     # Resumo, Lançamentos, Orçamentos, Metas, Auditoria, Casa, Conta
│   └── lib/
│       ├── supabase.ts   # cliente Supabase (SÓ anon key)
│       ├── types.ts / format.ts / categories.ts
│       └── server/
│           ├── backend.ts    # NÚCLEO do back-end: JWT, RLS, auditoria, ai_usage, telegram_pending
│           └── telegramBot.ts # lógica do bot webhook: Gemini, salvar na hora + corrigir/desfazer, JWT renovado
├── supabase/
│   ├── migrations/0001_init.sql                     # tabelas + RLS + trigger de profiles
│   ├── migrations/0002_audit.sql                    # audit_logs + RLS (append-only)
│   ├── migrations/0003_ai_usage.sql                 # ai_usage + RLS (append-only)
│   ├── migrations/0004_telegram_pending.sql         # telegram_pending + RLS (estado do gasto salvo no webhook)
│   ├── migrations/0005_households.sql               # casas, convites, vínculos do bot + RLS por casa (v1.4)
│   └── seed.sql                                     # vazio, de propósito
├── backend/                                         # MODO LOCAL (Express, mesmo núcleo)
│   ├── package.json / tsconfig.json / Dockerfile / .env.example
│   └── src/index.ts                                 # adaptador fino sobre src/lib/server/backend.ts
├── telegram-bot/                                    # MODO LOCAL (polling, mesmo fluxo)
│   ├── package.json / tsconfig.json / Dockerfile / .env.example / README.md
│   ├── src/index.ts                                 # bot (polling ou webhook)
│   ├── src/link.ts                                  # vínculo: login e refresh token cifrado
│   ├── src/parse.ts / pricing.ts / linkCrypto.ts / usage.ts
│   └── tests/parse.test.ts                          # parse/confirmação sem Gemini
└── mcp-server/                                      # ADAPTADOR OPCIONAL (v1.2)
    ├── package.json / tsconfig.json / Dockerfile / .env.example / README.md
    └── src/index.ts                                 # servidor MCP Streamable HTTP (chama o backend)
```

## Auditoria — como funciona

Tabela `public.audit_logs` (migração `0002_audit.sql`):

| Coluna | Conteúdo |
| --- | --- |
| `user_id` | Quem fez a ação (`auth.uid()` do JWT) |
| `household_id` | Casa onde a ação aconteceu (v1.4) |
| `tool` | Nome da ferramenta MCP (`get_month_data`, `add_transaction`, …) |
| `entity_type` | `transaction`, `budget`, `goal` ou `month_data` |
| `entity_id` | UUID da entidade criada/apagada/alterada, quando houver |
| `arguments` | Argumentos da chamada (JSON), **sem segredos** — o backend remove campos com nome de token/senha/chave antes de gravar |
| `status` | `success` ou `error` |
| `error` | Mensagem de erro, quando `status = error` |
| `created_at` | Quando a ação aconteceu |

Regras:

- Uma linha por chamada autenticada do backend, **inclusive falhas**
  (validação, entidade de outro usuário, erro do banco).
- Chamadas sem JWT válido (401) não geram linha: não há usuário a quem
  atribuir a ação. Ficam só no log do servidor (console) do backend/MCP.
- RLS: `select` e `insert` para membros da casa (`household_id`). Não há política
  de update/delete — o log não pode ser alterado nem apagado.
- O frontend lê `audit_logs` direto do Supabase (anon + JWT) e mostra na
  aba Auditoria, com quem fez cada ação. Ações feitas no painel não entram no log.

## 1. Deploy do Supabase

1. Crie um projeto em <https://supabase.com/dashboard> (plano gratuito serve).
2. No projeto, vá em **Authentication > Providers > Email** e deixe o
   provedor de e-mail ativado. Se quiser, desative a confirmação de e-mail
   em **Authentication > Settings** para testar mais rápido — em produção,
   prefira deixá-la ativada.
3. Vá em **SQL Editor > New query**, cole o conteúdo de
   `supabase/migrations/0001_init.sql` e rode; depois cole o de
   `supabase/migrations/0002_audit.sql` e rode; depois o de
   `supabase/migrations/0003_ai_usage.sql` e rode; depois o de
   `supabase/migrations/0004_telegram_pending.sql` e rode; depois o de
   `supabase/migrations/0005_households.sql` e rode; depois o de
   `supabase/migrations/0006_fix_link_functions.sql` e rode; depois o de
   `supabase/migrations/0007_onboarding.sql` e rode. A primeira cria as tabelas
   de dados, ativa o RLS, cria as políticas `auth.uid() = user_id` e a
   trigger que cria o `profiles` de cada usuário no cadastro. A segunda
   cria `audit_logs` com RLS append-only. A terceira cria `ai_usage`
   (medição de custo de IA por usuário) com RLS append-only. A quarta
   cria `telegram_pending` (estado do gasto salvo no webhook)
   com RLS próprio. A quinta cria as casas compartilhadas (v1.4):
   `households`, `household_members`, `household_invites`, `telegram_links`
   e `telegram_link_codes`, adiciona `household_id` às tabelas de dados e
   ao `audit_logs`, reescreve o RLS por casa e cria as funções de convite
   e vínculo. **Ordem de deploy da v1.4: aplique a 0005 ANTES de subir o
   código** — o back-end v1.4 exige `household_id` e as tabelas novas.
   A sexta corrige as funções de vínculo do bot (0006). A sétima cria
   `telegram_onboarding` (estado do onboarding por chat, com RLS próprio)
   e `profiles.monthly_income` para o onboarding guiado (v1.5, abaixo).
   **Ordem de deploy da v1.5: aplique a 0007 ANTES de subir o código** —
   o webhook v1.5 lê/grava `telegram_onboarding` a cada mensagem do bot.
   A oitava cria `telegram_imports` (rascunho da importação de extrato,
   com RLS próprio) para a anonimização e o extrato (v1.6, abaixo).
   **Ordem de deploy da v1.6: aplique a 0008 ANTES de subir o código** —
   o webhook v1.6 grava o rascunho da importação a cada documento recebido.
   A nona cria as funções de lock da renovação do vínculo (claim /
   complete / release), com RLS próprio — **ordem de deploy da v1.7.1:
   aplique a 0009 ANTES de subir o código** (sem elas, o webhook cai
   no caminho legado, sem a proteção contra concorrência).
   - Alternativa com CLI: `supabase link --project-ref SEU-PROJETO` e
     `supabase db push` (os arquivos já estão em `supabase/migrations/`).
4. Copie em **Settings > API**: a **Project URL** e a **anon public key**.
   A **service_role key NÃO é usada em lugar nenhum deste projeto** — não a
   copie para o frontend, para o backend, para o MCP, nem para nenhuma IA.

## 2. Deploy do frontend na Vercel

1. Suba este diretório para um repositório Git (GitHub/GitLab/Bitbucket).
2. Na Vercel (**Add New > Project**), importe o repositório. Framework
   Preset: **Next.js**. Root Directory: a raiz deste projeto
   (se o repositório tiver mais coisas, aponte para esta pasta).
3. Em **Environment Variables** (Production), defina as variáveis da
   tabela de **Variáveis de ambiente** no fim deste README (valores de
   exemplo em `.env.example` — use os reais):
   - `NEXT_PUBLIC_SUPABASE_URL` e `NEXT_PUBLIC_SUPABASE_ANON_KEY` — frontend
   - `SUPABASE_URL` e `SUPABASE_ANON_KEY` — back-end serverless (mesmos valores)
   - `GEMINI_API_KEY`, `TELEGRAM_BOT_TOKEN`,
     `TELEGRAM_WEBHOOK_SECRET`, `BOT_LINK_SECRET` — bot webhook (segredos: marque
     como Sensitive; nunca use `NEXT_PUBLIC_` nelas)
   - `GEMINI_MODEL`, `AI_MONTHLY_CAP_USD`, `AI_DAILY_LIMIT` — opcionais
     (têm padrão: `gemini-3.5-flash-lite`, `1.00`, `20`)
   - `NEXT_PUBLIC_MCP_URL` — (opcional) a URL pública do seu MCP,
     ex.: `https://seu-mcp.exemplo.com/mcp`
   **LEGADO (v1.3, não usadas desde a v1.4):** `TELEGRAM_CHAT_ID` e
   `TELEGRAM_LINKED_REFRESH_TOKEN_ENC` podem ser removidas da Vercel depois
   que cada pessoa vincular de novo pelo app (Conta > Vincular Telegram).
   **NUNCA** defina `SUPABASE_SERVICE_ROLE_KEY`: com ela definida, o
   back-end recusa qualquer chamada (fail-closed).
4. Deploy. Depois, crie sua conta na tela de login (e uma conta por usuário
   — cada login é um perfil isolado pelo RLS).
5. Local, para testar antes: `cp .env.example .env.local`, preencha,
   `npm install`, `npm run dev` e abra <http://localhost:3000>.

> O frontend não tem backend próprio: ele fala direto com o Supabase usando
> a chave anon + o JWT do usuário. O isolamento é do RLS, não de esconder
> a chave anon (ela é pública por desenho do Supabase). Já o back-end
> serverless (`src/app/api/*`) é parte do mesmo deploy: não há outro
> serviço para subir.

## 3. Back-end e bot como funções serverless na Vercel (padrão, v1.3)

Desde a v1.3, back-end e bot rodam no mesmo projeto Vercel do frontend,
como funções serverless — sem servidor dedicado, sem dormir e sem custo
extra no plano Hobby. Limites do Hobby (plano gratuito, só uso pessoal
não comercial): 1M de invocações de função/mês, 4h de CPU ativa/mês,
360 GB-horas de memória provisionada/mês e no máximo 300s por chamada.
Cada rota define seu próprio `maxDuration` (60s nas rotas de dados,
120s no webhook) — não há `vercel.json`, o limite é por rota, como a
Vercel documenta para o App Router.

### Back-end (rotas `src/app/api/*`)

O núcleo compartilhado (`src/lib/server/backend.ts`) é o mesmo usado
pelo servidor Express local: valida o JWT com `supabase.auth.getUser`,
executa com o mesmo JWT (RLS), grava `audit_logs` por chamada
autenticada (inclusive erros) e impõe o teto de `ai_usage` (429).
Sem JWT válido, as rotas devolvem 401.

Teste de saúde (não precisa de auth):

```bash
curl https://financas-xi-beryl.vercel.app/api/health
# {"ok":true,"service":"financas-backend","version":"1.7.0","audit":"audit_logs","aiUsage":"ai_usage"}
```

### Bot do Telegram (webhook `POST /api/telegram/webhook`)

O bot NÃO usa polling na Vercel. O Telegram chama o webhook a cada
mensagem ou botão clicado. A rota valida o header
`X-Telegram-Bot-Api-Secret-Token` contra `TELEGRAM_WEBHOOK_SECRET`:
sem o segredo (ou divergente), recusa tudo com 401. O fluxo é o mesmo
do bot local — Gemini, salva na hora com corrigir/desfazer, JWT
renovado do vínculo — mas o estado do gasto salvo fica na tabela
`telegram_pending` (migração 0004), porque o webhook não tem memória
entre invocações, e o freio diário conta as linhas de `ai_usage` do dia
(em vez de arquivo local).

### Vínculo por chat (v1.4, sem env por pessoa)

Desde a v1.4, cada chat tem o próprio vínculo em `telegram_links`:
1. A pessoa entra no app, abre a aba **Conta** e toca em **Vincular Telegram**.
   O app gera um código de 8 caracteres (válido por 10 minutos, uso único).
2. Ela envia `/vincular CÓDIGO` ao bot. O webhook consome o código e grava
   o vínculo do chat com a conta dela.
3. Sem vínculo, o bot só explica como vincular — não processa gastos.

As envs `TELEGRAM_CHAT_ID` e `TELEGRAM_LINKED_REFRESH_TOKEN_ENC` (v1.3)
não são mais usadas. Quem vinculou na v1.3 precisa vincular de novo pelo
app. O `BOT_LINK_SECRET` continua necessário no servidor: é ele que cifra
os códigos e os vínculos. O bot de polling local (`telegram-bot/`) continua
single-user por env — é o modo legado de validação local.

Para registrar o webhook (uma vez, depois do deploy com as envs):

```bash
# Gere um segredo longo e aleatório e use o MESMO valor em
# TELEGRAM_WEBHOOK_SECRET (Vercel) e no secret_token abaixo.
curl -s "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setWebhook" \
  -X POST -H "Content-Type: application/json" \
  -d '{"url": "https://financas-xi-beryl.vercel.app/api/telegram/webhook", "secret_token": "<TELEGRAM_WEBHOOK_SECRET>", "allowed_updates": ["message", "callback_query"]}'
# Resposta esperada: {"ok":true,"result":true,"description":"Webhook was set"}
```

Para conferir (sem expor o token no terminal, prefira o getWebhookInfo
via navegador ou script):

```bash
curl -s "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/getWebhookInfo"
# Deve mostrar "url": "https://financas-xi-beryl.vercel.app/api/telegram/webhook"
# e "has_custom_certificate": false. Se "pending_update_count" crescer,
# o webhook está devolvendo erro — veja os logs na Vercel.
```

Para desligar o webhook (e voltar ao polling local):

```bash
curl -s "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/deleteWebhook?drop_pending_updates=true"
```

### Backend Express local (porta 3002) — modo local, mesmo núcleo

O servidor `backend/` continua existindo para validação local: é um
adaptador fino sobre o mesmo núcleo (`src/lib/server/backend.ts`).
O build compila o núcleo junto (`dist/backend/src/index.js` — o
`npm start` já aponta para lá).

```bash
cd backend
cp .env.example .env         # preencha SUPABASE_URL e SUPABASE_ANON_KEY
npm install
npm run build
npm start                    # ouça em http://localhost:3002
```

> **Importante:** o back-end serverless só deve ser chamado pelo bot do
> Telegram e, opcionalmente, pelo MCP. Não publique a URL do backend no
> frontend nem a entregue a uma IA — um cliente de IA só recebe a URL do
> MCP. As rotas exigem JWT válido de qualquer jeito (RLS + auditoria),
> mas fora do desenho aprovado elas não devem ser chamadas direto.

### MCP (porta padrão 3001) — adaptador opcional desde a v1.2

O MCP não é hospedado por padrão e nada no caminho crítico depende
dele. Só suba se quiser plugar um cliente de IA compatível com o
protocolo (ex.: Claude Desktop). O `render.yaml` não define o serviço
de MCP.

```bash
cd mcp-server
# variáveis de ambiente do serviço (nunca no código, nunca no git):
#   SUPABASE_URL=https://SEU-PROJETO.supabase.co
#   SUPABASE_ANON_KEY=<sua chave anon>
#   BACKEND_URL=https://seu-backend.exemplo.com   # sem barra no final
#   PORT=3001
# NÃO defina SUPABASE_SERVICE_ROLE_KEY — o MCP recusa iniciar com ela.
docker build -t financas-mcp .
docker run -p 3001:3001 -e SUPABASE_URL=... -e SUPABASE_ANON_KEY=... -e BACKEND_URL=... financas-mcp
```

Sem Docker, no servidor:

```bash
cd mcp-server
cp .env.example .env         # preencha SUPABASE_URL, SUPABASE_ANON_KEY e BACKEND_URL
npm install
npm run build
npm start                    # ouça em http://localhost:3001/mcp
```

Teste de saúde (não precisa de auth):

```bash
curl https://seu-mcp.exemplo.com/health
# {"ok":true,"service":"financas-mcp","version":"1.1.0","protocol":"2025-06-18","backend":"https://seu-backend.exemplo.com"}
```

O MCP aponta para o back-end pela variável `BACKEND_URL`: na Vercel, a
URL pública do app (`https://financas-xi-beryl.vercel.app`, sem barra no
final); local, `http://localhost:3002`.

## 4. Bot do Telegram e custo de IA por usuário (v1.2, webhook na v1.3, vínculo por chat na v1.4, onboarding na v1.5, anonimização e extrato na v1.6, extrato colado e retry na v1.6.1, extrato por foto e pergunta do que falta na v1.6.3, bot mais humano na v1.7, vínculo que não desconecta na v1.7.1, salvar na hora e corrigir/desfazer na v1.8.0)

O bot entende gastos por texto, foto ou voz com o Gemini e SALVA NA HORA (v1.8.0): depois de salvar, mostra o lançamento com os botões [Corrigir] [Desfazer], válidos por 30 minutos — Corrigir abre valor/descrição/categoria/data e cada valor novo atualiza a transação (auditado como `update_transaction`); Desfazer apaga a transação (auditado como `delete_transaction`). A importação de extrato continua pedindo confirmação antes de importar. Ele chama
o back-end direto (`POST /api/transactions`, com o JWT do usuário) —
o MCP não está no caminho. Dois modos, mesmo fluxo (detalhes e setup no
`telegram-bot/README.md`):
- **Webhook na Vercel (padrão, v1.3):** `POST /api/telegram/webhook`,
  sem polling, estado do gasto salvo em `telegram_pending` (migração 0004), vínculo
  por chat no banco (migração 0005, comando `/vincular`).
- **Polling local (`telegram-bot/`):** para validação local, rascunho em
  memória e contador diário em arquivo — **single-user legado** (vínculo
  por env, um usuário só).

### Onboarding guiado (v1.5)

Ao concluir o `/vincular`, o bot oferece: "Vamos configurar sua conta?
Leva 1 minuto — só 3 perguntas." com os botões [Começar] [Depois].
`/configurar` inicia ou refaz a qualquer momento; `/cancelar` aborta e
apaga o estado. Comandos (`/uso`, `/ajuda`, `/configurar`, `/cancelar`)
continuam funcionando no meio do fluxo.

1. **Renda** — "Quanto você recebe por mês? Digite só o número
   (ex.: 3500)." Botão [Pular]. Aceita `3500`, `3.500`, `3.500,00`,
   `R$ 3.500,50` (`telegram-bot/src/parse.ts`, `parseAmount`).
2. **Custos fixos** — teclado inline com Moradia, Contas, Mercado,
   Transporte, Saúde, Educação, Assinaturas, Lazer e Outros: tocar
   marca ✓ e o bot pergunta o valor daquele item. [Pronto ✅] e
   [Não tenho custos fixos]. Categorias que a casa JÁ tem como limite
   no mês atual não aparecem (o bot avisa o valor que encontrou).
3. **Meta** — botões: Reserva de emergência, Viagem, Carro, Casa
   própria, Outro (pede o nome), [Sem meta por enquanto]. Depois o valor
   e o prazo (3, 6 ou 12 meses, ou sem prazo). Se a casa já tem meta(s),
   o bot avisa e oferece [Criar outra meta] ou pular.
4. **Resumo** — renda, cada custo, total, meta e "Sobra por mês"
   (renda − custos; omitida se a renda foi pulada). Botões [Salvar tudo ✅]
   [Refazer] [Cancelar]. **Nada é salvo antes da confirmação.**

Salvamento (só no "Salvar tudo", via `saveOnboarding` em
`src/lib/server/backend.ts`, uma chamada auditada com o JWT do usuário):
`profiles.monthly_income` (renda é do usuário, não da casa), `budgets`
do mês atual por categoria (upsert; se já existir, atualiza o valor) e
`goals` (título, valor, prazo calculado, `saved_amount` 0).

Estado: tabela `telegram_onboarding` (migração 0007) — uma linha por
chat com o passo atual e as respostas em `jsonb`, RLS só para o próprio
usuário; o bot lê/grava com o JWT do vínculo. A máquina de estados é
pura e testável em `telegram-bot/src/onboarding.ts` (testes em
`telegram-bot/tests/onboarding.test.ts`).

### Privacidade e anonimização (v1.6)

Nada do que identifica o usuário vai para a IA. O fluxo é:

- **Texto:** mascarado antes de montar o `contents` do Gemini
  (`telegram-bot/src/anonymize.ts` — `maskText` + `maskKnownIdentifiers`):
  CPF, CNPJ, cartão, agência/conta, telefone BR, e-mail, CEP, chave PIX
  (UUID), RG, e os e-mails da casa (e as partes locais, ex. "augustogmc").
  Valores e datas de gasto sobrevivem: "gastei 45 no mercado" chega
  intacto à IA. O prompt ainda instrui o modelo a nunca repetir
  identificadores (defesa em profundidade).
- **Foto:** NUNCA enviada ao Gemini. OCR local com tesseract.js
  (`telegram-bot/src/ocr.ts`, idiomas por+eng) lê o cupom e só o texto
  mascarado segue. Se o OCR falhar ou demorar (timeout de 30s), o bot
  pede o gasto como texto — nunca manda a imagem.
- **Voz:** o áudio vai ao Gemini SÓ para transcrever; o texto transcrito
  é mascarado antes de qualquer outro uso da IA. A voz consome 2
  chamadas de IA (transcrever + extrair). O buffer de áudio vive só em
  memória e é descartado logo após a transcrição.
- **Extrato (PDF, CSV, OFX, TXT):** o texto é extraído 100% localmente
  (`telegram-bot/src/statement.ts` — PDF via pdf-parse; CSV/OFX com parse
  determinístico por regex, sem IA), mascarado, e só então o texto
  mascarado vai ao Gemini para extrair a lista de transações. O bot
  mostra o resumo (quantidade, totais, lista) com [Importar tudo ✅]
  [Cancelar]; nada é salvo antes da confirmação. No Confirmar, o
  back-end importa com dedupe (mesma data, valor e descrição já
  existente na casa é ignorado e informado) numa só chamada auditada
  (`import_transactions`). Rascunho em `telegram_imports` (migração 0008).
- **Extrato colado como texto (v1.6.1):** dá para colar o CSV do extrato
  direto como mensagem. O bot detecta (`looksLikeStatement`, em
  `telegram-bot/src/statement.ts` — 3 ou mais linhas com data + valor)
  e desvia para o MESMO fluxo de importação do documento, com o mesmo
  resumo, dedupe e confirmação. Gastos normais ("gastei 45 no mercado")
  continuam no fluxo de gasto único. Texto colado grande demais (acima
  de 12.000 caracteres, estimado) vira um pedido para enviar o extrato
  como arquivo, em vez de falhar.
- **Retry em erro transitório da IA (v1.6.1):** quando o Gemini devolve
  503, overloaded, UNAVAILABLE ou 429, o bot tenta UMA vez extra no
  gasto único e no extrato (`telegram-bot/src/geminiRetry.ts`); 400 e
  erros de parse não são retentados. Cada tentativa que devolve uso é
  registrada em `ai_usage` — o retry não esconde custo nem muda os
  limites diário/mensal.
- **Troca de modelo (v1.6.2):** o `gemini-2.5-flash` foi descontinuado
  para novos usuários (o Gemini devolvia 404 NOT_FOUND em toda chamada,
  e o bot respondia "A IA falhou ao ler isso"). O padrão passou a ser
  `gemini-3.5-flash-lite` (testado com a chave do projeto), e a variável
  `GEMINI_MODEL` na Vercel precisa ter o mesmo valor — o padrão do
  código não vale enquanto a variável existir com o modelo antigo.
- **Extrato por foto + pergunta do que falta (v1.6.3):** depois do OCR
  e da máscara, o texto da foto é classificado — se for extrato, desvia
  para a importação; foto de cupom/nota única continua no fluxo de
  gasto único. O resumo da importação mostra quantos lançamentos não
  puderam ser lidos e a seção "Falta informação": itens sem tipo e/ou
  com categoria "Outros" ganham botões para definir o que falta
  (callbacks `imp_fix:*`, rascunho atualizado por delete+reinsert —
  sem migração, a tabela não tem política de update). Só importa quando
  não faltar nada (o import_confirm verifica de novo, o que protege
  botões de resumos antigos). Extrato sem nenhum lançamento válido
  vira pergunta ("era um extrato mesmo?") em vez de erro seco.
- **Bot mais humano (v1.7):** saudações ("oi", "bom dia", "tudo bem?") e agradecimentos recebem resposta de verdade, e perguntas sobre o mês são respondidas com os dados reais da casa — "quanto gastei esse mês?" (total + 3 maiores categorias), "quanto ganhei esse mês?", "qual meu saldo?" (com a ressalva de que é o saldo do mês, não o da conta) e "quanto gastei com mercado esse mês?" (qualquer categoria do app). Tudo determinístico, sem chamada de IA (não gasta cota) e sem enviar nada para fora (`telegram-bot/src/conversation.ts`); viewer pode consultar. Quando o texto não é gasto, extrato, saudação, pergunta, comando ou onboarding, o bot pergunta o que a pessoa queria em vez da frase pronta antiga ("Não consegui extrair o valor..."), que não é mais enviada; sem valor, pergunta o valor ("Faltou o valor — quanto foi esse gasto?"). Mensagens principais (confirmação, cancelamento, erros de foto/voz) ficaram mais curtas e conversacionais, sem mudar o sentido nem os botões. O /start e o /ajuda passam a mencionar as perguntas.
- **Vínculo que não desconecta (v1.7.1):** em 2026-12-07 o vínculo quebrou sozinho — o Supabase rotaciona o refresh token a cada renovação e revoga a família inteira se o token antigo for reutilizado, e o webhook serverless tem várias instâncias em paralelo renovando ao mesmo tempo. Agora a renovação usa um lock distribuído por chat no banco (claim atômico, migração 0009): só uma instância renova com o token armazenado por vez; quem perde o lock espera, tenta de novo e relê o token já rotacionado. O token novo é persistido pela RPC de complete (sem depender de JWT nem de RLS) e, em último caso, pelo upsert legado; se persistir falhar, o erro vai para o log em voz alta e o vínculo nunca é apagado por falha de renovação. Quando o refresh falha, o log traz a causa exata do Supabase (sem expor tokens); o usuário continua vendo só o pedido para vincular novamente. **Ordem de deploy da v1.7.1: aplique a 0009 ANTES de subir o código** — sem as funções de lock, o webhook cai no caminho legado (funciona, mas sem a proteção contra concorrência).

**Nada é armazenado além da informação extraída:** nenhum byte de
imagem, áudio ou documento é persistido — nada em Supabase Storage,
nenhuma coluna com bytes, nenhum arquivo em disco, nada em logs. Os
buffers vivem só em memória durante o processamento e são descartados
em seguida; só o gasto, a receita ou a meta extraída vira
transação/meta/orçamento. (Exceção que não é dado do usuário: os
arquivos de modelo do OCR — dados de idioma por+eng — ficam em cache em
`/tmp/tessdata`, efêmero, e somem com a instância.)

**Limites honestos — o que NÃO foi possível anonimizar:**

- **Nomes soltos em texto livre** ("paguei 50 pro João", "Pix recebido
  de Maria Silva"): não há como mascarar por regex sem NER, e NER local
  não foi implementado. O nome chega ao Gemini dentro do texto mascarado;
  o prompt instrui o modelo a não repeti-lo e a descrição salva é
  genérica. Se o extrato vier com nomes de contrapartes, eles também
  passam — a importação só guarda a descrição genérica.
- **Voz é biométrica:** não dá para anonimizar o áudio antes da
  transcrição. Ele é processado pelo Google para transcrever e descartado
  em seguida, sem armazenamento do nosso lado. Quem não quiser que a voz
  vá ao Google deve enviar o gasto como texto.
- **Foto (OCR) no serverless:** a primeira carga do tesseract baixa os
  dados de idioma (~7,6 MB) — na rede lenta do ambiente de testes levou
  203s; com o cache em `/tmp` as cargas seguintes levam < 1s e a leitura
  ~1s. Na Vercel o tempo da primeira carga não foi medido: se passar de
  30s, o bot pede o gasto como texto (fallback), em vez de travar ou
  mandar a foto para a IA.
- **Plano gratuito do Gemini:** nos termos do Google, o conteúdo enviado
  no plano gratuito pode ser usado para melhorar produtos e passar por
  revisão humana — por isso a anonimização existe. No plano pago (com
  faturamento ativo no Google Cloud), o Google diz não usar os dados
  para melhorar produtos.

Regras:
- Quem só pode consultar (`can_add=false`) NÃO faz onboarding — o bot
  responde explicando que só quem pode adicionar configura a conta.
- Enquanto o onboarding está ativo, texto sem `/` responde à pergunta
  atual (nunca é interpretado como gasto); foto/voz recebem o pedido
  para concluir ou cancelar primeiro — o gasto não é perdido em silêncio.
- Se já estiver tudo configurado (renda + limite no mês + meta),
  `/configurar` avisa e oferece [Refazer tudo] ou [Sair].

### Medição de custo

Cada chamada ao Gemini gera uma linha em `public.ai_usage` (migração
`0003_ai_usage.sql`): `source` (ex.: `telegram-bot`), `model`,
`tokens_in`, `tokens_out`, `cost_usd` (estimado) e `created_at`.
A tabela é append-only com RLS próprio, igual a `audit_logs`:
só o próprio usuário vê e insere as suas linhas.

Freios, nesta ordem:

1. **Limite diário** (`AI_DAILY_LIMIT`, padrão 20/dia por usuário):
   no webhook, conta as linhas de `ai_usage` criadas hoje; no polling
   local, é contado pelo bot em arquivo local.
2. **Teto mensal** (`AI_MONTHLY_CAP_USD`, padrão US$ 1,00): antes de
   chamar o Gemini, o bot consulta `GET /api/ai-usage` do mês e recusa
   se o teto foi atingido. O back-end impõe o mesmo teto em
   `POST /api/ai-usage` (429) — é o teto que vale de verdade.
3. A cota gratuita do Gemini é **por projeto**, compartilhada por todos
   os usuários — sem teto por usuário, um usuário pesado esgota a cota
   de todo mundo.

Consulte o uso: `/uso` no bot, ou `GET /api/ai-usage?month=YYYY-MM`
no back-end com o JWT do usuário. Resposta:

```json
{"month":"2026-12","calls":12,"tokens_in":18400,"tokens_out":900,"cost_usd":0.0078,"cap_usd":1}
```

Para saber o custo por usuário no SQL:

```sql
select user_id, sum(cost_usd) as custo_usd, count(*) as chamadas
from public.ai_usage
where created_at >= date_trunc('month', now())
group by user_id;
```

> O custo é uma **estimativa** com os preços de referência de
> `telegram-bot/src/pricing.ts`. Confira modelo e preço no Google AI
> Studio antes de confiar no valor — preço e modelo mudam, e a cota
> gratuita varia por projeto.

### Endpoints do backend (quem chama)

| Método e rota | Quem chama | O que faz |
| --- | --- | --- |
| `POST /api/month-data` | MCP (`get_month_data`) | Dados do mês |
| `POST /api/transactions` | Bot do Telegram, MCP (`add_transaction`) | Cria lançamento |
| `DELETE /api/transactions/:id` | MCP (`delete_transaction`) | Apaga lançamento |
| `POST /api/budgets` | MCP (`set_budget`) | Define/atualiza limite |
| `DELETE /api/budgets/:id` | MCP (`delete_budget`) | Remove limite |
| `POST /api/goals` | MCP (`add_goal`) | Cria meta |
| `PATCH /api/goals/:id` | MCP (`update_goal`) | Aporte/retirada na meta |
| `DELETE /api/goals/:id` | MCP (`delete_goal`) | Apaga meta |
| `POST /api/ai-usage` | Bot do Telegram | Registra uso de IA (recusa 429 se o teto mensal foi atingido) |
| `GET /api/ai-usage?month=YYYY-MM` | Bot do Telegram | Totais de uso de IA do usuário no mês |
| `GET /api/households/me` | Frontend (aba Casa) | Casa do usuário (nome, papel, permissão) |
| `POST /api/households/invites` | Frontend (aba Casa, só dono) | Gera convite (link de uso único, 7 dias) |
| `GET /api/households/invites?token=…` | Página /convite/[token] | Dados do convite (sem login; o token é o segredo) |
| `POST /api/households/accept` | Página /convite/[token] | Aceita o convite e entra na casa |
| `GET /api/households/members` | Frontend (aba Casa) | Membros da casa com e-mail e permissão |
| `PATCH /api/households/members` | Frontend (aba Casa, só dono) | Muda a permissão de um membro |
| `DELETE /api/households/members` | Frontend (aba Casa, só dono) | Remove um membro (e corta o vínculo do bot dele) |
| `POST /api/telegram/link-code` | Frontend (aba Conta) | Gera o código de vínculo do Telegram (10 min) |

## Casas compartilhadas e convites (v1.4)

Desde a v1.4, os dados pertencem a uma **casa**, não a um usuário sozinho.
Cada usuário é membro de uma casa: o dono convida, define permissões e
remove membros — tudo no app, sem mexer na Vercel.

**Modelo:**
- `households` (dono + nome), `household_members` (papel `owner`/`member`
  e `can_add`), `household_invites` (só o hash do token, uso único, 7 dias).
- `transactions`, `budgets` e `goals` têm `household_id` (o `user_id`
  continua, como ator que criou a linha). `audit_logs` também tem
  `household_id` e é visível a todos os membros da casa.
- `ai_usage` continua **por usuário** (o teto de IA é individual).
- Cada usuário que já existia ganhou uma casa própria na migração 0005;
  novos cadastros ganham casa pela trigger `handle_new_user`.

**Convidar (só o dono, na aba Casa):**
1. Escolhe a permissão — **pode adicionar** ou **só consultar** — e gera o link.
2. Manda o link para a pessoa. Ela abre `/convite/<token>`, entra ou cria
   a conta e aceita. O convite só vale uma vez e expira em 7 dias.
3. Na aba Casa, o dono muda a permissão quando quiser e remove membros.
   Remover corta também o vínculo do bot da pessoa.

**Permissão "só consultar":** a pessoa vê tudo (resumo, lançamentos,
orçamentos, metas, auditoria), mas não adiciona, edita nem exclui — o
frontend esconde os formulários, o back-end recusa com 403 e o RLS
bloqueia a escrita. No bot, ela pode usar `/uso`, mas o bot recusa criar
gastos antes mesmo de gastar cota do Gemini.

**Vincular o Telegram (cada pessoa, com a própria conta):**
1. No app, aba **Conta** > **Vincular Telegram** — gera um código de 8
   caracteres (10 minutos, uso único).
2. No bot, `/vincular CÓDIGO`. O vínculo fica em `telegram_links`.
3. Sem vínculo, o bot só explica como vincular.

## 5. Como uma IA se conecta ao MCP (opcional, desde a v1.2)

O servidor fala **MCP Streamable HTTP** (protocolo `2025-06-18`, com
compatibilidade `2025-03-26`), endpoint único: `POST /mcp`.
`GET /mcp` retorna 405 de propósito (sem SSE).

### Autenticação (obrigatória em toda chamada)

1. O usuário faz login no frontend (ou via Supabase Auth) e obtém o JWT da
   sessão. No navegador, ele está na sessão do Supabase; via API:
   `POST https://SEU-PROJETO.supabase.co/auth/v1/token?grant_type=password`
   com `email` e `password`, que devolve `access_token`.
2. O cliente MCP envia, em **toda** requisição ao `/mcp`:
   `Authorization: Bearer <access_token do usuário>`
3. O MCP valida o token com `supabase.auth.getUser(token)` e repassa o
   mesmo token ao backend. O backend valida de novo e executa a operação
   com esse token, então o RLS aplica `auth.uid()` daquele usuário — e
   grava a auditoria. Token inválido ou expirado → `401`.
4. **O token expira** (padrão: 1 hora). O cliente deve renovar o login e
   trocar o Bearer — nunca guarde um JWT num arquivo compartilhado, e nunca
   peça a senha do usuário para a IA: quem faz login é o usuário, a IA só
   recebe o token da sessão dele.

### Exemplo de configuração (Claude Desktop / cliente MCP genérico)

```json
{
  "mcpServers": {
    "financas": {
      "url": "https://seu-mcp.exemplo.com/mcp",
      "transport": "streamable-http",
      "headers": {
        "Authorization": "Bearer <JWT do usuário — trocar a cada login>"
      }
    }
  }
}
```

> Clientes MCP diferentes pedem o campo de headers com nomes diferentes
> (`headers`, `requestInit.headers`, etc.). O que importa é: URL do `/mcp`
> + header `Authorization: Bearer <JWT>`. Se o seu cliente só aceita MCP
> local (stdio), rode um proxy stdio→HTTP na sua máquina apontando para
> essa URL, ou use um cliente que suporte Streamable HTTP remoto.

### Ferramentas do MCP (8 — mesmos nomes e entradas da v1.0)

| Ferramenta | O que faz | Entradas principais |
| --- | --- | --- |
| `get_month_data` | Lançamentos, totais, saldo do mês e acumulado, despesas por categoria, orçamentos e metas | `month` (opcional, `YYYY-MM`) |
| `add_transaction` | Adiciona receita ou despesa | `type`, `description`, `amount` (> 0), `category`, `date` (`YYYY-MM-DD`) |
| `delete_transaction` | Apaga um lançamento | `id` (UUID) |
| `set_budget` | Define/atualiza o limite mensal de uma categoria | `category`, `monthly_limit`, `month` (opcional) |
| `delete_budget` | Remove o limite de uma categoria | `id` (UUID) |
| `add_goal` | Cria meta de economia | `title`, `target_amount`, `deadline` (opcional) |
| `update_goal` | Aporte (valor positivo) ou retirada (valor negativo); nunca fica abaixo de zero | `id`, `amount` |
| `delete_goal` | Apaga uma meta | `id` (UUID) |

Cada chamada dessas gera uma linha em `audit_logs` (ver seção Auditoria).
Os endpoints do backend estão listados na seção 4.

## 6. RLS e auditoria — como foi desenhado e como verificar

Desenho (em `supabase/migrations/0001_init.sql`, `0002_audit.sql`,
`0003_ai_usage.sql`, `0004_telegram_pending.sql` e `0005_households.sql`):

- `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` em `profiles`,
  `transactions`, `budgets`, `goals`, `audit_logs`, `ai_usage`,
  `telegram_pending`, `households`, `household_members`,
  `household_invites`, `telegram_links` e `telegram_link_codes`.
- Políticas de dados (`transactions`, `budgets`, `goals`): leitura para
  membros da casa (`is_household_member(household_id)`); escrita só para
  membros com `can_add` (`can_household_write(household_id)`).
- **Salvar na hora + corrigir/desfazer (v1.8.0):** o gasto único não pede mais confirmação antes de salvar: o bot salva imediatamente (auditado como `create_transaction`) e responde "Salvei ✅" com [Corrigir] [Desfazer], válidos por 30 minutos. Corrigir mostra [Valor] [Descrição] [Categoria] [Data] (+ [Concluir]); cada valor novo atualiza a transação pelo `PATCH /api/transactions/:id` (auditado como `update_transaction`, com RLS/casa e `can_add`) e o bot mostra o registro atualizado com os botões de novo; /cancelar sai da correção sem apagar nada. Desfazer apaga a transação (auditado como `delete_transaction`). Se a janela passar, o bot avisa que dá para editar/excluir pelo app. O estado vive em `telegram_pending` (webhook) ou em memória (bot legado) — sem migração nova. "Faltou o valor", erro de parse, extrato/importação e onboarding não mudam; viewer continua bloqueado antes de salvar.

- Em `audit_logs` e `ai_usage`, só `SELECT` e `INSERT` — sem
  update/delete, para o log e a medição serem imutáveis. Em
  `telegram_pending`, `SELECT`/`INSERT`/`DELETE` próprios — sem update;
  o estado do gasto salvo é apagado ao desfazer ou ao expirar (30 minutos).
  Em `telegram_link_codes`, só `INSERT` próprio — ninguém lê códigos via
  API; só a função `consume_link_code` (SECURITY DEFINER) lê e apaga.
- Sem política, o Postgres nega tudo — inclusive para a chave anon sem JWT.
- Frontend, backend, bot e MCP usam **só a anon key + JWT do usuário**;
  nada usa `service_role`, então nada consegue contornar o RLS por acidente.
  As funções SECURITY DEFINER (`accept_invite`, `consume_link_code`,
  `get_telegram_link_by_chat`, `get_invite_info`) só devolvem o mínimo
  necessário e têm `search_path` fixo.

### Verificação que você deve fazer após o deploy

1. **Isolamento:** crie dois usuários (A e B) no login. Com A logado,
   crie um lançamento. Saia, entre com B: o lançamento de A **não** pode
   aparecer no Resumo nem nos Lançamentos de B.
2. **MCP com outro usuário:** chame `get_month_data` com o JWT de B e
   confirme que os dados de A não voltam. Chame `delete_transaction` com
   o JWT de B passando o `id` de um lançamento de A: deve responder que
   não foi encontrado / não pertence ao usuário — e essa tentativa deve
   aparecer como `error` na Auditoria de B.
3. **Sem token:** `POST /mcp` sem `Authorization` deve dar `401`.
   `POST /api/month-data` no backend sem `Authorization` também deve dar `401`.
4. **Sem JWT no banco:** no SQL Editor, rode como `anon` (sem login)
   `select * from transactions;` — deve voltar vazio/negado pelo RLS.
5. **Service role ausente:** procure `SERVICE_ROLE` em todo o projeto
   (`grep -r SERVICE_ROLE . --exclude-dir=node_modules`) — só deve
   aparecer em comentários e na documentação dizendo para **não** usar.
6. **Auditoria:** faça uma ação via bot do Telegram (envie um gasto e
   confirme) ou via MCP (ex.: `add_transaction` com o JWT de A). Depois,
   com A logado no frontend, abra a aba **Auditoria**: deve aparecer uma
   linha `add_transaction`, `transaction`, status `ok`, com a data/hora
   da chamada. Entre com B: essa linha **não** pode aparecer na
   Auditoria de B. No SQL Editor, tente `delete from audit_logs;` como
   usuário comum — deve ser negado (sem política de delete).
7. **Custo de IA:** após uma leitura do bot, `GET /api/ai-usage` com o
   JWT de A deve mostrar 1 chamada e custo > 0; com o JWT de B, as
   chamadas devem ser 0. No SQL Editor, tente `delete from ai_usage;`
   como usuário comum — deve ser negado (sem política de delete).
8. **Webhook:** `POST /api/telegram/webhook` sem o header
   `X-Telegram-Bot-Api-Secret-Token` (ou com valor errado) deve dar
   `401` — e nenhuma mensagem deve chegar ao bot. Com o secret certo e
   o webhook registrado, envie um gasto ao bot e confirme: o lançamento
   deve aparecer no app e a linha em `audit_logs`.
9. **Casa compartilhada (v1.4):** com A (dono) e B (convidada) na mesma
   casa, B logada deve ver os lançamentos de A. Com B como "só consultar",
   o formulário de lançamento some no app dela, `POST /api/transactions`
   com o JWT de B dá `403` e o bot recusa o gasto dela. Mude B para "pode
   adicionar": o lançamento dela aparece para A e na Auditoria dos dois
   como ação de B. Remova B: ela perde o acesso aos dados e ao bot.
   Com C fora da casa, nada da casa de A aparece para C.
10. **Vínculo por chat (v1.4):** sem vínculo, o bot responde ao `/start`
    explicando como vincular. `/vincular` com código errado dá a mensagem
    de código inválido; com o código certo, vincula. Um código usado duas
    vezes falha na segunda. Depois de vinculado, o gasto salvo pelo bot
    cai na casa da conta vinculada.

> O RLS, a auditoria e a medição de IA não foram testados contra um
> projeto Supabase real neste ambiente (não havia credenciais do Augusto
> aqui, e nenhuma foi pedida). As migrações foram escritas seguindo a
> documentação do Supabase e revisadas; rode os passos acima no seu
> projeto antes de colocar dados reais.

## Variáveis de ambiente (resumo)

| Variável | Onde | Valor |
| --- | --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | Vercel (frontend) | `https://SEU-PROJETO.supabase.co` |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Vercel (frontend) | chave **anon** do Supabase |
| `NEXT_PUBLIC_MCP_URL` | Vercel (frontend, opcional) | `https://seu-mcp.exemplo.com/mcp` |
| `SUPABASE_URL` | Vercel (back-end serverless) e modo local | `https://SEU-PROJETO.supabase.co` |
| `SUPABASE_ANON_KEY` | Vercel (back-end serverless) e modo local | chave **anon** do Supabase |
| `TELEGRAM_BOT_TOKEN` | Vercel (webhook) e bot local | Token do @BotFather |
| `TELEGRAM_WEBHOOK_SECRET` | Vercel (webhook) | Segredo do webhook (mesmo do `setWebhook`) |
| `GEMINI_API_KEY` | Vercel (webhook) e bot local | Chave do Google AI Studio (plano gratuito) |
| `GEMINI_MODEL` | Vercel (webhook) e bot local | Modelo, padrão `gemini-3.5-flash-lite` |
| `BOT_LINK_SECRET` | Vercel (webhook) e bot local | Segredo para cifrar os códigos e vínculos do Telegram |
| `TELEGRAM_CHAT_ID` | **Legado (v1.3)** | Não usado desde a v1.4; remover da Vercel após re-vincular pelo app |
| `TELEGRAM_LINKED_REFRESH_TOKEN_ENC` | **Legado (v1.3)** | Não usado desde a v1.4; remover da Vercel após re-vincular pelo app |
| `AI_MONTHLY_CAP_USD` | Vercel (webhook + back-end) e modo local | Teto mensal de custo de IA por usuário, em USD (padrão 1.00) |
| `AI_DAILY_LIMIT` | Vercel (webhook) e bot local | Limite diário de leituras de IA por usuário (padrão 20) |
| `BACKEND_URL` | Bot local e servidor MCP | URL do backend, ex.: `http://localhost:3002` local ou `https://financas-xi-beryl.vercel.app` (sem barra no final) |
| `PORT` | Modo local | `3002` (backend Express) / `8443` (bot webhook local) / `3001` (MCP) |
| `SUPABASE_SERVICE_ROLE_KEY` | **Ninguém** | **Não definir em lugar nenhum** |

## Desenvolvimento local

```bash
# Frontend
npm install
cp .env.example .env.local   # preencha com seu projeto Supabase
npm run dev                  # http://localhost:3000
npm run typecheck            # tsc --noEmit
npm run build                # build de produção do Next.js

# Backend (porta 3002)
cd backend
npm install
cp .env.example .env         # preencha SUPABASE_URL e SUPABASE_ANON_KEY
npm run dev                  # tsx watch, http://localhost:3002
npm run typecheck
npm run build && npm start

# Bot do Telegram (porta de webhook 8443, polling por padrão)
cd ../telegram-bot
npm install
cp .env.example .env         # preencha token do bot, chave do Gemini, etc.
npm run link                 # vínculo: login no app e refresh token cifrado
npm run test                 # parse/confirmação sem Gemini
npm run dev                  # polling, http://localhost:3002 é o back-end
npm run typecheck
npm run build && npm start

# MCP (porta 3001; precisa do backend rodando) — OPCIONAL desde a v1.2
cd ../mcp-server
npm install
cp .env.example .env         # preencha SUPABASE_URL, SUPABASE_ANON_KEY e BACKEND_URL
npm run dev                  # tsx watch, http://localhost:3001/mcp
npm run typecheck
npm run build && npm start
```

Ordem local: Supabase (nuvem) → backend (`:3002`) → bot (polling) →
frontend (`:3000`). O MCP (`:3001`) só entra se for usar um cliente MCP.

## O que ainda falta do lado do Augusto

- Rodar a migração `0005_households.sql` no Supabase real
  (projeto `financas`) **ANTES do deploy da v1.4** — as migrações `0001`
  a `0004` já foram aplicadas. Sem a 0005, o back-end v1.4 falha.
- Configurar as variáveis de ambiente da seção 2 na Vercel (Production),
  incluindo os segredos do bot (`TELEGRAM_BOT_TOKEN`,
  `TELEGRAM_WEBHOOK_SECRET`, `BOT_LINK_SECRET`, `GEMINI_API_KEY`) — e
  remover as legadas `TELEGRAM_CHAT_ID` e
  `TELEGRAM_LINKED_REFRESH_TOKEN_ENC` depois que cada pessoa vincular de
  novo pelo app.
- Registrar o webhook do Telegram (seção 3) apontando para
  `https://financas-xi-beryl.vercel.app/api/telegram/webhook` (se ainda
  não registrado).
- Deploy: o deploy acontece sozinho ao subir o código para o GitHub
  (a Vercel redeploya o `main`). Depois, vincular o Telegram pelo app
  (Conta > Vincular Telegram, depois `/vincular CÓDIGO` no bot), validar
  fim a fim no Telegram (enviar um gasto, conferir no app, testar corrigir/desfazer) e
  rodar a verificação de RLS, auditoria, custo de IA e casa compartilhada
  da seção 6 antes de lançar dados reais — incluindo o fluxo de convite
  com uma segunda conta.

Hospedagem decidida (v1.3): tudo na Vercel (plano Hobby, gratuito, só
uso pessoal não comercial) + Supabase. O `render.yaml` ficou como
alternativa legada: o Render exige cartão de crédito para verificar a
identidade mesmo no plano free, e o Augusto já decidiu que não quer
cadastrar cartão — nada é deployado por lá.

Nenhuma credencial real está neste repositório — só placeholders.
