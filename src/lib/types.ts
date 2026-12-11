export type TransactionType = "receita" | "despesa";

export interface Transaction {
  id: string;
  user_id: string;
  household_id: string;
  type: TransactionType;
  description: string;
  amount: number;
  category: string;
  date: string; // YYYY-MM-DD
  created_at: string;
  /** Origem do lançamento: 'manual' ou 'pluggy' (v1.33.0). */
  source?: string;
}

export interface Budget {
  id: string;
  user_id: string;
  household_id: string;
  category: string;
  monthly_limit: number;
  month: string; // YYYY-MM
  created_at: string;
}

export interface Goal {
  id: string;
  user_id: string;
  household_id: string;
  title: string;
  target_amount: number;
  saved_amount: number;
  deadline: string | null;
  created_at: string;
}

export interface FixedBill {
  id: string;
  user_id: string;
  household_id: string;
  name: string;
  amount: number;
  due_day: number;
  category: string;
  is_active: boolean;
  last_paid_month: string | null;
  created_at: string;
}

export interface InstallmentPlan {
  id: string;
  user_id: string;
  household_id: string;
  description: string;
  category: string;
  total_amount: number;
  installments_total: number;
  installment_amount: number;
  start_date: string; // YYYY-MM-DD (data da 1ª parcela)
  is_active: boolean;
  created_at: string;
  progress: { current: number; total: number; nextDate: string | null; nextAmount: number | null };
}

export interface Household {
  id: string;
  name: string;
  role: "owner" | "member";
  can_add: boolean;
  owner_id: string;
  owner_email: string;
}

export interface HouseholdMember {
  user_id: string;
  email: string;
  role: "owner" | "member";
  can_add: boolean;
  created_at: string;
}

export interface MonthData {
  month: string;
  transactions: Transaction[];
  totalReceitas: number;
  totalDespesas: number;
  saldoMes: number;
  saldoAcumulado: number;
  byCategory: { category: string; total: number }[];
  budgets: Budget[];
  goals: Goal[];
}

export interface AuditLog {
  id: string;
  user_id: string;
  household_id: string;
  tool: string;
  entity_type: string;
  entity_id: string | null;
  arguments: Record<string, unknown>;
  status: "success" | "error";
  error: string | null;
  created_at: string;
}
