import { evidence, unresolved } from "../evidence/build.ts";
import type { Evidence, Provenance, Unresolved } from "../evidence/types.ts";
import { poolMetrics, type AggregateTurnover, type LabelledConcentration } from "../liquidity/poolMetrics.ts";
import { isBase58Address } from "../solana/address.ts";
import { CG_MULTI_MAX, type CgPool, type CgToken, type CgTokenRef, type CoinGeckoClient, type DiscoveryFeed } from "../sources/coingecko.ts";

/**
 * Market Radar (G2.1): deterministic discovery of Solana tokens worth investigating.
 *
 * Uses CoinGecko only. No Jupiter quotes, no RPC calls, no composite score:
 * every metric is independent and sortable on its own. Discovery is not a
 * safety assessment or a recommendation.
 */

/**
 * Radar exclusion registry, keyed by mint (never by symbol). Excluded mints are not Radar
 * candidates; `GET /api/token/:mint` still analyses them. Only addresses verified against an
 * issuer source or two independent registries are listed (D17). Ordinary bridged tokens stay eligible.
 */
export interface ExcludedMint {
  name: string;
  symbol: string;
  category: "quote_asset" | "btc_wrapper";
  reason: string;
  /** How the exact mint string was verified (checked 2026-12-12). */
  verification: string[];
}

const BTC_REASON = "Established BTC wrapper: tracks BTC, not a long-tail token.";
const ONCHAIN = "Solana RPC getAccountInfo: SPL Token mint, 8 decimals";

export const RADAR_EXCLUDED_MINTS: Readonly<Record<string, ExcludedMint>> = {
  So11111111111111111111111111111111111111112: { name: "Wrapped SOL", symbol: "WSOL", category: "quote_asset", reason: "Canonical quote asset.", verification: ["Native mint (SPL Token program constant)"] },
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: { name: "USD Coin", symbol: "USDC", category: "quote_asset", reason: "Canonical quote asset.", verification: ["Circle USDC on Solana; Jupiter verified"] },
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: { name: "Tether USD", symbol: "USDT", category: "quote_asset", reason: "Canonical quote asset.", verification: ["Tether USDT on Solana; Jupiter verified"] },
  "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh": {
    name: "Wrapped BTC (Wormhole/Portal)", symbol: "WBTC", category: "btc_wrapper", reason: BTC_REASON,
    verification: ["Issuer list: github.com/wormhole-foundation/wormhole-token-list content/by_source.csv (eth WBTC 0x2260…c599 → Solana)", "Jupiter tokens v2: isVerified", "CoinGecko coin id wrapped-btc-wormhole", ONCHAIN],
  },
  "6DNSN2BJsaPFdFFc1zP37kkeNe4Usc1Sqkzr9C9vPWcU": {
    name: "Threshold tBTC", symbol: "tBTC", category: "btc_wrapper", reason: BTC_REASON,
    verification: ["Issuer docs: docs.threshold.network/resources/contract-addresses/mainnet/tbtc (SolanaTBTC Token)", "Jupiter tokens v2: isVerified", "CoinGecko coin id tbtc", ONCHAIN],
  },
  CtzPWv73Sn1dMGVU3ZtLv9yWSyUAanBni19YWDaznnkn: {
    name: "OKX Wrapped BTC", symbol: "xBTC", category: "btc_wrapper", reason: BTC_REASON,
    verification: ["Issuer page: okx.com/en-us/xbtc (xAsset FAQ table, Solana row)", "Jupiter tokens v2: isVerified", "CoinGecko coin id okx-wrapped-btc", ONCHAIN],
  },
  cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij: {
    name: "Coinbase Wrapped BTC", symbol: "cbBTC", category: "btc_wrapper", reason: BTC_REASON,
    verification: ["Registry only (issuer pages unreachable from the verifier): Jupiter tokens v2 isVerified", "CoinGecko coin id coinbase-wrapped-btc", ONCHAIN],
  },
  zBTCug3er3tLyffELcvDNrKkCymbPWysGcWihESYfLg: {
    name: "Zeus zBTC", symbol: "zBTC", category: "btc_wrapper", reason: BTC_REASON,
    verification: ["Registry only (issuer docs not machine-readable): Jupiter tokens v2 isVerified", "CoinGecko coin id zeus-netwok-zbtc", ONCHAIN],
  },
  // Not listed: 21BTC (21BTCo9hWHjGYYUQQLqjLgDBxjcn8vDt4Zic7TB3UbNE). Issuer site unreachable, Jupiter
  // does not mark it verified and CoinGecko has no coin id, so it stays eligible until verified.
};

