import type { Metadata } from "next";
import CasaPage from "@/components/pages/Casa";

export const metadata: Metadata = { title: "Casa — Gerenciamento Financeiro" };

export default function Page() {
  return <CasaPage />;
}
