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