export const isRadarExcluded = (mint: string): boolean => Object.hasOwn(RADAR_EXCLUDED_MINTS, mint);

export const DISCOVERY_FEEDS: readonly DiscoveryFeed[] = ["trending_pools", "new_pools"];

export interface RadarLimits {
  /** Pages fetched per discovery feed (20 pools each). */
  discoveryPagesPerFeed: number;
  /** Candidates enriched; extra eligible mints are reported as truncated, not dropped silently. */
  maxCandidates: number;
  /** tokenPools pages per candidate (20 pools each). */
  poolPagesPerCandidate: number;
}

export const DEFAULT_RADAR_LIMITS: RadarLimits = { discoveryPagesPerFeed: 1, maxCandidates: 30, poolPagesPerCandidate: 1 };
/** Hard ceilings: requests above these are clamped. */
export const HARD_RADAR_LIMITS: RadarLimits = { discoveryPagesPerFeed: 3, maxCandidates: 50, poolPagesPerCandidate: 2 };

export function clampLimits(l: Partial<RadarLimits> = {}): RadarLimits {
  const pick = (k: keyof RadarLimits) => {
    const v = l[k] ?? DEFAULT_RADAR_LIMITS[k];
    return Math.max(1, Math.min(HARD_RADAR_LIMITS[k], Number.isInteger(v) ? v : DEFAULT_RADAR_LIMITS[k]));
  };
  return { discoveryPagesPerFeed: pick("discoveryPagesPerFeed"), maxCandidates: pick("maxCandidates"), poolPagesPerCandidate: pick("poolPagesPerCandidate") };
}

/**
 * Upper bound on upstream CoinGecko requests for one radar run:
 *   feeds × discoveryPages + ceil(maxCandidates / 30) tokens/multi + maxCandidates × poolPages.
 * Defaults: 2×1 + 1 + 30×1 = 33. Hard ceiling: 2×3 + 2 + 50×2 = 108. Cache hits make the real count lower.
 */
export function maxUpstreamRequests(l: RadarLimits): number {
  return DISCOVERY_FEEDS.length * l.discoveryPagesPerFeed + Math.ceil(l.maxCandidates / CG_MULTI_MAX) + l.maxCandidates * l.poolPagesPerCandidate;
}

export interface Coverage {
  /** Token summary found in tokens/multi. */
  tokenSummary: boolean;
  /** Where name/symbol came from. */
  metadataSource: "tokens_multi" | "discovery_include" | null;
  poolPagesFetched: number;
  /** Raw rows returned by the pools endpoint(s), before filtering or de-duplication. */
  poolsFetched: number;
  /** Rows repeating an earlier poolId; ignored by every metric. */
  duplicatePoolRows: number;
  /** Pools returned for the mint that did not actually contain it. */
  poolsDropped: number;
  /** True when the last pool page was full: more pools may exist, pool metrics cover fetched pools only. */
  truncated: boolean;
  poolsFetchFailed: boolean;
}

