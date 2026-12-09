import type { Metadata } from "next";
import MetasPage from "@/components/pages/Metas";

export const metadata: Metadata = { title: "Metas de economia — Gerenciamento Financeiro" };

export default function Page() {
  return <MetasPage />;
}
