/**
 * Display formatting only. Never computes metrics; never turns a missing value into 0.
 * A missing value renders as the em dash with an "unavailable" tooltip (see <Val>).
 */
export const MISSING = "—";

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

export function usd(v: number | null | undefined): string {
  if (!isNum(v)) return MISSING;
  const a = Math.abs(v);
  if (a >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `$${(v / 1e6).toFixed(2)}M`;
  if (a >= 1e4) return `$${(v / 1e3).toFixed(1)}K`;
  if (a >= 1) return `$${v.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
  if (a === 0) return "$0";
  return `$${Number(v.toPrecision(4))}`;
}
/** Full-precision USD for tooltips. */
export const usdExact = (v: number | null | undefined): string => (isNum(v) ? `$${v.toLocaleString("en-US", { maximumFractionDigits: 10 })}` : "unavailable");

export const pct = (share: number | null | undefined, digits = 1): string => (isNum(share) ? `${(share * 100).toFixed(digits)}%` : MISSING);
export const num = (v: number | null | undefined, digits = 2): string => (isNum(v) ? v.toFixed(digits) : MISSING);
export const int = (v: number | null | undefined): string => (isNum(v) ? Math.round(v).toLocaleString("en-US") : MISSING);

export function shortAddr(a: string | null | undefined): string {
  if (!a) return MISSING;
  return a.length > 12 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a;
}

export function time(iso: string | null | undefined): string {
  if (!iso) return MISSING;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? MISSING : d.toISOString().replace("T", " ").slice(0, 19) + " UTC";
}

/** Raw integer string with known decimals → display units (unit conversion, not a metric). */
export function rawUnits(raw: string | null | undefined, decimals: number): string {
  if (!raw || !/^\d+$/.test(raw)) return MISSING;
  const s = raw.padStart(decimals + 1, "0");
  const whole = s.slice(0, s.length - decimals);
  const frac = s.slice(s.length - decimals).replace(/0+$/, "");
  return `${BigInt(whole).toLocaleString("en-US")}${frac ? `.${frac.slice(0, 4)}` : ""}`;
}

export const FEED_LABEL: Record<string, string> = { trending_pools: "Trending", new_pools: "New pools" };
export const LEVEL_LABEL: Record<string, string> = {
  rpc_observation: "RPC",
  quote_observation: "Quote",
  aggregator_report: "Reported",
  derived: "Derived",
  unresolved: "Unresolved",
  structural: "Structural",
};
