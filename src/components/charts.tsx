"use client";
import { brl } from "@/lib/format";

// Gráficos SVG próprios (v1.30.0): sem dependência externa, usam as
// variáveis de tema via style (funcionam no escuro e no claro), são
// responsivos (viewBox + width 100%) e têm <title>/aria-label.

const PIE_COLORS = [
  "#34d399", "#60a5fa", "#fbbf24", "#f87171", "#a78bfa", "#f472b6",
  "#22d3ee", "#a3e635", "#fb923c", "#e879f9", "#94a3b8", "#2dd4bf",
];

/** Linha: evolução de um valor dia a dia (ex.: saldo acumulado no mês). */
export function LineChart({ points }: { points: { label: string; value: number }[] }) {
  const W = 640, H = 200, PAD_T = 16, PAD_B = 24;
  if (points.length === 0) return <p className="muted">Sem dados para o gráfico.</p>;
  const values = points.map((p) => p.value);
  let min = Math.min(...values);
  let max = Math.max(...values);
  if (min === max) { min -= 1; max += 1; }
  const x = (i: number) => 8 + (i * (W - 16)) / Math.max(1, points.length - 1);
  const y = (v: number) => PAD_T + (1 - (v - min) / (max - min)) * (H - PAD_T - PAD_B);
  const line = points.map((p, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join(" ");
  const area = `${line} L${x(points.length - 1).toFixed(1)},${H - PAD_B} L${x(0).toFixed(1)},${H - PAD_B} Z`;
  const zeroY = min < 0 && max > 0 ? y(0) : null;
  const mid = Math.floor(points.length / 2);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", display: "block" }} role="img" aria-label="Evolução do saldo no mês">
      <path d={area} fill="var(--accent)" opacity={0.15} />
      {zeroY !== null && <line x1={8} x2={W - 8} y1={zeroY} y2={zeroY} stroke="var(--muted)" strokeDasharray="4 4" />}
      <path d={line} fill="none" stroke="var(--accent)" strokeWidth={2} />
      {points.map((p, i) => (
        <circle key={i} cx={x(i)} cy={y(p.value)} r={i === points.length - 1 ? 4 : 2.5} fill="var(--accent)">
          <title>{p.label}: {brl(p.value)}</title>
        </circle>
      ))}
      <text x={8} y={12} fontSize={11} fill="var(--muted)">{brl(max)}</text>
      <text x={8} y={H - 8} fontSize={11} fill="var(--muted)">{points[0].label}</text>
      <text x={W / 2} y={H - 8} fontSize={11} fill="var(--muted)" textAnchor="middle">{points[mid].label}</text>
      <text x={W - 8} y={H - 8} fontSize={11} fill="var(--muted)" textAnchor="end">{points[points.length - 1].label}</text>
    </svg>
  );
}

/** Pizza: partes de um total (ex.: despesas do mês por categoria). */
export function PieChart({ data }: { data: { label: string; value: number }[] }) {
  const total = data.reduce((s, d) => s + d.value, 0);
  if (total <= 0) return <p className="muted">Nenhuma despesa neste mês.</p>;
  const R = 90, CX = 100, CY = 100;
  let acc = 0;
  const slices = data.map((d, i) => {
    const start = (acc / total) * Math.PI * 2 - Math.PI / 2;
    acc += d.value;
    const end = (acc / total) * Math.PI * 2 - Math.PI / 2;
    const color = PIE_COLORS[i % PIE_COLORS.length];
    if (data.length === 1) return { d, color, circle: true as const, path: "" };
    const large = end - start > Math.PI ? 1 : 0;
    const x1 = CX + R * Math.cos(start), y1 = CY + R * Math.sin(start);
    const x2 = CX + R * Math.cos(end), y2 = CY + R * Math.sin(end);
    return { d, color, circle: false as const, path: `M${CX},${CY} L${x1.toFixed(1)},${y1.toFixed(1)} A${R},${R} 0 ${large} 1 ${x2.toFixed(1)},${y2.toFixed(1)} Z` };
  });
  return (
    <div className="row" style={{ alignItems: "flex-start" }}>
      <svg viewBox="0 0 200 200" style={{ width: 180, flex: "none" }} role="img" aria-label="Despesas por categoria">
        {slices.map((s, i) => s.circle
          ? <circle key={i} cx={CX} cy={CY} r={R} fill={s.color}><title>{s.d.label}: {brl(s.d.value)}</title></circle>
          : <path key={i} d={s.path} fill={s.color}><title>{s.d.label}: {brl(s.d.value)}</title></path>)}
      </svg>
      <div style={{ flex: 1, minWidth: 180 }}>
        {slices.map((s, i) => (
          <div key={i} className="row" style={{ justifyContent: "space-between", margin: "4px 0" }}>
            <span><span style={{ display: "inline-block", width: 12, height: 12, borderRadius: 3, background: s.color, marginRight: 6 }} />{s.d.label}</span>
            <strong>{brl(s.d.value)} · {Math.round((s.d.value / total) * 100)}%</strong>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Barras agrupadas: receitas x despesas por mês (últimos 6 meses). */
export function BarChart({ data }: { data: { label: string; receitas: number; despesas: number }[] }) {
  const total = data.reduce((s, d) => s + d.receitas + d.despesas, 0);
  if (total <= 0) return <p className="muted">Sem lançamentos nos últimos 6 meses.</p>;
  const W = 640, H = 220, PAD_T = 20, PAD_B = 24;
  const max = Math.max(...data.flatMap((d) => [d.receitas, d.despesas]));
  const n = data.length;
  const slot = W / n;
  const barW = Math.min(26, (slot - 20) / 2);
  const y = (v: number) => PAD_T + (1 - v / max) * (H - PAD_T - PAD_B);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", display: "block" }} role="img" aria-label="Receitas e despesas nos últimos 6 meses">
      <text x={8} y={14} fontSize={11} fill="var(--muted)">{brl(max)}</text>
      {data.map((d, i) => {
        const cx = slot * i + slot / 2;
        return (
          <g key={i}>
            <rect x={cx - barW - 2} y={y(d.receitas)} width={barW} height={H - PAD_B - y(d.receitas)} fill="var(--green)" rx={2}>
              <title>{d.label} — receitas: {brl(d.receitas)}</title>
            </rect>
            <rect x={cx + 2} y={y(d.despesas)} width={barW} height={H - PAD_B - y(d.despesas)} fill="var(--red)" rx={2}>
              <title>{d.label} — despesas: {brl(d.despesas)}</title>
            </rect>
            <text x={cx} y={H - 8} fontSize={11} fill="var(--muted)" textAnchor="middle">{d.label}</text>
          </g>
        );
      })}
    </svg>
  );
}
