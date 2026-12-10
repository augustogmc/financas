"use client";
import { useEffect, useRef, useState } from "react";
import { Download, MessageCircle, Send, X } from "lucide-react";
import { supabase } from "@/lib/supabase";
import { useFinance } from "@/components/finance";

// Chat no site (v1.31.0): mesmo assistente do Telegram, em painel flutuante.
// Botão em todas as páginas (vive no Shell); o painel abre por cima do
// conteúdo sem quebrar o drawer (z-index acima da sidebar). Só TEXTO
// nesta versão. O histórico é salvo por usuário/casa (migração 0014) e
// carregado ao abrir o painel pela primeira vez.
type ChatButton = { text: string; callback_data: string };
type ChatDoc = { filename: string; content: string; mime: string };
type PanelMessage = {
  from: "user" | "assistant";
  text: string;
  buttons?: ChatButton[][];
  document?: ChatDoc;
  used?: boolean;
};
type HistoryItem = {
  role: "user" | "assistant";
  content: string;
  actions?: ChatButton[][] | null;
  created_at: string;
};

const WELCOME =
  "Olá! Sou o assistente do Financeiro. Me mande um gasto por texto — por exemplo: “gastei 45 no mercado” — ou pergunte “quanto gastei esse mês?”.";

async function chatFetch(
  path: string,
  body?: Record<string, unknown>
): Promise<{ status: number; json: Record<string, unknown> }> {
  const { data: session } = await supabase.auth.getSession();
  const token = session.session?.access_token;
  const res = await fetch(path, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, json };
}

function downloadDoc(doc: ChatDoc) {
  const blob = new Blob([doc.content], { type: doc.mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = doc.filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export default function ChatPanel() {
  const { load } = useFinance();
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState<PanelMessage[]>([]);
  const [historyLoaded, setHistoryLoaded] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);

  // Histórico: carrega uma vez, ao abrir o painel pela primeira vez.
  useEffect(() => {
    if (!open || historyLoaded) return;
    void (async () => {
      const res = await chatFetch("/api/chat/history");
      if (res.status !== 200) {
        setHistoryError(String(res.json.error ?? "Não consegui carregar o histórico do chat."));
      } else {
        const items = (res.json.messages ?? []) as HistoryItem[];
        setMessages(
          items.map((m) => ({
            from: m.role,
            text: m.content,
            buttons: m.actions ?? undefined,
          }))
        );
      }
      setHistoryLoaded(true);
    })();
  }, [open, historyLoaded]);

  // Rola para a última mensagem.
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, open]);

  // Escape fecha o painel (mesmo padrão do drawer).
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open ]);

  async function send(body: Record<string, unknown>, userText: string) {
    if (sending) return;
    setSending(true);
    setMessages((prev) => [...prev, { from: "user", text: userText }]);
    const res = await chatFetch("/api/chat/message", body);
    setSending(false);
    if (res.status !== 200) {
      setMessages((prev) => [
        ...prev,
        { from: "assistant", text: String(res.json.error ?? "Ops, algo deu errado por aqui. Pode tentar de novo?") },
      ]);
      return;
    }
    const incoming = (res.json.messages ?? []) as PanelMessage[];
    if (incoming.length > 0) {
      setMessages((prev) => [...prev, ...incoming.map((m) => ({ ...m, from: "assistant" as const }))]);
      // Um gasto pode ter sido salvo — atualiza as páginas (mesmo custo
      // de trocar de aba, que já dispara load()).
      void load();
    }
  }

  async function sendText(e: React.FormEvent) {
    e.preventDefault();
    const text = input.trim();
    if (!text || sending) return;
    setInput("");
    await send({ message: text }, text);
  }

  async function sendAction(msgIndex: number, btn: ChatButton) {
    if (sending) return;
    setMessages((prev) => prev.map((m, i) => (i === msgIndex ? { ...m, used: true } : m)));
    await send({ action: btn.callback_data, label: btn.text }, btn.text);
  }

  return (
    <>
      <button
        className="chat-fab"
        aria-label={open ? "Fechar chat" : "Abrir chat"}
        title="Conversar com o assistente"
        onClick={() => setOpen(!open)}
      >
        {open ? <X size={22} /> : <MessageCircle size={22} />}
      </button>
      {open && (
        <section className="chat-panel" aria-label="Chat com o assistente">
          <header className="chat-header">
            <strong>Assistente do Financeiro</strong>
            <button className="ghost icon-btn" aria-label="Fechar chat" onClick={() => setOpen(false)}>
              <X size={18} />
            </button>
          </header>
          <div className="chat-messages" ref={listRef}>
            {historyError && <p className="neg">{historyError}</p>}
            {historyLoaded && messages.length === 0 && !historyError && (
              <div className="chat-msg chat-msg-bot">{WELCOME}</div>
            )}
            {messages.map((m, i) => (
              <div key={i} className={`chat-msg ${m.from === "user" ? "chat-msg-user" : "chat-msg-bot"}`}>
                {m.text}
                {m.document && (
                  <div style={{ marginTop: 8 }}>
                    <button
                      className="ghost btn-ic"
                      onClick={() => m.document && downloadDoc(m.document)}
                    >
                      <Download size={16} /> Baixar {m.document.filename}
                    </button>
                  </div>
                )}
                {m.from === "assistant" && m.buttons && m.buttons.length > 0 && !m.used && (
                  <div className="chat-actions">
                    {m.buttons.flat().map((b) => (
                      <button key={b.callback_data} className="ghost" onClick={() => void sendAction(i, b)}>
                        {b.text}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ))}
            {sending && <div className="chat-msg chat-msg-bot">Digitando…</div>}
          </div>
          <form className="chat-input-row" onSubmit={sendText}>
            <input
              aria-label="Mensagem para o assistente"
              placeholder="Gastei 30 de uber…"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              disabled={sending}
              maxLength={4000}
            />
            <button type="submit" aria-label="Enviar mensagem" disabled={sending || !input.trim()}>
              <Send size={18} />
            </button>
          </form>
        </section>
      )}
    </>
  );
}
