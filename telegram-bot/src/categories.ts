// Categorias do app — CÓPIA de src/lib/categories.ts (o bot é um serviço
// separado e não importa o frontend). Se as listas mudarem no app,
// atualize aqui também: o Gemini só pode devolver uma destas.
export const DEFAULT_CATEGORIES = [
  "Moradia",
  "Alimentação",
  "Transporte",
  "Saúde",
  "Educação",
  "Cuidados pessoais e vestuário",
  "Lazer e entretenimento",
  "Tecnologia e assinaturas",
  "Impostos e taxas",
  "Dívidas e financiamentos",
  "Diversos",
] as const;

export const INCOME_CATEGORIES = ["Salário", "Freelance", "Vendas", "Outros"] as const;

/**
 * Categorias essenciais (v1.10.0): gastos indispensáveis para
 * sobrevivência, saúde, manutenção básica, trabalho e obrigações
 * legais. Toda categoria de despesa fora desta lista é não essencial.
 */
export const ESSENTIAL_CATEGORIES = [
  "Moradia",
  "Alimentação",
  "Saúde",
  "Transporte",
  "Educação",
  "Impostos e taxas",
  "Dívidas e financiamentos",
] as const;

export function isEssentialCategory(category: string): boolean {
  return (ESSENTIAL_CATEGORIES as readonly string[]).includes(category);
}

export type ExpenseCategory = (typeof DEFAULT_CATEGORIES)[number];
export type IncomeCategory = (typeof INCOME_CATEGORIES)[number];

export function isValidCategory(type: "receita" | "despesa", category: string): boolean {
  const list: readonly string[] = type === "receita" ? INCOME_CATEGORIES : DEFAULT_CATEGORIES;
  return list.includes(category);
}
