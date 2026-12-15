import { isBase58Address } from "../solana/address.ts";
import { SORT_FIELDS, sortCandidates, type RadarCandidate, type RadarReport, type SortField } from "../radar/scan.ts";
import type { DiscoveryFeed } from "../sources/coingecko.ts";

/**
 * Candidate selection with explicit, user-visible criteria. No score: filters are
 * independent thresholds, then the first passing candidate in one named sort order
 * is taken. A missing metric never passes a threshold on it (null is not zero).
 */
export interface SelectionCriteria {
  minTvlUsd?: number;
  maxTvlUsd?: number;
  minVolumeH24Usd?: number;
  minTurnoverH24?: number;
  maxTop1TvlShare?: number;
  minEffectivePoolsTvl?: number;
  feed?: DiscoveryFeed;
  sort?: SortField;
  order?: "asc" | "desc";
}

export type SelectionInput = { kind: "mint"; mint: string } | { kind: "criteria"; criteria: SelectionCriteria };

export interface CandidateEvaluation {
  mint: string;
  symbol: string | null;
  passed: boolean;
  failed: string[];
  /** Criteria that could not be evaluated because the metric is null. */
  missing: string[];
}

export interface Selection {
  mode: "mint" | "criteria";
  mint: string | null;
  /** Human-readable, deterministic reason. */
  explanation: string;
  criteria: SelectionCriteria | null;
  radarCandidate: RadarCandidate | null;
  evaluated: CandidateEvaluation[];
}

export class SelectionError extends Error {}

const NUM_KEYS = ["minTvlUsd", "maxTvlUsd", "minVolumeH24Usd", "minTurnoverH24", "maxTop1TvlShare", "minEffectivePoolsTvl"] as const;

/** Parse criteria from query params; throws SelectionError on malformed input. */
export function parseCriteria(q: URLSearchParams): SelectionCriteria {
  const c: SelectionCriteria = {};
  for (const k of NUM_KEYS) {
    const raw = q.get(k);
    if (raw === null) continue;
    const v = Number(raw);
    if (raw.trim() === "" || !Number.isFinite(v) || v < 0) throw new SelectionError(`${k} must be a non-negative number`);
    if (k === "maxTop1TvlShare" && v > 1) throw new SelectionError("maxTop1TvlShare is a fraction in [0, 1]");
    c[k] = v;
  }
  const feed = q.get("feed");
  if (feed !== null) {
    if (feed !== "trending_pools" && feed !== "new_pools") throw new SelectionError("feed must be trending_pools or new_pools");
    c.feed = feed;
  }
  const sort = q.get("sort");
  if (sort !== null) {
    if (!(SORT_FIELDS as readonly string[]).includes(sort)) throw new SelectionError(`sort must be one of ${SORT_FIELDS.join(", ")}`);
    c.sort = sort as SortField;
  }
  const order = q.get("order");
  if (order !== null) {
    if (order !== "asc" && order !== "desc") throw new SelectionError("order must be asc or desc");
    c.order = order;
  }
  return c;
}

export function validateMint(mint: string): string {
  const m = mint.trim();
  if (!isBase58Address(m)) throw new SelectionError("mint must be a base58 Solana address");
  return m;
}

function evaluate(c: RadarCandidate, cr: SelectionCriteria): CandidateEvaluation {
  const failed: string[] = [];
  const missing: string[] = [];
  const check = (name: string, v: number | null | undefined, ok: (x: number) => boolean) => {
    if (v === null || v === undefined || !Number.isFinite(v)) missing.push(name);
    else if (!ok(v)) failed.push(name);
  };
  if (cr.minTvlUsd !== undefined) check("minTvlUsd", c.totalReserveUsd.value, (x) => x >= cr.minTvlUsd!);
  if (cr.maxTvlUsd !== undefined) check("maxTvlUsd", c.totalReserveUsd.value, (x) => x <= cr.maxTvlUsd!);
  if (cr.minVolumeH24Usd !== undefined) check("minVolumeH24Usd", c.volumeUsdH24.value, (x) => x >= cr.minVolumeH24Usd!);
  if (cr.minTurnoverH24 !== undefined) check("minTurnoverH24", c.turnoverH24?.value.value, (x) => x >= cr.minTurnoverH24!);
  if (cr.maxTop1TvlShare !== undefined) check("maxTop1TvlShare", c.concentration?.tvl.value.top1Share, (x) => x <= cr.maxTop1TvlShare!);
  if (cr.minEffectivePoolsTvl !== undefined) check("minEffectivePoolsTvl", c.concentration?.tvl.value.effectivePools, (x) => x >= cr.minEffectivePoolsTvl!);
  if (cr.feed !== undefined && !c.discoverySources.includes(cr.feed)) failed.push("feed");
  return { mint: c.mint, symbol: c.symbol, passed: failed.length === 0 && missing.length === 0, failed, missing };
}

export function describeCriteria(cr: SelectionCriteria): string {
  const parts: string[] = [];
  if (cr.minTvlUsd !== undefined) parts.push(`reported TVL >= $${cr.minTvlUsd}`);
  if (cr.maxTvlUsd !== undefined) parts.push(`reported TVL <= $${cr.maxTvlUsd}`);
  if (cr.minVolumeH24Usd !== undefined) parts.push(`24h volume >= $${cr.minVolumeH24Usd}`);
  if (cr.minTurnoverH24 !== undefined) parts.push(`24h turnover >= ${cr.minTurnoverH24}`);
  if (cr.maxTop1TvlShare !== undefined) parts.push(`top-1 TVL share <= ${cr.maxTop1TvlShare}`);
  if (cr.minEffectivePoolsTvl !== undefined) parts.push(`effective pools (TVL) >= ${cr.minEffectivePoolsTvl}`);
  if (cr.feed !== undefined) parts.push(`found by ${cr.feed}`);
  return parts.length ? parts.join(", ") : "no filters";
}

/** Select from a radar report. Deterministic; returns mint null when nothing passes. */
export function selectFromRadar(radar: RadarReport, cr: SelectionCriteria): Selection {
  const sort = cr.sort ?? "selectionOrder";
  const order = cr.order ?? (sort === "selectionOrder" || sort === "discoveryOrder" ? "asc" : "desc");
  const ordered = sortCandidates(radar.candidates, sort, order);
  const evaluated = ordered.map((c) => evaluate(c, cr));
  const idx = evaluated.findIndex((e) => e.passed);
  const pick = idx >= 0 ? ordered[idx]! : null;
  const filters = describeCriteria(cr);
  const withMissing = evaluated.filter((e) => e.missing.length > 0).length;
  const explanation = pick
    ? `Selected ${pick.mint} as the first of ${radar.candidateCount} radar candidates, ordered by ${sort} ${order}, that meets: ${filters}. ` +
      `${evaluated.filter((e) => e.passed).length} candidate(s) met the criteria; ${withMissing} could not be evaluated on at least one criterion because the metric was missing (not treated as zero). ` +
      `Only the ${radar.candidateCount} enriched radar candidates were considered, not every eligible mint.`
    : `No radar candidate met: ${filters} (${radar.candidateCount} evaluated; ${withMissing} had a required metric missing).`;
  return { mode: "criteria", mint: pick?.mint ?? null, explanation, criteria: cr, radarCandidate: pick, evaluated };
}

export function selectByMint(mint: string): Selection {
  const m = validateMint(mint);
  return {
    mode: "mint", mint: m, criteria: null, radarCandidate: null, evaluated: [],
    explanation: `Selected by explicit mint ${m} supplied by the user; the radar was not consulted.`,
  };
}
