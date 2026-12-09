import type { Metadata } from "next";
import LancamentosPage from "@/components/pages/Lancamentos";

export const metadata: Metadata = { title: "Lançamentos — Gerenciamento Financeiro" };

export default function Page() {
  return <LancamentosPage />;
}
