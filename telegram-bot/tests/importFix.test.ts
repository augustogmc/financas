// Testes da correção do que falta na importação (v1.6.3) — puro, sem IA/rede.
// Roda com: npm test
import test from "node:test";
import assert from "node:assert/strict";
import {
  applyFix,
  buildCategoryKeyboard,
  buildImportKeyboard,
  buildTypeKeyboard,
  missingFixes,
  txNeedsCategory,
  txNeedsType,
} from "../src/importFix.js";
import type { ParsedExpense } from "../src/parse.js";

const base: ParsedExpense[] = [
  { type: "despesa", description: "Mercado", amount: 45.9, category: "Alimentação", date: "2026-12-06" },
  { type: "despesa", description: "Pix sem tipo", amount: 99, category: "Alimentação", date: "2026-12-06", needsType: true },
  { type: "despesa", description: "Sem categoria", amount: 20, category: "Diversos", date: "2026-12-06", needsCategory: true },
  { type: "receita", description: "Salário", amount: 3500, category: "Salário", date: "2026-12-08" },
];

test("missingFixes lista tipo e categoria com o índice", () => {
  const missing = missingFixes(base);
  assert.equal(missing.length, 2);
  assert.deepEqual(missing[0], { index: 1, kinds: ["type"] });
  assert.deepEqual(missing[1], { index: 2, kinds: ["category"] });
  assert.equal(missingFixes([base[0], base[3]]).length, 0);
});

test("txNeedsCategory: flag, 'Outros' sem flag e escolha explícita", () => {
  assert.equal(txNeedsCategory(base[2]), true);
  assert.equal(txNeedsCategory({ ...base[0], category: "Outros" }), true);
  assert.equal(txNeedsCategory({ ...base[0], category: "Diversos" }), true);
  assert.equal(txNeedsCategory({ ...base[0], category: "Outros", needsCategory: false }), false);
  assert.equal(txNeedsType(base[1]), true);
  assert.equal(txNeedsType(base[0]), false);
});

test("applyFix define a categoria e limpa a flag (inclusive manter Diversos)", () => {
  const fixed = applyFix(base, 2, { kind: "category", category: "Moradia" });
  assert.ok(fixed);
  assert.equal(fixed[2].category, "Moradia");
  assert.equal(fixed[2].needsCategory, false);
  assert.equal(base[2].category, "Diversos"); // não muta a original
  const keep = applyFix(base, 2, { kind: "category", category: "Diversos" });
  assert.ok(keep);
  assert.equal(keep[2].needsCategory, false);
});

test("applyFix define o tipo e revalida a categoria", () => {
  // "Alimentação" não é categoria de receita: vira "Outros" com flag.
  const fixed = applyFix(base, 1, { kind: "type", type: "receita" });
  assert.ok(fixed);
  assert.equal(fixed[1].type, "receita");
  assert.equal(fixed[1].needsType, false);
  assert.equal(fixed[1].category, "Outros");
  assert.equal(fixed[1].needsCategory, true);
  // Categoria válida para o novo tipo é mantida.
  const tx = [{ type: "despesa" as const, description: "X", amount: 10, category: "Outros", date: "2026-12-06", needsType: true, needsCategory: false }];
  const fixed2 = applyFix(tx, 0, { kind: "type", type: "receita" });
  assert.ok(fixed2);
  assert.equal(fixed2[0].category, "Outros");
  assert.equal(fixed2[0].needsCategory, false);
});

test("applyFix recusa índice inválido e categoria inválida para o tipo", () => {
  assert.equal(applyFix(base, 99, { kind: "category", category: "Mercado" }), null);
  assert.equal(applyFix(base, -1, { kind: "type", type: "receita" }), null);
  assert.equal(applyFix(base, 0, { kind: "category", category: "Salário" }), null);
  assert.equal(applyFix(base, 0, { kind: "category", category: "NãoExiste" }), null);
});

test("buildImportKeyboard: sem [Importar tudo] enquanto falta informação", () => {
  const kb = buildImportKeyboard(base);
  const flat = kb.flat();
  assert.ok(flat.some((b) => b.callback_data === "imp_fix:type:1"));
  assert.ok(flat.some((b) => b.callback_data === "imp_fix:cat:2"));
  assert.ok(!flat.some((b) => b.callback_data === "import_confirm"));
  assert.ok(flat.some((b) => b.callback_data === "import_cancel"));
  const clean = buildImportKeyboard([base[0], base[3]]);
  const flatClean = clean.flat();
  assert.ok(flatClean.some((b) => b.callback_data === "import_confirm"));
  assert.ok(flatClean.some((b) => b.callback_data === "import_cancel"));
  assert.ok(!flatClean.some((b) => b.callback_data.startsWith("imp_fix:")));
});

test("buildCategoryKeyboard lista as categorias do tipo com voltar", () => {
  const kb = buildCategoryKeyboard(2, "despesa");
  const flat = kb.flat();
  assert.ok(flat.some((b) => b.text === "Alimentação" && b.callback_data === "imp_fix:setcat:2:Alimentação"));
  assert.ok(flat.some((b) => b.text === "Diversos" && b.callback_data === "imp_fix:setcat:2:Diversos"));
  assert.ok(!flat.some((b) => b.text === "Salário"));
  assert.ok(flat.some((b) => b.callback_data === "imp_fix:back"));
  const income = buildCategoryKeyboard(0, "receita").flat();
  assert.ok(income.some((b) => b.text === "Salário"));
  assert.ok(!income.some((b) => b.text === "Alimentação"));
});

test("buildTypeKeyboard oferece receita e despesa com voltar", () => {
  const flat = buildTypeKeyboard(1).flat();
  assert.ok(flat.some((b) => b.callback_data === "imp_fix:settype:1:receita"));
  assert.ok(flat.some((b) => b.callback_data === "imp_fix:settype:1:despesa"));
  assert.ok(flat.some((b) => b.callback_data === "imp_fix:back"));
});
