import { createClient } from "@supabase/supabase-js";

// Frontend: SOMENTE a chave anon (pública). O isolamento entre usuários é
// feito pelo RLS no Postgres, usando o JWT do usuário logado.
// NUNCA coloque a service_role key aqui — ela contorna o RLS.
const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

if (!url || !anonKey) {
  // Mensagem em build/dev quando as variáveis ainda não foram configuradas.
  // Em produção na Vercel, configure-as em Settings > Environment Variables.
  console.warn(
    "Supabase não configurado: defina NEXT_PUBLIC_SUPABASE_URL e NEXT_PUBLIC_SUPABASE_ANON_KEY."
  );
}

export const supabase = createClient(url ?? "https://placeholder.supabase.co", anonKey ?? "placeholder", {
  auth: { persistSession: true, autoRefreshToken: true },
});
