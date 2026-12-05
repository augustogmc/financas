/** @type {import('next').NextConfig} */
const nextConfig = {
  // Nada de segredo aqui: as únicas variáveis lidas no frontend são as
  // públicas NEXT_PUBLIC_SUPABASE_URL e NEXT_PUBLIC_SUPABASE_ANON_KEY.
  // A chave service_role NUNCA deve existir neste projeto.
  reactStrictMode: true,
};
export default nextConfig;
