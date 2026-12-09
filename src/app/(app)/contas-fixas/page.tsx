import type { Metadata } from "next";
import ContasFixasPage from "@/components/pages/ContasFixas";

export const metadata: Metadata = { title: "Contas fixas — Gerenciamento Financeiro" };

export default function Page() {
  return <ContasFixasPage />;
}
