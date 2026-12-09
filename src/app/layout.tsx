import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Gerenciamento Financeiro",
  description: "Receitas, despesas, orçamentos por categoria e metas de economia — em reais.",
};

/* v1.27.0 — tema claro/escuro: o padrão é escuro; a escolha salva em
   localStorage (financas-theme) é aplicada antes da primeira pintura
   para não haver flash do tema errado. O React sincroniza o estado
   ao montar (Dashboard). */
const THEME_SCRIPT = `try{var t=localStorage.getItem("financas-theme");if(t==="light"||t==="dark")document.documentElement.setAttribute("data-theme",t);}catch(e){}`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="pt-BR" data-theme="dark">
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
