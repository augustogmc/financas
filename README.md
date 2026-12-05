# Gerenciamento Financeiro — Vercel + Supabase + MCP

Sistema pessoal de finanças em português (pt-BR) e em reais (BRL), pronto para
hospedar fora do Muse: frontend no **Vercel**, dados no **Supabase** (Postgres
com RLS), acesso de IAs **somente pelo servidor MCP** — nunca direto no
Supabase — e, desde a v1.1, **o MCP só fala com o backend, nunca direto no
banco. Toda ação do MCP é auditável.**

> **Regra de segurança deste projeto:** a IA cliente nunca recebe a chave
> `service_role`, a senha do Postgres ou acesso direto ao banco. Ela só chama
> as ferramentas do MCP, com o JWT do usuário logado. O MCP valida o JWT e
> repassa o MESMO JWT ao backend. O backend valida o JWT de novo, valida os
> dados, consulta o Supabase **com esse mesmo JWT** (então o RLS
> `auth.uid() = user_id` isola cada usuário) e grava uma linha de auditoria
> por chamada — inclusive quando a operação falha. Usuários diferentes, cada
> um com seu login, nunca veem os dados uns dos outros.

## Arquitetura (texto) — v1.1

```
Usuário (navegador)
  └─> Frontend Next.js na Vercel
        ├─> Supabase Auth (login e-mail/senha, emite JWT)
        └─> Supabase PostgREST (chave anon + JWT do usuário)
              └─> Postgres com RLS: auth.uid() = user_id em todas as tabelas
              (o frontend NÃO passa pelo backend e NÃO gera auditoria;
               a auditoria cobre só ações via MCP)

IA cliente (Claude Desktop, outro agente, etc.)
  └─> Servidor MCP (Streamable HTTP, POST /mcp)
        │  Header obrigatório: Authorization: Bearer <JWT do usuário>
        │  O MCP valida o JWT e repassa o MESMO JWT ao backend
        └─> Backend (Express, POST/PATCH/DELETE /api/...)
              │  Valida o JWT de novo, valida os dados (zod),
              │  grava UMA linha em audit_logs por chamada (sucesso ou erro)
              └─> Supabase PostgREST (chave anon + JWT do usuário)
                    └─> Postgres com RLS: auth.uid() = user_id em todas as tabelas

A IA NÃO tem: service_role, senha do Postgres, URL interna do banco,
acesso ao Dashboard do Supabase, nem acesso direto ao backend
(só o MCP chama o backend, sempre com o JWT do usuário).
```

### O que cada parte faz

| Parte | Onde roda | O que faz |
| --- | --- | --- |
| Frontend (`src/`, Next.js App Router + TypeScript) | Vercel | Resumo, Lançamentos, Orçamentos, Metas, Auditoria (leitura); login Supabase Auth |
| Banco (`supabase/migrations/0001_init.sql`, `0002_audit.sql`) | Supabase | `profiles`, `transactions`, `budgets`, `goals` e `audit_logs`, com RLS |
| Backend (`backend/`, TypeScript + Express) | Railway / Fly.io / Render / VPS | Valida JWT e dados, executa as operações no Supabase com o JWT do usuário, grava auditoria |
| MCP (`mcp-server/`, TypeScript) | Railway / Fly.io / Render / VPS (mesmo host do backend ou separado) | 8 ferramentas MCP, autenticadas por JWT; só chama o backend |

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
- **Auditoria:** aba no painel listando as ações feitas via MCP (data/hora,
  ferramenta, entidade e status ok/erro), do mais recente ao mais antigo.
  Só o próprio usuário vê as suas linhas (RLS). O log é append-only: não
  pode ser alterado nem apagado, nem pelo dono.

## Estrutura do projeto

```
financas-vercel-supabase-mcp/
├── README.md
├── package.json / next.config.mjs / tsconfig.json   # frontend Next.js
├── .env.example                                     # placeholders do frontend
├── src/
│   ├── app/
│   │   ├── layout.tsx / globals.css / page.tsx      # home = painel (exige login)
│   │   └── login/page.tsx                           # login / criar conta
│   ├── components/Dashboard.tsx                     # Resumo, Lançamentos, Orçamentos, Metas, Auditoria
│   └── lib/
│       ├── supabase.ts   # cliente Supabase (SÓ anon key)
│       ├── types.ts / format.ts / categories.ts
├── supabase/
│   ├── migrations/0001_init.sql                     # tabelas + RLS + trigger de profiles
│   ├── migrations/0002_audit.sql                    # audit_logs + RLS (append-only)
│   └── seed.sql                                     # vazio, de propósito
├── backend/
│   ├── package.json / tsconfig.json / Dockerfile / .env.example
│   └── src/index.ts                                 # API interna do MCP + auditoria
└── mcp-server/
    ├── package.json / tsconfig.json / Dockerfile / .env.example
    └── src/index.ts                                 # servidor MCP Streamable HTTP (chama o backend)
```

