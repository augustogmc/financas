# Bot do Telegram do Gerenciamento Financeiro — imagem mínima.
# Não coloque nenhuma chave na imagem: passe TELEGRAM_BOT_TOKEN,
# GEMINI_API_KEY, SUPABASE_URL, SUPABASE_ANON_KEY, BACKEND_URL,
# TELEGRAM_CHAT_ID, BOT_LINK_SECRET e TELEGRAM_LINKED_REFRESH_TOKEN_ENC
# como variáveis de ambiente do serviço.
FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --omit=dev
COPY tsconfig.json ./
COPY src ./src
RUN npm run build
ENV NODE_ENV=production
CMD ["node", "dist/index.js"]