export interface RadarCandidate {
  mint: string;
  name: string | null;
  symbol: string | null;
  discoverySources: DiscoveryFeed[];
  /** Order of first appearance while reading feeds (trending pages, then new pages). Not a rank of quality. */
  discoveryOrder: number;
  /** Position in the round-robin selection across feeds; the default list order. Not a rank of quality. */
  selectionOrder: number;
  /** Distinct discovery pools that contain this mint. */
  discoveryPoolCount: number;
  referencePriceUsd: Evidence<number | null>;
  /** CoinGecko total_reserve_in_usd across all the token's pools (reported, both pool sides). */
  totalReserveUsd: Evidence<number | null>;
  /** CoinGecko token-level 24h volume. Historical activity. */
  volumeUsdH24: Evidence<number | null>;
  /** Distinct pools (by poolId) fetched that contain the mint. A lower bound when coverage.truncated. */
  poolCount: Evidence<{ count: number | null; isLowerBound: boolean }>;
  concentration: { tvl: Evidence<LabelledConcentration>; volume: Evidence<LabelledConcentration> } | null;
  turnoverH24: Evidence<AggregateTurnover> | null;
  coverage: Coverage;
  unresolved: Unresolved[];
}

export interface DiscoverySourceStatus {
  feed: DiscoveryFeed;
  pagesRequested: number;
  pagesFetched: number;
  poolCount: number;
  status: "ok" | "partial" | "failed";
  provenance: Provenance[];
  errors: string[];
}

export interface RadarReport {
  generatedAt: string;
  discoverySources: DiscoverySourceStatus[];
  /** Distinct discovery pools after de-duplication by pool address. */
  discoveryPoolCount: number;
  /** Eligible mints found before the maxCandidates cap. */
  eligibleMintCount: number;
  /** Eligible mints per feed (a mint found by both feeds counts in both). */
  eligibleMintsByFeed: Record<DiscoveryFeed, number>;
  /** Selected candidates per feed (a candidate found by both feeds counts in both). */
  selectedByFeed: Record<DiscoveryFeed, number>;
  /** Registry mints seen in discovery and skipped, with the number of discovery pool sides they appeared on. */
  excludedMintsSeen: { mint: string; symbol: string; category: ExcludedMint["category"]; occurrences: number }[];
  selectionPolicy: string;
  candidateCount: number;
  candidatesTruncated: boolean;
  candidates: RadarCandidate[];
  limits: RadarLimits;
  upstreamRequestBound: number;
  /** Client calls made by this run (each one is at most one upstream request; cache hits make it fewer). */
  requestsIssued: number;
  sortableFields: readonly SortField[];
  unresolved: Unresolved[];
  caveats: string[];
}

export const SELECTION_POLICY =
  "Round-robin across feeds (trending_pools, new_pools) in each feed's order, skipping mints already selected, up to maxCandidates. Deterministic; not a ranking.";

export const SORT_SCOPE_CAVEAT =
  "Sorting (e.g. sort=tvl) reorders only the selected, enriched candidates. It is not a top-N over every eligible mint: unselected mints were never enriched.";

export const RADAR_CAVEATS = [
  "Discovery, not a recommendation: candidates come from CoinGecko trending and new pool feeds.",
  "No composite score. Each metric is independent; sort by one field at a time.",
  "TVL and reserve are reported marked capital (both pool sides), not executable depth.",
  "24h volume and turnover are historical activity, not execution cost.",
  "Router exit quotes are not part of the radar; they are requested only in Token Detail (/api/token/:mint).",
  "Pool metrics cover fetched pools only; see each candidate's coverage.truncated.",
  "Mints are not verified on-chain by the radar; Token Detail verifies the mint account via RPC.",
  SORT_SCOPE_CAVEAT,
  "Quote assets and established BTC wrappers are excluded by mint (RADAR_EXCLUDED_MINTS); Token Detail still analyses them.",
] as const;

type Cg = Pick<CoinGeckoClient, "discoverPools" | "tokensMulti" | "tokenPools">;

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);

interface Seed {
  mint: string;
  sources: Set<DiscoveryFeed>;
  order: number;
  pools: Set<string>;
  ref: CgTokenRef | null;
}

