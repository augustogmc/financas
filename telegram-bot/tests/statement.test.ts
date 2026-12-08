// Testes do extrato (v1.6) — parse local, dedupe e resumo. Sem IA, sem rede.
// Roda com: npm test
import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyTextMessage,
  csvToLines,
  dedupeCandidates,
  detectDocumentKind,
  formatImportSummary,
  formatImportSummaryDetailed,
  looksLikeStatement,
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
      { type: "despesa", description: "Mercado", amount: 45.9, category: "Alimentação", date: "2026-12-06" },
      { type: "receita", description: "Salário", amount: 3500, category: "Salário", date: "2026-12-08" },
      { type: "despesa", description: "Sem valor", amount: 0, category: "Outros", date: "2026-12-08" },
    ],
  });
  assert.ok("transactions" in r);
  assert.equal(r.transactions.length, 2);
  assert.equal(r.transactions[0].description, "Mercado");
  assert.equal(r.discarded, 1);
});

test("parseStatementJson sem lançamentos devolve lista vazia (não erro)", () => {
  const r = parseStatementJson({ transactions: [] });
  assert.ok("transactions" in r);
  assert.equal(r.transactions.length, 0);
  assert.equal(r.discarded, 0);
});

test("parseStatementJson marca o que falta: tipo e categoria", () => {
  const r = parseStatementJson({
    transactions: [
      { description: "Pix sem tipo", amount: 99, category: "Alimentação", date: "2026-12-06" },
      { type: "despesa", description: "Sem categoria", amount: 20, category: "QualquerCoisa", date: "2026-12-06" },
      { type: "despesa", description: "Outros explícito", amount: 10, category: "Outros", date: "2026-12-06" },
      { type: "despesa", description: "Ok", amount: 30, category: "Transporte", date: "2026-12-06" },
    ],
  });
  assert.ok("transactions" in r);
  assert.equal(r.transactions.length, 4);
  assert.equal(r.discarded, 0);
  assert.equal(r.transactions[0].needsType, true);
  assert.equal(r.transactions[0].needsCategory, undefined);
  assert.equal(r.transactions[1].needsCategory, true);
  assert.equal(r.transactions[1].category, "Diversos");
  assert.equal(r.transactions[2].needsCategory, true);
  assert.equal(r.transactions[3].needsCategory, undefined);
  assert.equal(r.transactions[3].needsType, undefined);
});

test("dedupeCandidates separa novos de duplicados", () => {
  const existing = [{ date: "2026-12-06", amount: 45.9, description: "Supermercado Exemplo" }];
  const candidates = [
    { type: "despesa" as const, description: "Supermercado Exemplo", amount: 45.9, category: "Alimentação", date: "2026-12-06" },
    { type: "despesa" as const, description: "supermercado  exemplo", amount: 45.9, category: "Alimentação", date: "2026-12-06" },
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
    { type: "despesa" as const, description: "Mercado", amount: 45.9, category: "Alimentação", date: "2026-12-06" },
  ];
  const s = formatImportSummary(tx).replace(/ /g, " "); // Intl usa espaço inquebrável após R$
  assert.ok(s.includes("2 lançamento(s)"));
  assert.ok(s.includes("R$ 3.500,00"));
  assert.ok(s.includes("R$ 45,90"));
  assert.ok(s.includes("Mercado"));
});

// --- Detector de extrato colado como texto (v1.6.1) -------------------------
// Amostra no formato do extrato real (dados FICTÍCIOS, mesma estrutura:
// CSV "data,valor,uuid,descrição", com conta, CNPJ e nomes de banco).
const PASTED_STATEMENT = [
  "Agência: 1 Conta: 12345678-9",
  "04/12/2026,-300.00,aaaaaaaa-1111-2222-3333-444444444444,Aplicação RDB",
  "04/12/2026,-233.73,bbbbbbbb-1111-2222-3333-444444444444,Transferência enviada pelo Pix - ENERGIA EXEMPLO - 12.345.678/0001-90 - BCO EXEMPLO S.A. (0001)",
  "04/12/2026,-99.00,cccccccc-1111-2222-3333-444444444444,Transferência enviada pelo Pix - LOJA EXEMPLO - 98.765.432/0001-10 - CAIXA EXEMPLO (0104)",
  "05/12/2026,60.00,dddddddd-1111-2222-3333-444444444444,Transferência Recebida - Fulana de Tal - NU PAGAMENTOS - IP (0260)",
].join("\n");

