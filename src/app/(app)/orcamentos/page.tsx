import type { Metadata } from "next";
import OrcamentosPage from "@/components/pages/Orcamentos";

export const metadata: Metadata = { title: "Orçamentos — Gerenciamento Financeiro" };

export default function Page() {
  return <OrcamentosPage />;
}
