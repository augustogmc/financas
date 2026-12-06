# Backend do Gerenciamento Financeiro — imagem mínima para Railway / Fly.io / Render / VPS.
# Não coloque nenhuma chave na imagem: passe SUPABASE_URL e
# SUPABASE_ANON_KEY como variáveis de ambiente do serviço.
FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --omit=dev
COPY tsconfig.json ./
COPY src ./src
RUN npm run build
ENV NODE_ENV=production
EXPOSE 3002
CMD ["node", "dist/backend/src/index.js"]
