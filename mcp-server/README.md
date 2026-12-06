# Servidor MCP — adaptador opcional

Desde a **v1.2** o MCP está **fora do caminho crítico**: o bot do Telegram
e o frontend usam o back-end (`backend/`) direto, e nada depende deste
servidor. Ele continua no repo como adaptador opcional para clientes de
IA compatíveis com o protocolo MCP (ex.: Claude Desktop).

Fluxo quando usado: IA → MCP (`POST /mcp`, JWT do usuário) → back-end
(`POST /api/...`, mesmo JWT) → Supabase com RLS. O MCP não toca as
tabelas, não grava auditoria (o back-end é a única origem de
`audit_logs`) e não é hospedado por padrão — o `render.yaml` só define
o back-end.

Para rodar local: `npm install`, copie `.env.example` para `.env`
(`SUPABASE_URL`, `SUPABASE_ANON_KEY`, `BACKEND_URL`) e `npm run dev`
(porta 3001). Nunca defina `SUPABASE_SERVICE_ROLE_KEY` — o servidor
recusa iniciar com ela.
