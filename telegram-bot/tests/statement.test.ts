// Testes do extrato (v1.6) — parse local, dedupe e resumo. Sem IA, sem rede.
// Roda com: npm test
import test from "node:test";
import assert from "node:assert/strict";
import {
  csvToLines,
  dedupeCandidates,
  detectDocumentKind,
  formatImportSummary,
  normalizeDate,
  ofxToLines,
  parseStatementAmount,
} from "../src/statement.js";
import { parseStatementJson } from "../src/parse.js";

test("detectDocumentKind por extensão e mime", () => {
  assert.equal(detectDocumentKind("extrato.pdf", "application/pdf"), "pdf");
  assert.equal(detectDocumentKind("extrato.csv", "text/csv"), "csv");
  assert.equal(detectDocumentKind("extrato.ofx", ""), "ofx");
  assert.equal(detectDocumentKind("notas.txt", "text/plain"), "txt");
  assert.equal(detectDocumentKind("foto.jpg", "image/jpeg"), null);
});

test("normalizeDate aceita BR, ISO e compacta", () => {
  assert.equal(normalizeDate("05/12/2026"), "2026-12-05");
  assert.equal(normalizeDate("2026-12-05"), "2026-12-05");
  assert.equal(normalizeDate("20261205"), "2026-12-05");
  assert.equal(normalizeDate("31/02/2026"), null);
  assert.equal(normalizeDate("amanhã"), null);
});

test("parseStatementAmount com sinal e formato BR", () => {
  assert.equal(parseStatementAmount("-45,90"), -45.9);
  assert.equal(parseStatementAmount("+ R$ 3.500,00"), 3500);
  assert.equal(parseStatementAmount("-1.234,56"), -1234.56);
  assert.equal(parseStatementAmount("45.90"), 45.9);
  assert.equal(parseStatementAmount("sem valor"), null);
  assert.equal(parseStatementAmount("0,00"), null);
});

test("csvToLines ignora cabeçalho e normaliza linhas", () => {
  const csv = [
    "Data;Descrição;Valor",
    "05/12/2026;Supermercado Exemplo;-45,90",
    "08/12/2026;Salário;3500,00",
    "sem data nem valor aqui",
  ].join("\n");
  const lines = csvToLines(csv);
  assert.equal(lines.length, 2);
  assert.equal(lines[0], "2026-12-05 | Supermercado Exemplo | -45.90");
  assert.equal(lines[1], "2026-12-08 | Salário | 3500.00");
});

test("ofxToLines extrai blocos STMTTRN", () => {
  const ofx = [
    "<OFX>",
    "<BANKTRANLIST>",
    "<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261206<TRNAMT>-45.90<NAME>SUPERMERCADO EXEMPLO",
    "<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20261208<TRNAMT>3500.00<NAME>SALARIO<MEMO>EMPRESA XYZ",
    "</BANKTRANLIST>",
  ].join("\n");
  const lines = ofxToLines(ofx);
  assert.equal(lines.length, 2);
  assert.equal(lines[0], "2026-12-06 | SUPERMERCADO EXEMPLO | -45.90");
  assert.equal(lines[1], "2026-12-08 | SALARIO EMPRESA XYZ | 3500.00");
});

test("parseStatementJson valida a lista e descarta itens inválidos", () => {
  const r = parseStatementJson({
    transactions: [
      { type: "despesa", description: "Mercado", amount: 45.9, category: "Mercado", date: "2026-12-06" },
      { type: "receita", description: "Salário", amount: 3500, category: "Salário", date: "2026-12-08" },
      { type: "despesa", description: "Sem valor", amount: 0, category: "Outros", date: "2026-12-08" },
    ],
  });
  assert.ok("transactions" in r);
  assert.equal(r.transactions.length, 2);
  assert.equal(r.transactions[0].description, "Mercado");
});

test("parseStatementJson sem lançamentos devolve erro legível", () => {
  const r = parseStatementJson({ transactions: [] });
  assert.ok("error" in r);
});

test("dedupeCandidates separa novos de duplicados", () => {
  const existing = [{ date: "2026-12-06", amount: 45.9, description: "Supermercado Exemplo" }];
  const candidates = [
    { type: "despesa" as const, description: "Supermercado Exemplo", amount: 45.9, category: "Mercado", date: "2026-12-06" },
    { type: "despesa" as const, description: "supermercado  exemplo", amount: 45.9, category: "Mercado", date: "2026-12-06" },
    { type: "despesa" as const, description: "Uber", amount: 22.5, category: "Transporte", date: "2026-12-07" },
  ];
  const { unique, duplicates } = dedupeCandidates(candidates, existing);
  assert.equal(unique.length, 1);
  assert.equal(unique[0].description, "Uber");
  assert.equal(duplicates.length, 2);
});

test("formatImportSummary mostra totais e limita a lista", () => {
  const tx = [
    { type: "receita" as const, description: "Salário", amount: 3500, category: "Salário", date: "2026-12-08" },
    { type: "despesa" as const, description: "Mercado", amount: 45.9, category: "Mercado", date: "2026-12-06" },
  ];
  const s = formatImportSummary(tx).replace(/ /g, " "); // Intl usa espaço inquebrável após R$
  assert.ok(s.includes("2 lançamento(s)"));
  assert.ok(s.includes("R$ 3.500,00"));
  assert.ok(s.includes("R$ 45,90"));
  assert.ok(s.includes("Mercado"));
});
