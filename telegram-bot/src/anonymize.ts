// Anonimização antes da IA (v1.6).
// Tudo que vai para o Gemini passa por aqui primeiro. Funções puras e
// testáveis (tests/anonymize.test.ts) — não dependem de Telegram, Gemini,
// rede ou banco.
//
// O QUE É MASCARADO (por regex, em maskText):
// CPF, CNPJ, cartão, agência/conta, telefone BR, e-mail, CEP, chave PIX
// (UUID), RG. Os VALORES de gasto são preservados: "gastei 45 no mercado"
// continua "gastei 45 no mercado".
//
// O QUE NÃO É MASCARÁVEL POR REGEX (limite honesto, documentado no
// README): nomes soltos em texto livre ("paguei 50 pro João"). Não
// inventamos NER aqui. A defesa para isso é o prompt (que instrui o
// modelo a não repetir identificadores) e o fato de que a descrição
// salva é genérica.
//
// IMAGEM E ÁUDIO NUNCA VÃO PARA A IA: foto passa por OCR local
// (telegram-bot/src/ocr.ts) e só o texto mascarado segue; voz é
// transcrita pelo Gemini e o TEXTO transcrito é mascarado antes de
// qualquer outro uso da IA. Os buffers vivem só em memória durante o
// processamento e são descartados em seguida — nada é gravado em disco,
// Storage, banco ou logs.

export const MASK = {
  cpf: "[CPF]",
  cnpj: "[CNPJ]",
  card: "[CARTÃO]",
  account: "[CONTA]",
  agency: "[AGÊNCIA]",
  phone: "[TELEFONE]",
  email: "[E-MAIL]",
  cep: "[CEP]",
  pix: "[PIX]",
  rg: "[RG]",
  identifier: "[IDENTIFICADOR]",
} as const;

/** Escapa texto para uso literal dentro de RegExp. */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Mascara identificadores estruturados no texto. A ordem importa: os
 * padrões mais específicos primeiro (e-mail antes de telefone, CNPJ
 * antes de cartão) para um número não ser mascarado com o rótulo
 * errado. Datas (AAAA-MM-DD, DD/MM/AAAA) e valores (45, 3.500,00) não
 * casam com nenhum padrão e sobrevivem intactos.
 */
export function maskText(input: string): string {
  if (!input) return input;
  let text = input;

  // E-mail (antes de telefone: o telefone poderia casar com dígitos do e-mail).
  text = text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, MASK.email);

  // Chave PIX aleatória (UUID).
  text = text.replace(
    /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
    MASK.pix
  );

  // CPF com pontuação e sem pontuação (11 dígitos).
  text = text.replace(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, MASK.cpf);
  text = text.replace(/\b\d{11}\b/g, MASK.cpf);

  // CNPJ com pontuação e sem pontuação (14 dígitos).
  text = text.replace(/\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b/g, MASK.cnpj);
  text = text.replace(/\b\d{14}\b/g, MASK.cnpj);

  // RG com pontuação (xx.xxx.xxx-x): 9 dígitos, distinto do CPF.
  text = text.replace(/\b\d{2}\.\d{3}\.\d{3}-[\dXx]\b/g, MASK.rg);

  // CEP (xxxxx-xxx).
  text = text.replace(/\b\d{5}-\d{3}\b/g, MASK.cep);

  // Agência e conta bancária ("ag 1234", "agência: 1234-5", "conta
  // 56789-0", "cc 56789-0"). Antes do telefone/cartão, porque os
  // números de conta casariam com esses padrões.
  text = text.replace(/\bag(?:ência|encia)?\.?\s*:?\s*\d{3,5}(-\d)?\b/gi, MASK.agency);
  text = text.replace(/\bconta(?:\s+corrente)?\s*:?\s*\d{4,10}[-.]?\d?\b/gi, MASK.account);
  text = text.replace(/\bcc\.?\s*\d{4,10}[-.]?\d?\b/gi, MASK.account);

  // Telefone BR: DDD + 8/9 dígitos, com ou sem +55, parênteses e traço.
  // "11987654321", "(11) 98765-4321", "+55 11 98765-4321", "1134567890".
  // A ordem importa: o celular com DDD vem ANTES do cartão, senão os
  // dígitos do telefone com DDI somam 13 e viram [CARTÃO]; o fixo vem
  // DEPOIS do cartão, senão grupos de 4 dígitos do cartão viram telefone.
  text = text.replace(/\b\d{10}\b/g, MASK.phone);
  text = text.replace(
    /(?:\+55[\s-]?)?\(?\d{2}\)?[\s-]?9\d{4,5}[- ]?\d{4}/g,
    MASK.phone
  );

  // Cartão: 13 a 19 dígitos, podendo vir em grupos com espaço/traço.
  // Valores de gasto (até ~7 dígitos) e datas não chegam a 13 dígitos.
  text = text.replace(/\b(?:\d[ -]?){13,19}\b/g, MASK.card);

  // Telefone fixo formatado ("3456-7890", "3456 7890").
  text = text.replace(/\b\d{4,5}[- ]?\d{4}\b/g, MASK.phone);

  return text;
}

/**
 * Remove ocorrências literais de identificadores conhecidos (ex.:
 * e-mail do usuário e dos membros da casa, e as partes locais dos
 * e-mails, ex. "augustogmc"). Case-insensitive, do mais longo para o
 * mais curto, sem quebrar o resto do texto. Identificadores com menos
 * de 4 caracteres são ignorados (curtos demais: mascarariam palavras
 * comuns).
 */
export function maskKnownIdentifiers(text: string, identifiers: string[]): string {
  if (!text || !identifiers.length) return text;
  const unique = [...new Set(identifiers.map((s) => s.trim()).filter((s) => s.length >= 4))].sort(
    (a, b) => b.length - a.length
  );
  let out = text;
  for (const id of unique) {
    out = out.replace(new RegExp(escapeRegExp(id), "gi"), MASK.identifier);
  }
  return out;
}

/**
 * Extrai identificadores conhecidos a partir de e-mails: o e-mail
 * inteiro e a parte local ("augustogmc" de "augustogmc@hotmail.com").
 * A parte local costuma aparecer em descrições e nomes de arquivo.
 */
export function collectKnownIdentifiers(emails: string[]): string[] {
  const out: string[] = [];
  for (const email of emails) {
    const clean = email.trim();
    if (!clean) continue;
    out.push(clean);
    const local = clean.split("@")[0] ?? "";
    if (local.length >= 4) out.push(local);
  }
  return out;
}

/** Anonimização completa de um texto: padrões + identificadores conhecidos. */
export function anonymizeText(text: string, identifiers: string[] = []): string {
  return maskKnownIdentifiers(maskText(text), identifiers);
}

// --- O que vai para a IA ---------------------------------------------------
export interface ExpenseContents {
  text?: string;
  inlineData?: { mimeType: string; data: string };
}

/**
 * Monta o `contents` da chamada ao Gemini para extrair um gasto.
 * SÓ texto mascarado entra aqui — nunca bytes de imagem/áudio e nunca
 * texto cru. A foto é lida por OCR local antes; a voz é transcrita e o
 * texto transcrito é mascarado antes de chegar aqui.
 */
export function buildExpenseContents(prompt: string, maskedText?: string): ExpenseContents[] {
  const text = maskedText ? `${prompt}\nMensagem: ${maskedText}` : prompt;
  return [{ text }];
}
