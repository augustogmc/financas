import type { Metadata } from "next";
import ParcelasPage from "@/components/pages/Parcelas";

export const metadata: Metadata = { title: "Parcelas — Gerenciamento Financeiro" };

export default function Page() {
  return <ParcelasPage />;
}
