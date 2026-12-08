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

/**
 * Cliente efêmero do Supabase: sessão só em memória, sem persistir e sem
 * auto-refresh. Serve para criar a sessão PRÓPRIA do bot no vínculo do
 * Telegram (v1.14.0): o bot não pode compartilhar a sessão do app, porque
 * o Supabase rotaciona o refresh token a cada renovação — quando o app
 * renovava a sessão, a cópia guardada do bot morria (e vice-versa).
 * O cliente é descartado depois do sign-in; NUNCA chame signOut() nele,
 * pois isso revogaria a sessão que acabou de ser entregue ao bot.
 */
export function createEphemeralClient() {
  const store = new Map<string, string>();
  return createClient(url ?? "https://placeholder.supabase.co", anonKey ?? "placeholder", {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
      storage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => { store.set(key, value); },
        removeItem: (key: string) => { store.delete(key); },
      },
    },
  });
}
