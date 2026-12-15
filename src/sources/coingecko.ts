import { evidence, num } from "../evidence/build.ts";
import type { Evidence, Provenance } from "../evidence/types.ts";
import { SourceClient } from "./client.ts";
import { resolveBaseUrl } from "./hosts.ts";
import type { FetchLike } from "./transport.ts";

/** CoinGecko onchain (Pro host). Values here are aggregator reports, not chain observations. */
export const CG_DEFAULT_BASE = "https://pro-api.coingecko.com/api/v3";
const NETWORK = "solana";
/** CoinGecko returns up to 20 pools per page on token-pools. */
export const CG_POOLS_PAGE_SIZE = 20;
/** tokens/multi accepts up to 30 addresses per call (CoinGecko docs; live-checked: invalid mints are silently dropped). */
export const CG_MULTI_MAX = 30;
export type DiscoveryFeed = "trending_pools" | "new_pools";

export interface CgPool {
  poolId: string;
  name: string | null;
  dex: string | null;
  baseMint: string | null;
  quoteMint: string | null;
  reserveUsd: number | null;
  volumeUsd: { h1: number | null; h6: number | null; h24: number | null };
  createdAt: string | null;
  baseTokenPriceUsd: number | null;
}

export interface CgToken {
  mint: string;
  name: string | null;
  symbol: string | null;
  decimals: number | null;
  priceUsd: number | null;
  totalReserveUsd: number | null;
  volumeUsdH24: number | null;
  coingeckoCoinId: string | null;
}

export interface CgTokenInfo {
  mintAuthority: string | null;
  freezeAuthority: string | null;
  isHoneypot: string | null;
  gtVerified: boolean | null;
  gtScore: number | null;
}

export interface CgTrade {
  blockTimestamp: string | null;
  kind: string | null;
  volumeUsd: number | null;
  fromMint: string | null;
  toMint: string | null;
  isAnomalous: boolean | null;
}

export interface CgTokenRef {
  mint: string;
  symbol: string | null;
  name: string | null;
  decimals: number | null;
}

const stripNet = (id: unknown): string | null =>
  typeof id === "string" ? id.replace(/^solana_/, "") : null;

export function parsePool(d: any): CgPool {
  const a = d?.attributes ?? {};
  const r = d?.relationships ?? {};
  const v = a.volume_usd ?? {};
  return {
    poolId: String(a.address ?? stripNet(d?.id) ?? ""),
    name: a.name ?? null,
    dex: r.dex?.data?.id ?? null,
    baseMint: stripNet(r.base_token?.data?.id),
    quoteMint: stripNet(r.quote_token?.data?.id),
    reserveUsd: num(a.reserve_in_usd),
    volumeUsd: { h1: num(v.h1), h6: num(v.h6), h24: num(v.h24) },
    createdAt: a.pool_created_at ?? null,
    baseTokenPriceUsd: num(a.base_token_price_usd),
  };
}

export function parseToken(body: any): CgToken {
  const a = body?.data?.attributes ?? {};
  return {
    mint: String(a.address ?? ""),
    name: a.name ?? null,
    symbol: a.symbol ?? null,
    decimals: typeof a.decimals === "number" ? a.decimals : null,
    priceUsd: num(a.price_usd),
    totalReserveUsd: num(a.total_reserve_in_usd),
    volumeUsdH24: num(a.volume_usd?.h24),
    coingeckoCoinId: a.coingecko_coin_id ?? null,
  };
}

export function parseTokenInfo(body: any): CgTokenInfo {
  const a = body?.data?.attributes ?? {};
  return {
    mintAuthority: a.mint_authority ?? null,
    freezeAuthority: a.freeze_authority ?? null,
    isHoneypot: a.is_honeypot ?? null,
    gtVerified: typeof a.gt_verified === "boolean" ? a.gt_verified : null,
    gtScore: num(a.gt_score),
  };
}

export function parseTrade(d: any): CgTrade {
  const a = d?.attributes ?? {};
  return {
    blockTimestamp: a.block_timestamp ?? null,
    kind: a.kind ?? null,
    volumeUsd: num(a.volume_in_usd),
    fromMint: a.from_token_address ?? null,
    toMint: a.to_token_address ?? null,
    isAnomalous: typeof a.is_anomalous === "boolean" ? a.is_anomalous : null,
  };
}

/** Tokens from a JSON:API `included` array (search with include=base_token,quote_token). */
export function parseIncludedTokens(body: any): CgTokenRef[] {
  return (body?.included ?? [])
    .filter((i: any) => i?.type === "token")
    .map((i: any) => ({
      mint: String(i.attributes?.address ?? stripNet(i.id) ?? ""),
      symbol: i.attributes?.symbol ?? null,
      name: i.attributes?.name ?? null,
      decimals: typeof i.attributes?.decimals === "number" ? i.attributes.decimals : null,
    }));
}

const AGG = "CoinGecko onchain aggregator report; not a chain observation.";

export interface CoinGeckoOptions {
  apiKey: string;
  baseUrl?: string | undefined;
  fetchImpl?: FetchLike;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** Default 150 ms spacing (~400 RPM, under the observed 500 RPM limit). */
  minIntervalMs?: number;
  cacheTtlMs?: number;
}

export class CoinGeckoClient {
  private readonly http: SourceClient;
  private readonly base: string;

  constructor(opts: CoinGeckoOptions) {
    this.base = resolveBaseUrl("coingecko", opts.baseUrl, CG_DEFAULT_BASE);
    this.http = new SourceClient({
      source: "coingecko",
      credential: opts.apiKey,
      minIntervalMs: opts.minIntervalMs ?? 150,
      cacheTtlMs: opts.cacheTtlMs ?? 60_000,
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      ...(opts.now ? { now: opts.now } : {}),
      ...(opts.sleep ? { sleep: opts.sleep } : {}),
    });
  }

