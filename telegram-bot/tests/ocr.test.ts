// Teste do OCR local (v1.6) — roda o tesseract.js de verdade na imagem
// de teste (cupom gerado, sem dados reais).
// Na primeira execução baixa os dados de idioma (por+eng, ~7,6 MB) para
// /tmp/tessdata; nas seguintes usa o cache e leva ~1s.
// Roda com: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ocrImage } from "../src/ocr.js";

const fixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "cupom.png");

test("OCR lê o cupom de teste (texto fiel, sem enviar nada à IA)", async () => {
  const text = await ocrImage(readFileSync(fixture));
  assert.match(text, /MERCADO EXEMPLO/);
  assert.match(text, /45,90/);
  assert.match(text, /ARROZ/);
});