## Auditoria — como funciona

Tabela `public.audit_logs` (migração `0002_audit.sql`):

| Coluna | Conteúdo |
| --- | --- |
| `user_id` | Dono da ação (`auth.uid()` do JWT) |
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
- RLS: `select` e `insert` só com `auth.uid() = user_id`. Não há política
  de update/delete — o log não pode ser alterado nem apagado.
- O frontend lê `audit_logs` direto do Supabase (anon + JWT) e mostra na
  aba Auditoria. Ações feitas no painel não entram no log.

## 1. Deploy do Supabase

1. Crie um projeto em <https://supabase.com/dashboard> (plano gratuito serve).
2. No projeto, vá em **Authentication > Providers > Email** e deixe o
   provedor de e-mail ativado. Se quiser, desative a confirmação de e-mail
   em **Authentication > Settings** para testar mais rápido — em produção,
   prefira deixá-la ativada.
3. Vá em **SQL Editor > New query**, cole o conteúdo de
   `supabase/migrations/0001_init.sql` e rode; depois cole o de
   `supabase/migrations/0002_audit.sql` e rode. A primeira cria as tabelas
   de dados, ativa o RLS, cria as políticas `auth.uid() = user_id` e a
   trigger que cria o `profiles` de cada usuário no cadastro. A segunda
   cria `audit_logs` com RLS append-only.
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
3. Em **Environment Variables**, defina (valores de exemplo em
   `.env.example` — use os reais do seu projeto Supabase):
   - `NEXT_PUBLIC_SUPABASE_URL` — ex.: `https://SEU-PROJETO.supabase.co`
   - `NEXT_PUBLIC_SUPABASE_ANON_KEY` — a chave **anon** do Supabase
   - `NEXT_PUBLIC_MCP_URL` — (opcional) a URL pública do seu MCP,
     ex.: `https://seu-mcp.exemplo.com/mcp`
4. Deploy. Depois, crie sua conta na tela de login (e uma conta por usuário
   — cada login é um perfil isolado pelo RLS).
5. Local, para testar antes: `cp .env.example .env.local`, preencha,
   `npm install`, `npm run dev` e abra <http://localhost:3000>.

> O frontend não tem backend próprio: ele fala direto com o Supabase usando
> a chave anon + o JWT do usuário. O isolamento é do RLS, não de esconder
> a chave anon (ela é pública por desenho do Supabase).

## 3. Deploy do backend e do servidor MCP

Os dois são servidores HTTP longos e **não** rodam na Vercel junto com o
frontend. Hospede-os num serviço de containers ou Node, por exemplo
Railway, Fly.io, Render ou uma VPS — no mesmo host (portas diferentes) ou
em hosts separados. O MCP só fala com o backend pela variável `BACKEND_URL`.

### Backend (porta padrão 3002)

```bash
cd backend
# variáveis de ambiente do serviço (nunca no código, nunca no git):
#   SUPABASE_URL=https://SEU-PROJETO.supabase.co
#   SUPABASE_ANON_KEY=<sua chave anon>
#   PORT=3002
# NÃO defina SUPABASE_SERVICE_ROLE_KEY — o backend recusa iniciar com ela.
docker build -t financas-backend .
docker run -p 3002:3002 -e SUPABASE_URL=... -e SUPABASE_ANON_KEY=... financas-backend
```

Sem Docker:

```bash
cd backend
cp .env.example .env         # preencha SUPABASE_URL e SUPABASE_ANON_KEY
npm install
npm run build
npm start                    # ouça em http://localhost:3002
```

Teste de saúde (não precisa de auth):

```bash
curl https://seu-backend.exemplo.com/health
# {"ok":true,"service":"financas-backend","version":"1.1.0","audit":"audit_logs"}
```

### MCP (porta padrão 3001)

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

