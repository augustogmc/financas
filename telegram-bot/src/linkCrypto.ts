// Cifra do refresh token do Supabase para o vínculo do bot (AES-256-GCM).
// A chave é derivada de BOT_LINK_SECRET com SHA-256 — o segredo em si
// nunca é usado direto como chave e nunca é impresso. O valor cifrado
// (base64 de iv + authTag + ciphertext) vai para env, nunca para o git.
// O refresh token em claro só existe em memória: no script `npm run link`
// (na hora de cifrar) e no bot em runtime (na hora de decifrar).
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

function keyFromSecret(secret: string): Buffer {
  return createHash("sha256").update(secret).digest();
}

export function encryptRefreshToken(secret: string, refreshToken: string): string {
  const key = keyFromSecret(secret);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(refreshToken, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ciphertext]).toString("base64");
}

export function decryptRefreshToken(secret: string, encrypted: string): string {
  const key = keyFromSecret(secret);
  const buf = Buffer.from(encrypted, "base64");
  if (buf.length < 29) throw new Error("Valor cifrado inválido.");
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const ciphertext = buf.subarray(28);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}
