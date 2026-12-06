// Contador diário de chamadas ao Gemini, por chat, em arquivo local.
// É só um freio simples (AI_DAILY_LIMIT): o teto mensal que vale de
// verdade é o do back-end (POST /api/ai-usage, 429). O arquivo fica em
// telegram-bot/data/daily-usage.json, fora do git.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

type DailyUsage = Record<string, Record<string, number>>;

export class DailyUsageStore {
  private file: string;

  constructor(dir?: string) {
    // Padrão: ./data a partir do diretório de execução (rode o bot a
    // partir de telegram-bot/). Pode ser sobrescrito por BOT_DATA_DIR.
    const base = dir ?? process.env.BOT_DATA_DIR ?? join(process.cwd(), "data");
    this.file = join(base, "daily-usage.json");
  }

  private load(): DailyUsage {
    try {
      if (!existsSync(this.file)) return {};
      return JSON.parse(readFileSync(this.file, "utf8")) as DailyUsage;
    } catch {
      return {};
    }
  }

  private save(data: DailyUsage): void {
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify(data, null, 2));
  }

  getCount(date: string, chatId: string): number {
    return this.load()[date]?.[chatId] ?? 0;
  }

  // Soma 1 e devolve o total do dia. Datas antigas são descartadas.
  increment(date: string, chatId: string): number {
    const data = this.load();
    const today: DailyUsage = { [date]: data[date] ?? {} };
    today[date][chatId] = (today[date][chatId] ?? 0) + 1;
    this.save(today);
    return today[date][chatId];
  }
}
