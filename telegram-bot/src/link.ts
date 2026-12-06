// Script de vínculo do bot com o usuário do app: `npm run link`.
// Faz login no Supabase Auth com e-mail/senha digitados no terminal,
// obtém o refresh token da sessão e o grava CIFRADO em .env.link.
// O refresh token NUNCA é impresso em claro e nunca vai para o git.
// Depois, copie a linha gerada para o .env do bot:
//   TELEGRAM_LINKED_REFRESH_TOKEN_ENC=<valor cifrado>
// O bot decifra em runtime com BOT_LINK_SECRET e renova o JWT a cada
// operação; o JWT nunca é guardado em disco.
// Rode num terminal privado. Se trocar BOT_LINK_SECRET, refaça o vínculo.
import { createInterface } from "node:readline";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";
import { encryptRefreshToken } from "./linkCrypto.js";

function loadEnvFile(path: string): void {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  }
}
loadEnvFile(".env");

function prompt(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(question, (a) => { rl.close(); resolve(a.trim()); }));
}

// Lê a senha sem ecoar no terminal (modo raw, sem armazenar a senha).
function promptHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    process.stdout.write(question);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    let value = "";
    const onData = (chunk: Buffer) => {
      const ch = chunk.toString("utf8");
      if (ch === "\n" || ch === "\r") {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener("data", onData);
        process.stdout.write("\n");
        resolve(value);
      } else if (ch === "\u0003") {
        process.exit(1);
      } else if (ch === "\u007f") {
        value = value.slice(0, -1);
      } else {
        value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

async function main(): Promise<void> {
  const supabaseUrl = process.env.SUPABASE_URL;
  const anonKey = process.env.SUPABASE_ANON_KEY;
  const secret = process.env.BOT_LINK_SECRET;
  if (!supabaseUrl || !anonKey) {
    console.error("Defina SUPABASE_URL e SUPABASE_ANON_KEY no .env do bot.");
    process.exit(1);
  }
  if (!secret || secret.length < 16 || secret.includes("TROQUE")) {
    console.error("Defina BOT_LINK_SECRET no .env: um segredo longo e aleatório (mín. 16 caracteres).");
    process.exit(1);
  }

  const email = process.env.SUPABASE_EMAIL ?? (await prompt("E-mail do app (Supabase Auth): "));
  const password = process.env.SUPABASE_PASSWORD ?? (await promptHidden("Senha do app: "));
  if (!email || !password) {
    console.error("E-mail e senha são obrigatórios.");
    process.exit(1);
  }

  const client = createClient(supabaseUrl, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await client.auth.signInWithPassword({ email, password });
  if (error || !data.session?.refresh_token) {
    console.error("Login falhou:", error?.message ?? "sem sessão.");
    process.exit(1);
  }
  // O refresh token só existe nesta variável, em memória, até ser cifrado.
  const encrypted = encryptRefreshToken(secret, data.session.refresh_token);
  writeFileSync(".env.link", `TELEGRAM_LINKED_REFRESH_TOKEN_ENC=${encrypted}\n`);
  console.log("Vínculo salvo em telegram-bot/.env.link.");
  console.log("Copie a linha TELEGRAM_LINKED_REFRESH_TOKEN_ENC para o .env do bot.");
  console.log("O token não foi exibido e não vai para o git (.env.link está no .gitignore).");
}

main().catch((err) => {
  console.error("Erro no vínculo:", err instanceof Error ? err.message : err);
  process.exit(1);
});
