import type { EvidenceLevel, Provenance } from "../evidence/types.ts";
import type { TokenReport } from "../api/token.ts";

/**
 * A fact sheet is the ONLY numeric input the model sees. Every value is computed
 * deterministically from retrieved data and pre-formatted in `display`; the model
 * must copy displays verbatim and cite fact ids. Missing values are facts too
 * (`value: null`, display "unavailable"), never zero.
 */
export type FactSection = "identity" | "liquidity" | "activity" | "coverage" | "execution";

export interface Fact {
  id: string;
  section: FactSection;
  label: string;
  value: number | string | boolean | null;
  display: string;
  level: EvidenceLevel | "structural";
  /** Endpoint paths (no host, no query) the value came from. */
  sources: string[];
  fetchedAt: string | null;
  /** True when the value is third-party text (name, symbol): untrusted input. */
  untrusted?: boolean;
}

const UNAVAILABLE = "unavailable";

export function fmtUsd(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return UNAVAILABLE;
  if (Math.abs(v) >= 1) return `$${Math.round(v).toLocaleString("en-US")}`;
  return `$${Number(v.toPrecision(4))}`;
}
export function fmtPct(share: number | null | undefined): string {
  if (share === null || share === undefined || !Number.isFinite(share)) return UNAVAILABLE;
  return `${(share * 100).toFixed(1)}%`;
}
export function fmtNum(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return UNAVAILABLE;
  return v.toFixed(digits);
}
export const fmtInt = (v: number | null | undefined): string =>
  v === null || v === undefined || !Number.isFinite(v) ? UNAVAILABLE : String(Math.round(v));

/** Endpoint path of a provenance record, without host or query. */
export function endpointOf(p: Provenance): string {
  try {
    return new URL(p.requestUrl).pathname;
  } catch {
    return "<unparseable>";
  }
}
export const srcs = (prov: Provenance[] | undefined): string[] => [...new Set((prov ?? []).map(endpointOf))];
export const at = (prov: Provenance[] | undefined): string | null => prov?.[0]?.fetchedAt ?? null;

