// Exportação CSV do mês (v1.24.0, inspiração Visor: exportação de
// lançamentos). Puro e testável — não depende de Telegram, Gemini ou
// rede. O mesmo CSV no app (download) e no bot (arquivo no chat).
// Formato brasileiro: separador `;`, decimal com vírgula, UTF-8 com
// BOM para o Excel não quebrar os acentos.

export interface CsvExportTx {
  type: string;
  amount: number;
  category: string;
  description: string;
  /** "YYYY-MM-DD". */
  date: string;
}

const CSV_HEADER = "data;descricao;categoria;tipo;valor";

/** "financas-2026-12.csv" (mês fora do formato vira "financas.csv"). */
export function csvFileName(month: string): string {
  return /^\d{4}-\d{2}$/.test(month) ? `financas-${month}.csv` : "financas.csv";
}

/** 300 -> "300,00"; 99.9 -> "99,90". Valor sempre positivo. */
export function formatCsvAmount(amount: number): string {
  return Math.abs(Number(amount)).toFixed(2).replace(".", ",");
}

/** Campo entre aspas (com `"` dobradas) quando contém `;`, `"` ou
 * quebra de linha — senão vai como está. */
export function escapeCsvField(value: string): string {
  if (/[;"\r\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

function csvRow(t: CsvExportTx): string {
  return [
    t.date,
    escapeCsvField(t.description),
    escapeCsvField(t.category),
    t.type,
    formatCsvAmount(t.amount),
  ].join(";");
}

/**
 * Lançamentos -> CSV com BOM. Linhas ordenadas por data (descrição
 * como desempate); mês vazio vira só o cabeçalho.
 */
export function transactionsToCsv(transactions: CsvExportTx[]): string {
  const rows = [...transactions].sort((a, b) =>
    a.date === b.date
      ? a.description.localeCompare(b.description, "pt-BR")
      : a.date < b.date
        ? -1
        : 1
  );
  return `\uFEFF${[CSV_HEADER, ...rows.map(csvRow)].join("\n")}`;
}
