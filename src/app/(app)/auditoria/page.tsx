import type { Metadata } from "next";
import AuditoriaPage from "@/components/pages/Auditoria";

export const metadata: Metadata = { title: "Auditoria — Gerenciamento Financeiro" };

export default function Page() {
  return <AuditoriaPage />;
}