export function buildFactSheet(r: TokenReport): Fact[] {
  const facts: Fact[] = [];
  const add = (f: Omit<Fact, "id">) => facts.push({ id: `F${facts.length + 1}`, ...f });
  const t = r.token;
  const tv = t?.value;

  add({ section: "identity", label: "Mint address", value: r.mint, display: r.mint, level: "structural", sources: [], fetchedAt: null });
  add({ section: "identity", label: "Token name (reported by CoinGecko, untrusted text)", value: tv?.name ?? null, display: tv?.name ?? UNAVAILABLE, level: t ? t.level : "unresolved", sources: srcs(t?.provenance), fetchedAt: at(t?.provenance), untrusted: true });
  add({ section: "identity", label: "Token symbol (reported by CoinGecko, untrusted text)", value: tv?.symbol ?? null, display: tv?.symbol ?? UNAVAILABLE, level: t ? t.level : "unresolved", sources: srcs(t?.provenance), fetchedAt: at(t?.provenance), untrusted: true });
  add({ section: "identity", label: "Reference price USD (CoinGecko, not an execution price)", value: tv?.priceUsd ?? null, display: fmtUsd(tv?.priceUsd), level: tv?.priceUsd != null ? "aggregator_report" : "unresolved", sources: srcs(t?.provenance), fetchedAt: at(t?.provenance) });

  add({ section: "liquidity", label: "Total reported TVL across all pools (CoinGecko total_reserve_in_usd; not executable depth)", value: tv?.totalReserveUsd ?? null, display: fmtUsd(tv?.totalReserveUsd), level: tv?.totalReserveUsd != null ? "aggregator_report" : "unresolved", sources: srcs(t?.provenance), fetchedAt: at(t?.provenance) });

  const c = r.concentration;
  const tvl = c?.tvl;
  add({ section: "liquidity", label: "Top-1 pool share of TVL (fetched pools)", value: tvl?.value.top1Share ?? null, display: fmtPct(tvl?.value.top1Share), level: tvl?.level ?? "unresolved", sources: srcs(tvl?.provenance), fetchedAt: at(tvl?.provenance) });
  add({ section: "liquidity", label: "Effective number of pools by TVL (1/HHI, fetched pools)", value: tvl?.value.effectivePools ?? null, display: fmtNum(tvl?.value.effectivePools), level: tvl?.level ?? "unresolved", sources: srcs(tvl?.provenance), fetchedAt: at(tvl?.provenance) });
  add({ section: "liquidity", label: "TVL HHI (fetched pools)", value: tvl?.value.hhi ?? null, display: fmtNum(tvl?.value.hhi, 3), level: tvl?.level ?? "unresolved", sources: srcs(tvl?.provenance), fetchedAt: at(tvl?.provenance) });
  add({ section: "liquidity", label: "Sum of reported TVL over fetched pools", value: tvl?.value.total ?? null, display: tvl && tvl.value.includedPoolCount > 0 ? fmtUsd(tvl.value.total) : UNAVAILABLE, level: tvl?.level ?? "unresolved", sources: srcs(tvl?.provenance), fetchedAt: at(tvl?.provenance) });

  // Top pools by reported TVL (deterministic ordering over distinct fetched pools).
  const rows = r.pools?.value.rows ?? [];
  const seen = new Set<string>();
  const distinct = rows.filter((p) => (seen.has(p.poolId) ? false : (seen.add(p.poolId), true)));
  const tvlTotal = tvl?.value.total ?? 0;
  const top = distinct.filter((p) => p.reserveUsd !== null && p.reserveUsd > 0).sort((a, b) => b.reserveUsd! - a.reserveUsd!).slice(0, 3);
  top.forEach((p, i) => {
    add({
      section: "liquidity",
      label: `Pool rank ${i + 1} by reported TVL: ${p.dex ?? "unknown dex"} ${p.poolId}`,
      value: p.reserveUsd,
      display: `${fmtUsd(p.reserveUsd)} (${tvlTotal > 0 ? fmtPct(p.reserveUsd! / tvlTotal) : UNAVAILABLE} of fetched-pool TVL)`,
      level: "aggregator_report", sources: srcs(r.pools?.provenance), fetchedAt: at(r.pools?.provenance),
    });
  });

  add({ section: "activity", label: "24h volume, token level (CoinGecko)", value: tv?.volumeUsdH24 ?? null, display: fmtUsd(tv?.volumeUsdH24), level: tv?.volumeUsdH24 != null ? "aggregator_report" : "unresolved", sources: srcs(t?.provenance), fetchedAt: at(t?.provenance) });
  const tu = r.aggregateTurnoverH24;
  add({ section: "activity", label: "24h turnover = volume / reported TVL over eligible fetched pools (activity, not cost)", value: tu?.value.value ?? null, display: fmtNum(tu?.value.value), level: tu?.level ?? "unresolved", sources: srcs(tu?.provenance), fetchedAt: at(tu?.provenance) });
  const vol = c?.volumeH24;
  add({ section: "activity", label: "Top-1 pool share of 24h volume (fetched pools)", value: vol?.value.top1Share ?? null, display: fmtPct(vol?.value.top1Share), level: vol?.level ?? "unresolved", sources: srcs(vol?.provenance), fetchedAt: at(vol?.provenance) });
  add({ section: "activity", label: "Effective number of pools by 24h volume (fetched pools)", value: vol?.value.effectivePools ?? null, display: fmtNum(vol?.value.effectivePools), level: vol?.level ?? "unresolved", sources: srcs(vol?.provenance), fetchedAt: at(vol?.provenance) });

  const pv = r.pools?.value;
  add({ section: "coverage", label: "Distinct pools fetched containing the mint", value: pv ? distinct.length : null, display: pv ? fmtInt(distinct.length) : UNAVAILABLE, level: pv ? "aggregator_report" : "unresolved", sources: srcs(r.pools?.provenance), fetchedAt: at(r.pools?.provenance) });
  add({ section: "coverage", label: "Pool pages fetched", value: pv?.pagesFetched ?? null, display: fmtInt(pv?.pagesFetched), level: pv ? "structural" : "unresolved", sources: srcs(r.pools?.provenance), fetchedAt: at(r.pools?.provenance) });
  add({ section: "coverage", label: "Pool list truncated (more pools may exist than were fetched)", value: pv ? pv.truncated : null, display: pv ? (pv.truncated ? "yes" : "no") : UNAVAILABLE, level: pv ? "structural" : "unresolved", sources: srcs(r.pools?.provenance), fetchedAt: at(r.pools?.provenance) });
  add({ section: "coverage", label: "Pools excluded from turnover (missing/invalid volume or reserve)", value: tu?.value.excludedPoolCount ?? null, display: fmtInt(tu?.value.excludedPoolCount), level: tu ? "structural" : "unresolved", sources: srcs(tu?.provenance), fetchedAt: at(tu?.provenance) });
  add({ section: "coverage", label: "Pools excluded from TVL concentration (missing/non-positive reserve)", value: tvl?.value.excludedPoolCount ?? null, display: fmtInt(tvl?.value.excludedPoolCount), level: tvl ? "structural" : "unresolved", sources: srcs(tvl?.provenance), fetchedAt: at(tvl?.provenance) });
  return facts;
}