test("looksLikeStatement detecta extrato CSV colado", () => {
  assert.equal(looksLikeStatement(PASTED_STATEMENT), true);
});

test("looksLikeStatement detecta lista simples com data e valor (3 linhas)", () => {
  const text = ["04/12,-300,00,Transferência Pix", "05/12,-99,90,Aplicação RDB", "06/12,60,00,Transferência Recebida"].join("\n");
  assert.equal(looksLikeStatement(text), true);
});

test("looksLikeStatement aceita data ISO e valor sem sinal", () => {
  const text = ["2026-12-04 300.00 Aplicação", "2026-12-05 99.00 Pix enviado", "2026-12-06 60.00 Pix recebido"].join("\n");
  assert.equal(looksLikeStatement(text), true);
});

test("looksLikeStatement recusa gastos normais", () => {
  assert.equal(looksLikeStatement("gastei 45 no mercado"), false);
  assert.equal(looksLikeStatement("recebi 200 de freelance"), false);
  assert.equal(looksLikeStatement("almoço 30"), false);
  assert.equal(looksLikeStatement("gastei 45,90 no mercado ontem"), false);
});

test("looksLikeStatement recusa menos de 3 linhas com data e valor", () => {
  assert.equal(looksLikeStatement("04/12/2026,-300.00,aaaaaaaa-1111-2222-3333-444444444444,Aplicação RDB"), false);
  const two = [
    "04/12/2026,-300.00,aaaaaaaa-1111-2222-3333-444444444444,Aplicação RDB",
    "05/12/2026,60.00,dddddddd-1111-2222-3333-444444444444,Transferência Recebida",
  ].join("\n");
  assert.equal(looksLikeStatement(two), false);
});

test("looksLikeStatement recusa listas sem data ou sem valor", () => {
  assert.equal(looksLikeStatement("mercado 45,90\nuber 22,50\nfarmácia 30,00"), false);
  assert.equal(looksLikeStatement("05/12 mercado\n06/12 uber\n07/12 farmácia"), false);
  assert.equal(looksLikeStatement(""), false);
});

test("classifyTextMessage roteia extrato e gasto único", () => {
  assert.equal(classifyTextMessage(PASTED_STATEMENT), "statement");
  assert.equal(classifyTextMessage("gastei 45 no mercado"), "expense");
});

// --- Foto de extrato (v1.6.3) -------------------------------------------------
// O OCR devolve o texto da foto sem a estrutura CSV: linhas soltas com
// data + valor + descrição. A classificação é a mesma do texto colado.
const PHOTO_STATEMENT_OCR = [
  "EXTRATO CONTA CORRENTE",
  "04/12/2026 -300,00 Transferência enviada Pix",
  "04/12/2026 -233,73 Pagamento energia",
  "05/12/2026 60,00 Transferência recebida",
].join("\n");

const RECEIPT_OCR = [
  "MERCADO EXEMPLO",
  "Arroz 5kg 22,90",
  "Feijão 1kg 8,50",
  "TOTAL R$ 45,90",
  "05/12/2026",
].join("\n");

test("classifyTextMessage: foto de extrato (texto do OCR) vai para importação", () => {
  assert.equal(classifyTextMessage(PHOTO_STATEMENT_OCR), "statement");
});

test("classifyTextMessage: foto de cupom (texto do OCR) continua gasto único", () => {
  assert.equal(classifyTextMessage(RECEIPT_OCR), "expense");
});

// --- Resumo detalhado (v1.6.3) ------------------------------------------------
test("formatImportSummaryDetailed mostra descartados e falta de informação", () => {
  const tx = [
    { type: "despesa" as const, description: "Mercado", amount: 45.9, category: "Alimentação", date: "2026-12-06" },
    { type: "despesa" as const, description: "Pix sem tipo", amount: 99, category: "Alimentação", date: "2026-12-06", needsType: true },
    { type: "despesa" as const, description: "Sem categoria", amount: 20, category: "Diversos", date: "2026-12-06", needsCategory: true },
  ];
  const s = formatImportSummaryDetailed(tx, 2).replace(/ /g, " ");
  assert.ok(s.includes("3 lançamento(s)"));
  assert.ok(s.includes("2 lançamento(s) não puderam ser lidos"));
  assert.ok(s.includes("Falta informação"));
  assert.ok(s.includes("falta o tipo"));
  assert.ok(s.includes("falta a categoria"));
});