export async function buildRadar(deps: { cg: Cg; now?: () => Date; limits?: Partial<RadarLimits> }): Promise<RadarReport> {
  const now = deps.now ?? (() => new Date());
  const limits = clampLimits(deps.limits);
  const gaps: Unresolved[] = [];
  let requestsIssued = 0;
  const call = <T>(f: () => Promise<T>) => {
    requestsIssued += 1;
    return f();
  };

  // 1. Discovery: feeds × pages, sequential (the client also serialises with spacing).
  const statuses: DiscoverySourceStatus[] = [];
  const poolsById = new Map<string, { pool: CgPool; feed: DiscoveryFeed }>();
  const refs = new Map<string, CgTokenRef>();
  const seeds = new Map<string, Seed>();
  const perFeed: Record<DiscoveryFeed, string[]> = { trending_pools: [], new_pools: [] };
  const excludedSeen = new Map<string, number>();
  let order = 0;
  for (const feed of DISCOVERY_FEEDS) {
    const st: DiscoverySourceStatus = { feed, pagesRequested: limits.discoveryPagesPerFeed, pagesFetched: 0, poolCount: 0, status: "ok", provenance: [], errors: [] };
    for (let page = 1; page <= limits.discoveryPagesPerFeed; page++) {
      try {
        const r = await call(() => deps.cg.discoverPools(feed, page));
        st.pagesFetched += 1;
        st.provenance.push(...r.provenance);
        st.poolCount += r.value.pools.length;
        for (const t of r.value.tokens) if (t.mint && !refs.has(t.mint)) refs.set(t.mint, t);
        for (const p of r.value.pools) {
          if (!p.poolId) continue;
          const first = poolsById.get(p.poolId);
          if (!first) poolsById.set(p.poolId, { pool: p, feed });
          for (const mint of [p.baseMint, p.quoteMint]) {
            if (!mint || !isBase58Address(mint)) continue;
            if (isRadarExcluded(mint)) {
              excludedSeen.set(mint, (excludedSeen.get(mint) ?? 0) + 1);
              continue;
            }
            if (!perFeed[feed].includes(mint)) perFeed[feed].push(mint);
            let s = seeds.get(mint);
            if (!s) {
              s = { mint, sources: new Set(), order: order++, pools: new Set(), ref: null };
              seeds.set(mint, s);
            }
            s.sources.add(feed);
            s.pools.add(p.poolId);
          }
        }
        if (r.value.pools.length === 0) break;
      } catch (e) {
        st.errors.push(`page ${page}: ${msg(e)}`);
        break;
      }
    }
    st.status = st.pagesFetched === 0 ? "failed" : st.errors.length > 0 ? "partial" : "ok";
    if (st.status !== "ok") gaps.push(unresolved(`discovery.${feed}`, st.errors.join("; ") || "no pages fetched"));
    statuses.push(st);
  }
  for (const s of seeds.values()) s.ref = refs.get(s.mint) ?? null;

  // Round-robin selection across feeds: trending[0], new[0], trending[1], new[1], …
  // skipping mints already taken. Deterministic; not a ranking.
  const eligible = [...seeds.values()];
  const selected: Seed[] = [];
  const taken = new Set<string>();
  const maxLen = Math.max(...DISCOVERY_FEEDS.map((f) => perFeed[f].length), 0);
  for (let i = 0; i < maxLen && selected.length < limits.maxCandidates; i++) {
    for (const f of DISCOVERY_FEEDS) {
      const m = perFeed[f][i];
      if (m === undefined || taken.has(m) || selected.length >= limits.maxCandidates) continue;
      taken.add(m);
      selected.push(seeds.get(m)!);
    }
  }
  if (eligible.length > selected.length) {
    gaps.push(unresolved("candidates", `${eligible.length - selected.length} eligible mint(s) beyond maxCandidates=${limits.maxCandidates} were not enriched`));
  }

  // 2. Token summaries in batches of 30.
  const summaries = new Map<string, { token: CgToken; provenance: Provenance[] }>();
  for (let i = 0; i < selected.length; i += CG_MULTI_MAX) {
    const chunk = selected.slice(i, i + CG_MULTI_MAX).map((s) => s.mint);
    try {
      const r = await call(() => deps.cg.tokensMulti(chunk));
      for (const t of r.value) if (t.mint) summaries.set(t.mint, { token: t, provenance: r.provenance });
    } catch (e) {
      gaps.push(unresolved(`tokensMulti[${i}..${i + chunk.length - 1}]`, msg(e)));
    }
  }

  // 3. Pools per candidate, bounded pages, sequential.
  const candidates: RadarCandidate[] = [];
  for (const [selectionOrder, s] of selected.entries()) {
    const cGaps: Unresolved[] = [];
    const sum = summaries.get(s.mint) ?? null;
    if (!sum) cGaps.push(unresolved("tokenSummary", "Not returned by CoinGecko tokens/multi"));
    const name = sum?.token.name ?? s.ref?.name ?? null;
    const symbol = sum?.token.symbol ?? s.ref?.symbol ?? null;
    const metadataSource = sum?.token.name || sum?.token.symbol ? "tokens_multi" : s.ref?.name || s.ref?.symbol ? "discovery_include" : null;
    if (metadataSource === null) cGaps.push(unresolved("name", "No name or symbol reported"));
    const sp = sum?.provenance ?? [];
    const fromSummary = (v: number | null | undefined, field: string, caveats: string[]) => {
      if (v === null || v === undefined) {
        cGaps.push(unresolved(field, sum ? "Field missing in token summary" : "No token summary"));
        return evidence<number | null>(null, "unresolved", sp, caveats);
      }
      return evidence<number | null>(v, "aggregator_report", sp, caveats);
    };

    let coverage: Coverage = {
      tokenSummary: sum !== null, metadataSource, poolPagesFetched: 0, poolsFetched: 0, duplicatePoolRows: 0, poolsDropped: 0, truncated: false, poolsFetchFailed: false,
    };
    let poolCount: RadarCandidate["poolCount"] = evidence({ count: null, isLowerBound: false }, "unresolved", []);
    let conc: RadarCandidate["concentration"] = null;
    let turn: RadarCandidate["turnoverH24"] = null;
    try {
      const r = await call(() => deps.cg.tokenPools(s.mint, limits.poolPagesPerCandidate));
      const rows = r.value.pools.filter((p) => p.baseMint === s.mint || p.quoteMint === s.mint);
      const m = poolMetrics(rows, r.provenance);
      coverage = {
        ...coverage, poolPagesFetched: r.value.pagesFetched, poolsFetched: r.value.pools.length,
        poolsDropped: r.value.pools.length - rows.length, duplicatePoolRows: m.duplicateRowCount, truncated: r.value.truncated,
      };
      const pcCaveats: string[] = [];
      if (r.value.truncated) pcCaveats.push("Pool list truncated: count is a lower bound.");
      if (m.duplicateRowCount > 0) pcCaveats.push(`${m.duplicateRowCount} duplicate pool row(s) ignored (first occurrence kept).`);
      poolCount = evidence({ count: m.distinctPoolCount, isLowerBound: r.value.truncated }, "aggregator_report", r.provenance, pcCaveats);
      conc = { tvl: m.concentration.tvl, volume: m.concentration.volumeH24 };
      turn = m.aggregateTurnoverH24;
      if (r.value.truncated) cGaps.push(unresolved("pools", `Truncated at ${limits.poolPagesPerCandidate} page(s); pool metrics cover fetched pools only`, "Token Detail fetches more pages"));
    } catch (e) {
      coverage = { ...coverage, poolsFetchFailed: true };
      cGaps.push(unresolved("pools", `CoinGecko token pools: ${msg(e)}`));
    }

    candidates.push({
      mint: s.mint, name, symbol,
      discoverySources: DISCOVERY_FEEDS.filter((f) => s.sources.has(f)),
      discoveryOrder: s.order,
      selectionOrder,
      discoveryPoolCount: s.pools.size,
      referencePriceUsd: fromSummary(sum?.token.priceUsd, "referencePriceUsd", ["CoinGecko onchain price_usd; not an execution price."]),
      totalReserveUsd: fromSummary(sum?.token.totalReserveUsd, "totalReserveUsd", ["Reported TVL across the token's pools (both sides). Not executable depth."]),
      volumeUsdH24: fromSummary(sum?.token.volumeUsdH24, "volumeUsdH24", ["Historical 24h activity, not execution capacity."]),
      poolCount, concentration: conc, turnoverH24: turn, coverage, unresolved: cGaps,
    });
  }

  return {
    generatedAt: now().toISOString(),
    discoverySources: statuses,
    discoveryPoolCount: poolsById.size,
    eligibleMintCount: eligible.length,
    eligibleMintsByFeed: { trending_pools: perFeed.trending_pools.length, new_pools: perFeed.new_pools.length },
    selectedByFeed: {
      trending_pools: candidates.filter((c) => c.discoverySources.includes("trending_pools")).length,
      new_pools: candidates.filter((c) => c.discoverySources.includes("new_pools")).length,
    },
    excludedMintsSeen: [...excludedSeen].map(([mint, occurrences]) => ({ mint, symbol: RADAR_EXCLUDED_MINTS[mint]!.symbol, category: RADAR_EXCLUDED_MINTS[mint]!.category, occurrences })),
    selectionPolicy: SELECTION_POLICY,
    candidateCount: candidates.length,
    candidatesTruncated: eligible.length > selected.length,
    candidates,
    limits,
    upstreamRequestBound: maxUpstreamRequests(limits),
    requestsIssued,
    sortableFields: SORT_FIELDS,
    unresolved: gaps,
    caveats: [...RADAR_CAVEATS],
  };
}

