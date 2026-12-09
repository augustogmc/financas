import type { Metadata } from "next";
import ResumoPage from "@/components/pages/Resumo";

export const metadata: Metadata = { title: "Resumo — Gerenciamento Financeiro" };

export default function Page() {
  return <ResumoPage />;
}
