// OCR local de fotos de cupons/notas (v1.6).
// A foto NUNCA vai para o Gemini: o texto é lido aqui, no servidor,
// com tesseract.js, e só o texto MASCARADO segue para a IA.
//
// LIMITES HONESTOS (medidos em 2026-12-07):
// - A leitura em si é rápida e boa (~1s num cupom limpo, texto fiel).
// - O problema é a PRIMEIRA carga: o tesseract baixa os dados de idioma
//   (por+eng, ~7,6 MB) na primeira vez — levou 203s na rede lenta do
//   ambiente de testes. Depois de baixado, o cache em /tmp faz a carga
//   levar < 1s.
// - Na Vercel (serverless, maxDuration 60s), a primeira carga pode
//   estourar o tempo. Por isso ocrImage tem timeout rígido: se o worker
//   não ficar pronto a tempo, devolve OcrUnavailable e o bot pede para
//   enviar o gasto como texto, em vez de travar ou mandar a foto para a IA.
// - Os dados de idioma são arquivos de MODELO (não dados do usuário) e
//   ficam em /tmp (efêmero, some com a instância). Nenhum byte da foto
//   do usuário é gravado em disco: o buffer vive só em memória e é
//   descartado quando a função retorna.
import type { Worker as TesseractWorker } from "tesseract.js";

export class OcrUnavailable extends Error {
  constructor(message = "OCR indisponível no momento.") {
    super(message);
    this.name = "OcrUnavailable";
  }
}

/** Tempo máximo para subir o worker + ler a imagem (padrão 30s). */
export const OCR_TIMEOUT_MS = 30_000;

/** Onde o tesseract guarda os dados de idioma baixados (só /tmp é gravável na Vercel). */
const CACHE_PATH = "/tmp/tessdata";

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new OcrUnavailable(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * Lê o texto de uma imagem (Buffer em memória). Devolve o texto cru —
 * quem chama MASCAREA o texto (maskText) antes de mandar para a IA.
 * Lança OcrUnavailable quando o worker não sobe a tempo ou a leitura falha.
 */
export async function ocrImage(image: Buffer, timeoutMs: number = OCR_TIMEOUT_MS): Promise<string> {
  let worker: TesseractWorker | null = null;
  try {
    const { createWorker } = (await import("tesseract.js")) as typeof import("tesseract.js");
    worker = await withTimeout(
      createWorker("por+eng", undefined, { cachePath: CACHE_PATH }),
      timeoutMs,
      "OCR demorou demais para iniciar."
    );
    const { data } = await withTimeout(
      worker.recognize(image),
      timeoutMs,
      "OCR demorou demais para ler a imagem."
    );
    return data.text ?? "";
  } catch (err) {
    if (err instanceof OcrUnavailable) throw err;
    throw new OcrUnavailable(err instanceof Error ? `OCR falhou: ${err.message}` : "OCR falhou.");
  } finally {
    if (worker) await worker.terminate().catch(() => undefined);
  }
}
