/**
 * SVG charts for the terminal. Visual scaling only: every printed number is a reported field.
 * Missing data is drawn as an explicit gap, never as zero, and sizes are never interpolated.
 */
import type { TokenReport } from "../api.ts";
import { pct, usd } from "../format.ts";

type Rung = NonNullable<TokenReport["exitLadder"]>["rungs"][number];
const fin = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * Exit ladder: quoted value retention by sell size (log-x). Lines join only adjacent rungs
 * that both have quotes; a failed rung breaks the line and is marked "no quote".
 */
export function ExitLadderChart({ rungs }: { rungs: Rung[] }) {
  const pts = rungs.map((r) => ({ size: r.value.notionalUsd, ret: r.level === "unresolved" ? null : r.value.valueRetention, router: r.value.router }));
  const quoted = pts.filter((p) => fin(p.ret));
  if (pts.length === 0) return null;
  const W = 960, H = 220, L = 56, R = 56, T = 22, B = 34;
  const sizes = pts.map((p) => p.size).filter(fin);
  const lo = Math.log10(Math.min(...sizes)), hi = Math.log10(Math.max(...sizes));
  const sx = (s: number) => L + (hi === lo ? (W - L - R) / 2 : ((Math.log10(s) - lo) / (hi - lo)) * (W - L - R));
  const rets = quoted.map((p) => p.ret!);
  // Axis spans the quoted range (visual only); with no quotes it shows 90–100%.
  const lowest = rets.length ? Math.min(...rets) : 0.9;
  const pad = Math.max(0.002, (Math.max(1, ...rets) - lowest) * 0.25);
  const yMin = lowest - pad, yMax = Math.max(1, ...rets) + pad / 2;
  const sy = (v: number) => T + (1 - (v - yMin) / (yMax - yMin)) * (H - T - B);
  const ticks = [...new Set([yMin + pad / 2, (yMin + 1) / 2, 1].map((v) => Math.round(v * 10000) / 10000))];
  const segs: string[] = [];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!, b = pts[i]!;
    if (fin(a.ret) && fin(b.ret)) segs.push(`M${sx(a.size)},${sy(a.ret)}L${sx(b.size)},${sy(b.ret)}`);
  }
  return (
    <figure style={{ margin: 0 }}>
      <svg className="chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Exit ladder: quoted value retention by sell size">
        {ticks.map((t) => (
          <g key={t}>
            <line className="grid" x1={L} x2={W - R} y1={sy(t)} y2={sy(t)} />
            <text x={L - 6} y={sy(t) + 3} textAnchor="end">
              {pct(t, 2)}
            </text>
          </g>
        ))}
        <line className="axis" x1={L} x2={W - R} y1={H - B} y2={H - B} />
        {pts.map((p) => (
          <text key={`x${p.size}`} x={sx(p.size)} y={H - B + 16} textAnchor="middle">
            {usd(p.size)}
          </text>
        ))}
        <path d={segs.join("")} fill="none" stroke="var(--pos)" strokeWidth={2} />
        {pts.map((p) =>
          fin(p.ret) ? (
            <g key={`p${p.size}`}>
              <circle cx={sx(p.size)} cy={sy(p.ret)} r={4.5} fill="var(--panel)" stroke="var(--pos)" strokeWidth={2}>
                <title>{`${usd(p.size)}: ${pct(p.ret, 2)} retained (${p.router ?? "router n/a"})`}</title>
              </circle>
              <text className="val" x={sx(p.size)} y={sy(p.ret) - 10} textAnchor="middle">
                {pct(p.ret, 2)}
              </text>
            </g>
          ) : (
            <g key={`p${p.size}`}>
              <circle cx={sx(p.size)} cy={H - B - 10} r={4.5} fill="none" stroke="var(--warn)" strokeDasharray="2 2" />
              <text x={sx(p.size)} y={H - B - 20} textAnchor="middle" style={{ fill: "var(--warn)" }}>
                no quote
              </text>
            </g>
          ),
        )}
      </svg>
      <figcaption className="legend">
        <span>
          <i style={{ background: "var(--pos)" }} />
          Quoted value retained (USDC out ÷ notional)
        </span>
        <span>
          <i style={{ border: "1px dashed var(--warn)" }} />
          Rung without a quote (not interpolated)
        </span>
      </figcaption>
    </figure>
  );
}

const POOL_COLORS = ["var(--a)", "var(--b)", "var(--c)", "#e0a83a", "#d86fa6", "#4fb4c9", "#a3b04a"];

/** Venue composition by reported TVL: one stacked bar (visual widths only) plus a legend with the reported values. */
export function PoolComposition({ rows, max = 6 }: { rows: { poolId: string; name: string | null; dex: string | null; reserveUsd: number | null }[]; max?: number }) {
  const withTvl = rows.filter((r) => fin(r.reserveUsd) && r.reserveUsd! > 0).sort((a, b) => b.reserveUsd! - a.reserveUsd!);
  const missing = rows.length - withTvl.length;
  if (withTvl.length === 0) return <p className="muted small">No pool reported a TVL value.</p>;
  const shown = withTvl.slice(0, max);
  const rest = withTvl.slice(max);
  const restSum = rest.reduce((s, r) => s + r.reserveUsd!, 0);
  const total = withTvl.reduce((s, r) => s + r.reserveUsd!, 0);
  return (
    <div>
      <div className="stackbar" role="img" aria-label="Reported TVL by pool">
        {shown.map((r, i) => (
          <span key={r.poolId} style={{ width: `${(r.reserveUsd! / total) * 100}%`, background: POOL_COLORS[i % POOL_COLORS.length] }} title={`${r.name ?? r.poolId} · ${usd(r.reserveUsd)}`} />
        ))}
        {rest.length > 0 && <span style={{ width: `${(restSum / total) * 100}%`, background: "var(--unknown)" }} title={`${rest.length} other pools`} />}
      </div>
      <div className="legend">
        {shown.map((r, i) => (
          <span key={r.poolId} title={r.poolId}>
            <i style={{ background: POOL_COLORS[i % POOL_COLORS.length] }} />
            {r.dex ?? "?"} · {r.name ?? r.poolId.slice(0, 6)} <span className="mono">{usd(r.reserveUsd)}</span>
          </span>
        ))}
        {rest.length > 0 && (
          <span>
            <i style={{ background: "var(--unknown)" }} />
            {rest.length} other pools
          </span>
        )}
        {missing > 0 && <span className="warn">{missing} pool(s) without reported TVL (not drawn)</span>}
      </div>
    </div>
  );
}