/* ---------- independent sorting (one field at a time, nulls last) ---------- */

export const SORT_FIELDS = ["selectionOrder", "discoveryOrder", "discoverySource", "tvl", "volumeH24", "top1TvlShare", "effectivePoolsTvl", "turnoverH24"] as const;
export type SortField = (typeof SORT_FIELDS)[number];
export class BadSortError extends Error {}

const SORT_KEY: Record<SortField, (c: RadarCandidate) => number | string | null> = {
  selectionOrder: (c) => c.selectionOrder,
  discoveryOrder: (c) => c.discoveryOrder,
  // "new_pools" only < both < "trending_pools" only, alphabetical on the joined list.
  discoverySource: (c) => c.discoverySources.join("+"),
  tvl: (c) => c.totalReserveUsd.value,
  volumeH24: (c) => c.volumeUsdH24.value,
  top1TvlShare: (c) => c.concentration?.tvl.value.top1Share ?? null,
  effectivePoolsTvl: (c) => c.concentration?.tvl.value.effectivePools ?? null,
  turnoverH24: (c) => c.turnoverH24?.value.value ?? null,
};

/** Stable sort by a single field. Null values always go last, regardless of direction. */
export function sortCandidates(cs: readonly RadarCandidate[], field: string, dir: string = "desc"): RadarCandidate[] {
  if (!(SORT_FIELDS as readonly string[]).includes(field)) throw new BadSortError(`unknown sort field: ${field}`);
  if (dir !== "asc" && dir !== "desc") throw new BadSortError(`unknown order: ${dir}`);
  const key = SORT_KEY[field as SortField];
  const sign = dir === "asc" ? 1 : -1;
  return cs
    .map((c, i) => ({ c, i, k: key(c) }))
    .sort((a, b) => {
      if (a.k === null && b.k === null) return a.i - b.i;
      if (a.k === null) return 1;
      if (b.k === null) return -1;
      const d = a.k < b.k ? -1 : a.k > b.k ? 1 : 0;
      return d !== 0 ? d * sign : a.i - b.i;
    })
    .map((x) => x.c);
}
