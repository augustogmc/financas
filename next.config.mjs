/** @type {import('next').NextConfig} */
const nextConfig = {
  // Nada de segredo aqui: as únicas variáveis lidas no frontend são as
  // públicas NEXT_PUBLIC_SUPABASE_URL e NEXT_PUBLIC_SUPABASE_ANON_KEY.
  // A chave service_role NUNCA deve existir neste projeto.
  reactStrictMode: true,
  // Os módulos compartilhados (src/lib/server/*, telegram-bot/src/*)
  // usam o estilo NodeNext de importar com extensão ".js" apontando para
  // arquivos ".ts". O webpack do Next.js não resolve isso sozinho, então
  // o alias abaixo faz ".js" tentar ".ts" primeiro (com fallback para
  // ".js" real, sem afetar node_modules).
  webpack: (config) => {
    config.resolve.extensionAlias = {
      ".js": [".ts", ".tsx", ".js"],
      ".mjs": [".mts", ".mjs"],
    };
    return config;
  },
};
export default nextConfig;
