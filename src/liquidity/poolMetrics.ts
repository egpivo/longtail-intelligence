import { evidence } from "../evidence/build.ts";
import type { Evidence, Provenance } from "../evidence/types.ts";
import type { CgPool } from "../sources/coingecko.ts";
import { concentration, turnover, type Concentration } from "./metrics.ts";

export const LABELS = {
  tvl: "TVL-weighted concentration: where reported pool reserves (marked capital) sit. Not executable depth.",
  volume: "Volume-weighted concentration (24h activity): where trading happened. Not executable depth.",
  turnover: "Turnover = 24h volume / reported reserve. Activity, not execution cost.",
} as const;

export type LabelledConcentration = Concentration & { label: string };
export interface AggregateTurnover {
  value: number | null;
  /** Distinct pools (by poolId) used in both numerator and denominator. */
  includedPoolCount: number;
  /** Distinct pools excluded for missing/invalid volume or reserve. */
  excludedPoolCount: number;
}

/** First occurrence per poolId wins; later rows are counted, never used. */
export function dedupePools<T extends { poolId: string }>(rows: readonly T[]): { distinct: T[]; duplicateRowCount: number } {
  const seen = new Set<string>();
  const distinct: T[] = [];
  for (const r of rows) {
    if (seen.has(r.poolId)) continue;
    seen.add(r.poolId);
    distinct.push(r);
  }
  return { distinct, duplicateRowCount: rows.length - distinct.length };
}

/** A pool's (volume, reserve) pair is usable for turnover only if volume >= 0 and reserve > 0, both finite. */
export function turnoverEligible(p: Pick<CgPool, "reserveUsd" | "volumeUsd">): boolean {
  const v = p.volumeUsd.h24, res = p.reserveUsd;
  return v !== null && Number.isFinite(v) && v >= 0 && res !== null && Number.isFinite(res) && res > 0;
}

/**
 * Shared pool-distribution metrics used by the token report and the radar:
 * TVL- and 24h-volume-weighted concentration, and aggregate 24h turnover.
 * Invalid (volume, reserve) pairs leave BOTH numerator and denominator; missing is never 0.
 * Rows are de-duplicated by poolId first (first occurrence kept) and every metric uses that
 * same distinct set; duplicate rows are reported, never used.
 */
export function poolMetrics(rows: CgPool[], provenance: Provenance[]): {
  concentration: { tvl: Evidence<LabelledConcentration>; volumeH24: Evidence<LabelledConcentration> };
  aggregateTurnoverH24: Evidence<AggregateTurnover>;
  distinctPoolCount: number;
  duplicateRowCount: number;
} {
  const { distinct, duplicateRowCount } = dedupePools(rows);
  // concentration() de-duplicates the same way and reports duplicatePoolCount/Ids from the raw rows.
  const tvl = concentration(rows.map((r) => ({ poolId: r.poolId, weight: r.reserveUsd ?? Number.NaN })), "tvl");
  const vol = concentration(rows.map((r) => ({ poolId: r.poolId, weight: r.volumeUsd.h24 ?? Number.NaN })), "volume");
  const both = distinct.filter(turnoverEligible);
  const sumVol = both.reduce((s, r) => s + r.volumeUsd.h24!, 0);
  const sumRes = both.reduce((s, r) => s + r.reserveUsd!, 0);
  const excluded = distinct.length - both.length;
  const tCaveats: string[] = [LABELS.turnover];
  if (duplicateRowCount > 0) tCaveats.push(`${duplicateRowCount} duplicate pool row(s) ignored (first occurrence per poolId kept).`);
  if (excluded > 0) tCaveats.push(`${excluded} pool(s) with missing or invalid h24 volume (<0) or reserve (<=0) were excluded from both numerator and denominator.`);
  const value = both.length > 0 ? turnover(sumVol, sumRes) : null;
  return {
    concentration: {
      tvl: evidence({ ...tvl, label: LABELS.tvl }, tvl.includedPoolCount > 0 ? "derived" : "unresolved", provenance, [LABELS.tvl]),
      volumeH24: evidence({ ...vol, label: LABELS.volume }, vol.includedPoolCount > 0 ? "derived" : "unresolved", provenance, [LABELS.volume]),
    },
    aggregateTurnoverH24: evidence(
      { value, includedPoolCount: both.length, excludedPoolCount: excluded },
      value === null ? "unresolved" : "derived", provenance, tCaveats,
    ),
    distinctPoolCount: distinct.length,
    duplicateRowCount,
  };
}