  private async get(path: string, query?: Record<string, string>) {
    return this.http.request<any>({ method: "GET", url: `${this.base}${path}`, ...(query ? { query } : {}) });
  }

  async token(mint: string): Promise<Evidence<CgToken>> {
    const r = await this.get(`/onchain/networks/${NETWORK}/tokens/${mint}`);
    return evidence(parseToken(r.body), "aggregator_report", [r.provenance], [AGG]);
  }

  async tokenInfo(mint: string): Promise<Evidence<CgTokenInfo>> {
    const r = await this.get(`/onchain/networks/${NETWORK}/tokens/${mint}/info`);
    return evidence(parseTokenInfo(r.body), "aggregator_report", [r.provenance], [AGG]);
  }

  /**
   * All pools for a mint, page by page, up to maxPages.
   * `truncated` is true when the last fetched page was full, i.e. more pools may exist.
   */
  async tokenPools(mint: string, maxPages = 3): Promise<Evidence<{ pools: CgPool[]; pagesFetched: number; truncated: boolean }>> {
    const pools: CgPool[] = [];
    const prov: Provenance[] = [];
    let pagesFetched = 0;
    let truncated = false;
    for (let page = 1; page <= maxPages; page++) {
      const r = await this.get(`/onchain/networks/${NETWORK}/tokens/${mint}/pools`, { page: String(page) });
      prov.push(r.provenance);
      pagesFetched = page;
      const data: any[] = r.body?.data ?? [];
      pools.push(...data.map(parsePool));
      if (data.length < CG_POOLS_PAGE_SIZE) {
        truncated = false;
        break;
      }
      truncated = true;
    }
    const caveats = [AGG];
    if (truncated) caveats.push(`Pool list truncated at ${maxPages} pages; more pools may exist.`);
    return evidence({ pools, pagesFetched, truncated }, "aggregator_report", prov, caveats);
  }

  async trendingPools(): Promise<Evidence<CgPool[]>> {
    const r = await this.get(`/onchain/networks/${NETWORK}/trending_pools`);
    return evidence((r.body?.data ?? []).map(parsePool), "aggregator_report", [r.provenance], [AGG]);
  }

  async newPools(): Promise<Evidence<CgPool[]>> {
    const r = await this.get(`/onchain/networks/${NETWORK}/new_pools`);
    return evidence((r.body?.data ?? []).map(parsePool), "aggregator_report", [r.provenance], [AGG]);
  }

  /**
   * Discovery feed page with base/quote token metadata (`include=base_token,quote_token`).
   * Live-verified 2026-12-12: both feeds accept `page` and `include`, 20 pools per page.
   */
  async discoverPools(feed: DiscoveryFeed, page = 1): Promise<Evidence<{ pools: CgPool[]; tokens: CgTokenRef[] }>> {
    const r = await this.get(`/onchain/networks/${NETWORK}/${feed}`, { page: String(page), include: "base_token,quote_token" });
    return evidence(
      { pools: (r.body?.data ?? []).map(parsePool), tokens: parseIncludedTokens(r.body) },
      "aggregator_report",
      [r.provenance],
      [AGG],
    );
  }

  /** Token summaries for up to CG_MULTI_MAX mints in one request. Unknown mints are absent from the result. */
  async tokensMulti(mints: string[]): Promise<Evidence<CgToken[]>> {
    if (mints.length === 0 || mints.length > CG_MULTI_MAX) throw new Error(`tokensMulti takes 1..${CG_MULTI_MAX} mints`);
    const r = await this.get(`/onchain/networks/${NETWORK}/tokens/multi/${mints.join(",")}`);
    return evidence((r.body?.data ?? []).map((d: any) => parseToken({ data: d })), "aggregator_report", [r.provenance], [AGG]);
  }

  /** Onchain Megafilter, Solana only. Extra filters are passed through as query params. */
  async megafilter(filters: Record<string, string> = {}): Promise<Evidence<CgPool[]>> {
    const r = await this.get(`/onchain/pools/megafilter`, { ...filters, networks: NETWORK });
    return evidence((r.body?.data ?? []).map(parsePool), "aggregator_report", [r.provenance], [AGG]);
  }

  async searchPools(query: string): Promise<Evidence<{ pools: CgPool[]; tokens: CgTokenRef[] }>> {
    const r = await this.get(`/onchain/search/pools`, { query, network: NETWORK, include: "base_token,quote_token" });
    return evidence(
      { pools: (r.body?.data ?? []).map(parsePool), tokens: parseIncludedTokens(r.body) },
      "aggregator_report",
      [r.provenance],
      [AGG],
    );
  }

  async poolTrades(pool: string): Promise<Evidence<CgTrade[]>> {
    const r = await this.get(`/onchain/networks/${NETWORK}/pools/${pool}/trades`);
    return evidence((r.body?.data ?? []).map(parseTrade), "aggregator_report", [r.provenance], [AGG]);
  }

  /** Rows are [unix_seconds, open, high, low, close, volume_usd]. */
  async poolOhlcv(pool: string, timeframe: "day" | "hour" | "minute" = "day"): Promise<Evidence<number[][]>> {
    const r = await this.get(`/onchain/networks/${NETWORK}/pools/${pool}/ohlcv/${timeframe}`);
    return evidence(r.body?.data?.attributes?.ohlcv_list ?? [], "aggregator_report", [r.provenance], [AGG]);
  }
}
