// Testes da exportação CSV do mês (v1.24.0). Tudo puro e
// determinístico: nenhum teste chama IA, Telegram ou rede.
// Roda com: npm test
import assert from "node:assert/strict";
import test from "node:test";
import {
  csvFileName,
  escapeCsvField,
  formatCsvAmount,
  transactionsToCsv,
  type CsvExportTx,
} from "../src/csvExport.js";

function tx(partial: Partial<CsvExportTx> = {}): CsvExportTx {
  return {
    type: "despesa",
    amount: 300,
    category: "Alimentação",
    description: "Mercado teste",
    date: "2026-12-09",
    ...partial,
  };
}

const BOM = "\uFEFF";

test("(a) cabeçalho e linhas no formato brasileiro", () => {
  const csv = transactionsToCsv([
    tx({ description: "Mercado teste", amount: 300, category: "Alimentação", date: "2026-12-09" }),
    tx({ type: "receita", amount: 500, category: "Freelance", description: "Freela teste", date: "2026-12-09" }),
  ]);
  assert.equal(
    csv,
    BOM +
      "data;descricao;categoria;tipo;valor\n" +
      "2026-12-09;Freela teste;Freelance;receita;500,00\n" +
      "2026-12-09;Mercado teste;Alimentação;despesa;300,00"
  );
});

test("(b) decimal com vírgula e 2 casas", () => {
  assert.equal(formatCsvAmount(300), "300,00");
  assert.equal(formatCsvAmount(99.9), "99,90");
  assert.equal(formatCsvAmount(0.1), "0,10");
  assert.equal(formatCsvAmount(-45.5), "45,50");
});

test("(c) descrição com `;` e aspas é escapada", () => {
  assert.equal(escapeCsvField("Mercado; feira"), '"Mercado; feira"');
  assert.equal(escapeCsvField('Comprou "pão"'), '"Comprou ""pão"""');
  assert.equal(escapeCsvField("Mercado\nfeira"), '"Mercado\nfeira"');
  assert.equal(escapeCsvField("Mercado simples"), "Mercado simples");
  const csv = transactionsToCsv([tx({ description: 'Mercado; "feira"', amount: 10 })]);
  assert.equal(
    csv,
    BOM + 'data;descricao;categoria;tipo;valor\n2026-12-09;"Mercado; ""feira""";Alimentação;despesa;10,00'
  );
});

test("(d) mês vazio vira só o cabeçalho", () => {
  assert.equal(transactionsToCsv([]), BOM + "data;descricao;categoria;tipo;valor");
});

test("(e) linhas ordenadas por data, descrição como desempate", () => {
  const csv = transactionsToCsv([
    tx({ description: "Zebra", date: "2026-12-10" }),
    tx({ description: "Abacate", date: "2026-12-09" }),
    tx({ description: "Banana", date: "2026-12-09" }),
    tx({ description: "Antigo", date: "2026-12-01" }),
  ]);
  assert.equal(
    csv,
    BOM +
      "data;descricao;categoria;tipo;valor\n" +
      "2026-12-01;Antigo;Alimentação;despesa;300,00\n" +
      "2026-12-09;Abacate;Alimentação;despesa;300,00\n" +
      "2026-12-09;Banana;Alimentação;despesa;300,00\n" +
      "2026-12-10;Zebra;Alimentação;despesa;300,00"
  );
});

test("(f) nome do arquivo", () => {
  assert.equal(csvFileName("2026-12"), "financas-2026-12.csv");
  assert.equal(csvFileName("2027-01"), "financas-2027-01.csv");
  assert.equal(csvFileName("dezembro"), "financas.csv");
  assert.equal(csvFileName(""), "financas.csv");
});
