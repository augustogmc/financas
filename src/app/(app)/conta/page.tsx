import type { Metadata } from "next";
import ContaPage from "@/components/pages/Conta";

export const metadata: Metadata = { title: "Conta — Gerenciamento Financeiro" };

export default function Page() {
  return <ContaPage />;
}