> **Importante:** o backend só deve ser chamado pelo MCP. Não publique a
> URL do backend no frontend nem a entregue a uma IA — a IA só recebe a
> URL do MCP. Se o backend ficar público, qualquer pessoa com um JWT
> válido poderia chamá-lo direto (ainda assim protegida pelo RLS e pela
> auditoria, mas fora do desenho aprovado). Prefira deixá-lo numa rede
> privada / só acessível pelo host do MCP.

## 4. Como uma IA se conecta ao MCP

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

### Endpoints do backend (só o MCP chama)

| Método e rota | Ferramenta MCP | O que faz |
| --- | --- | --- |
| `POST /api/month-data` | `get_month_data` | Dados do mês |
| `POST /api/transactions` | `add_transaction` | Cria lançamento |
| `DELETE /api/transactions/:id` | `delete_transaction` | Apaga lançamento |
| `POST /api/budgets` | `set_budget` | Define/atualiza limite |
| `DELETE /api/budgets/:id` | `delete_budget` | Remove limite |
| `POST /api/goals` | `add_goal` | Cria meta |
| `PATCH /api/goals/:id` | `update_goal` | Aporte/retirada na meta |
| `DELETE /api/goals/:id` | `delete_goal` | Apaga meta |

## 5. RLS e auditoria — como foi desenhado e como verificar

Desenho (em `supabase/migrations/0001_init.sql` e `0002_audit.sql`):

- `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` em `profiles`,
  `transactions`, `budgets`, `goals` e `audit_logs`.
- Políticas `SELECT / INSERT / UPDATE / DELETE` com
  `auth.uid() = user_id` (e `auth.uid() = id` em `profiles`).
- Em `audit_logs`, só `SELECT` e `INSERT` próprios — sem update/delete,
  para o log ser imutável.
- Sem política, o Postgres nega tudo — inclusive para a chave anon sem JWT.
- Frontend, backend e MCP usam **só a anon key + JWT do usuário**; nada usa
  `service_role`, então nada consegue contornar o RLS por acidente.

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
6. **Auditoria:** faça uma ação via MCP (ex.: `add_transaction` com o JWT
   de A). Depois, com A logado no frontend, abra a aba **Auditoria**: deve
   aparecer uma linha `add_transaction`, `transaction`, status `ok`, com a
   data/hora da chamada. Entre com B: essa linha **não** pode aparecer na
   Auditoria de B. No SQL Editor, tente `delete from audit_logs;` como
   usuário comum — deve ser negado (sem política de delete).

> O RLS e a auditoria não foram testados contra um projeto Supabase real
> neste ambiente (não havia credenciais do Augusto aqui, e nenhuma foi
> pedida). As migrações foram escritas seguindo a documentação do Supabase
> e revisadas; rode os 6 passos acima no seu projeto antes de colocar
> dados reais.

## Variáveis de ambiente (resumo)

| Variável | Onde | Valor |
| --- | --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | Vercel (frontend) | `https://SEU-PROJETO.supabase.co` |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Vercel (frontend) | chave **anon** do Supabase |
| `NEXT_PUBLIC_MCP_URL` | Vercel (frontend, opcional) | `https://seu-mcp.exemplo.com/mcp` |
| `SUPABASE_URL` | Backend e servidor MCP | `https://SEU-PROJETO.supabase.co` |
| `SUPABASE_ANON_KEY` | Backend e servidor MCP | chave **anon** do Supabase |
| `BACKEND_URL` | Servidor MCP | URL do backend, ex.: `https://seu-backend.exemplo.com` (sem barra no final) |
| `PORT` | Backend / servidor MCP | `3002` (backend) / `3001` (MCP) |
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

# MCP (porta 3001; precisa do backend rodando)
cd ../mcp-server
npm install
cp .env.example .env         # preencha SUPABASE_URL, SUPABASE_ANON_KEY e BACKEND_URL
npm run dev                  # tsx watch, http://localhost:3001/mcp
npm run typecheck
npm run build && npm start
```

Ordem local: Supabase (nuvem) → backend (`:3002`) → MCP (`:3001`) → frontend (`:3000`).

## O que ainda falta do lado do Augusto

- Criar o projeto no Supabase e rodar as migrações `0001` e `0002` (seção 1).
- Criar o repositório Git e o projeto na Vercel com as variáveis (seção 2).
- Hospedar o backend e o MCP (Railway/Fly.io/Render/VPS) com as variáveis
  (seção 3) — o backend precisa estar acessível pelo MCP.
- Rodar a verificação de RLS e auditoria da seção 5 antes de lançar dados reais.

Nenhuma credencial real está neste repositório — só placeholders.
