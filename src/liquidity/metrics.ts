/**
 * Pool-level liquidity distribution metrics.
 *
 * Supported bases (MVP):
 *   - "tvl":    weights are reported pool TVL (e.g. CoinGecko reserve_in_usd).
 *               Describes where marked capital sits. NOT executable capacity.
 *   - "volume": weights are pool trading volume over a stated window.
 *               Describes where trading happened. NOT executable capacity.
 *
 * Capacity-weighted concentration is not implemented: it needs per-pool,
 * size-dependent quotes, which the MVP does not collect.
 */

export const SUPPORTED_BASES = ["tvl", "volume"] as const;
export type ConcentrationBasis = (typeof SUPPORTED_BASES)[number];

export interface PoolWeight {
  poolId: string;
  weight: number;
}

export interface Concentration {
  basis: ConcentrationBasis;
  /** Rows supplied by the caller. */
  inputPoolCount: number;
  /** Distinct pools with a finite, positive weight. Used in the metrics. */
  includedPoolCount: number;
  /** Distinct pools dropped for a missing, zero, negative or non-finite weight. */
  excludedPoolCount: number;
  /** Rows whose poolId repeats an earlier row. Never summed. */
  duplicatePoolCount: number;
  /** Pool ids that appeared more than once. */
  duplicatePoolIds: string[];
  total: number;
  top1Share: number | null;
  hhi: number | null;
  /** 1 / HHI. */
  effectivePools: number | null;
}

export class UnsupportedBasisError extends Error {
  constructor(basis: string) {
    super(`unsupported concentration basis: ${basis}`);
    this.name = "UnsupportedBasisError";
  }
}

/**
 * Concentration of `pools` under `basis`.
 *
 * Duplicate pool ids: the first occurrence is kept, later rows are counted in
 * `duplicatePoolCount` and ignored. Pools are never double-counted.
 */
export function concentration(pools: PoolWeight[], basis: ConcentrationBasis): Concentration {
  if (!(SUPPORTED_BASES as readonly string[]).includes(basis)) {
    throw new UnsupportedBasisError(String(basis));
  }
  const seen = new Set<string>();
  const dupIds = new Set<string>();
  const unique: PoolWeight[] = [];
  let duplicatePoolCount = 0;
  for (const p of pools) {
    if (seen.has(p.poolId)) {
      duplicatePoolCount += 1;
      dupIds.add(p.poolId);
      continue;
    }
    seen.add(p.poolId);
    unique.push(p);
  }
  const included = unique.filter((p) => Number.isFinite(p.weight) && p.weight > 0);
  const total = included.reduce((s, p) => s + p.weight, 0);
  const base = {
    basis,
    inputPoolCount: pools.length,
    includedPoolCount: included.length,
    excludedPoolCount: unique.length - included.length,
    duplicatePoolCount,
    duplicatePoolIds: [...dupIds],
  };
  if (included.length === 0 || total <= 0) {
    return { ...base, total: 0, top1Share: null, hhi: null, effectivePools: null };
  }
  const shares = included.map((p) => p.weight / total);
  const hhi = shares.reduce((s, x) => s + x * x, 0);
  return { ...base, total, top1Share: Math.max(...shares), hhi, effectivePools: 1 / hhi };
}

/** Volume / TVL over a window. Turnover is activity, not execution cost. */
export function turnover(volumeUsd: number, tvlUsd: number): number | null {
  if (!Number.isFinite(volumeUsd) || !Number.isFinite(tvlUsd) || tvlUsd <= 0 || volumeUsd < 0) {
    return null;
  }
  return volumeUsd / tvlUsd;
}
