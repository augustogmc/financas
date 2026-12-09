import { redirect } from "next/navigation";

// A raiz redireciona para o Resumo (v1.30.0): cada módulo tem sua rota.
export default function Home() {
  redirect("/resumo");
}
