// Testes da anonimização (v1.6) — sem Telegram, sem Gemini, sem rede.
// Roda com: npm test
import test from "node:test";
import assert from "node:assert/strict";
import {
  anonymizeText,
  buildExpenseContents,
  collectKnownIdentifiers,
  maskKnownIdentifiers,
  maskText,
} from "../src/anonymize.js";

// --- CPF / CNPJ ------------------------------------------------------------
test("CPF com pontuação é mascarado", () => {
  assert.equal(maskText("meu CPF é 123.456.789-09"), "meu CPF é [CPF]");
});

test("CPF sem pontuação é mascarado", () => {
  assert.equal(maskText("cpf 12345678909"), "cpf [CPF]");
});

test("CNPJ com e sem pontuação é mascarado", () => {
  assert.equal(maskText("CNPJ 12.345.678/0001-90"), "CNPJ [CNPJ]");
  assert.equal(maskText("cnpj 12345678000190"), "cnpj [CNPJ]");
});

// --- Cartão / conta / agência ----------------------------------------------
test("número de cartão em grupos é mascarado", () => {
  assert.equal(maskText("cartão 4111 1111 1111 1111"), "cartão [CARTÃO]");
  assert.equal(maskText("cartão 4111111111111111"), "cartão [CARTÃO]");
});

test("agência e conta são mascaradas", () => {
  assert.equal(maskText("agência 1234 conta 56789-0"), "[AGÊNCIA] [CONTA]");
  assert.equal(maskText("Ag 1234 Cc 56789-0"), "[AGÊNCIA] [CONTA]");
});

// --- Telefone / e-mail / CEP / PIX / RG ------------------------------------
test("telefone BR é mascarado", () => {
  assert.equal(maskText("me liga no (11) 98765-4321"), "me liga no [TELEFONE]");
  assert.equal(maskText("tel +55 11 98765-4321"), "tel [TELEFONE]");
  assert.equal(maskText("fixo 1134567890"), "fixo [TELEFONE]");
  // 11 dígitos corridos são indistinguíveis de CPF por regex: o rótulo
  // é [CPF], mas o número é mascarado do mesmo jeito.
  assert.equal(maskText("zap 11987654321"), "zap [CPF]");
});

test("e-mail é mascarado", () => {
  assert.equal(maskText("manda para augustogmc@hotmail.com"), "manda para [E-MAIL]");
});

test("CEP é mascarado", () => {
  assert.equal(maskText("CEP 01310-100"), "CEP [CEP]");
});

test("chave PIX UUID é mascarada", () => {
  assert.equal(
    maskText("pix para 123e4567-e89b-12d3-a456-426614174000"),
    "pix para [PIX]"
  );
});

test("RG com pontuação é mascarado", () => {
  assert.equal(maskText("RG 12.345.678-9"), "RG [RG]");
});

// --- Valores de gasto sobrevivem --------------------------------------------
test("valores e datas de gasto NÃO são mascarados", () => {
  assert.equal(maskText("gastei 45 no mercado"), "gastei 45 no mercado");
  assert.equal(maskText("recebi 3.500,00 de salário"), "recebi 3.500,00 de salário");
  assert.equal(maskText("paguei 1.250,50 no aluguel"), "paguei 1.250,50 no aluguel");
  assert.equal(maskText("05/12/2026 mercado 45,90"), "05/12/2026 mercado 45,90");
  assert.equal(maskText("gastei R$ 22,50 no uber"), "gastei R$ 22,50 no uber");
});

// --- Identificadores conhecidos ---------------------------------------------
test("identificadores conhecidos são removidos (e-mail e parte local)", () => {
  const ids = collectKnownIdentifiers(["augustogmc@hotmail.com", "Maria@exemplo.com"]);
  assert.ok(ids.includes("augustogmc@hotmail.com"));
  assert.ok(ids.includes("augustogmc"));
  assert.equal(
    maskKnownIdentifiers("o augustogmc pagou, fale com AUGUSTOGMC@hotmail.com", ids),
    "o [IDENTIFICADOR] pagou, fale com [IDENTIFICADOR]"
  );
});

test("identificadores curtos demais não mascaram palavras comuns", () => {
  assert.equal(maskKnownIdentifiers("o ana foi ao mercado", ["ana"]), "o ana foi ao mercado");
});

test("anonymizeText combina padrões e identificadores", () => {
  const out = anonymizeText("gastei 45 no mercado, meu cpf 123.456.789-09, sou augustogmc", [
    "augustogmc",
  ]);
  assert.equal(out, "gastei 45 no mercado, meu cpf [CPF], sou [IDENTIFICADOR]");
});

// --- O que vai para a IA -----------------------------------------------------
test("buildExpenseContents só tem texto mascarado, nunca imagem/áudio", () => {
  const contents = buildExpenseContents("PROMPT", "gastei 45 no mercado");
  assert.equal(contents.length, 1);
  assert.equal(contents[0].text, "PROMPT\nMensagem: gastei 45 no mercado");
  assert.equal(contents[0].inlineData, undefined);
  const raw = JSON.stringify(contents);
  assert.ok(!raw.includes("base64"));
  assert.ok(!raw.includes("image/jpeg"));
  assert.ok(!raw.includes("audio/ogg"));
});

test("buildExpenseContents sem texto não inventa mensagem", () => {
  const contents = buildExpenseContents("PROMPT");
  assert.equal(contents.length, 1);
  assert.equal(contents[0].text, "PROMPT");
});
