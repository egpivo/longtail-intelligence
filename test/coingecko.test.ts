import { describe, expect, it } from "vitest";
import { CoinGeckoClient, parsePool, parseToken } from "../src/sources/coingecko.ts";
import { UntrustedHostError } from "../src/sources/hosts.ts";
import { BONK, fakeFetch, fx } from "./helpers/fixtures.ts";

const KEY = "cg-test-key";
const page = (n: number) => ({ data: Array.from({ length: n }, (_, i) => ({ attributes: { address: `pool${n}_${i}`, reserve_in_usd: "10" }, relationships: { base_token: { data: { id: `solana_${BONK}` } } } })) });

describe("CoinGecko parsers (live fixtures)", () => {
  it("parses a token", () => {
    const t = parseToken(fx("cg_token"));
    expect(t).toMatchObject({ mint: BONK, symbol: "Bonk", decimals: 5, coingeckoCoinId: "bonk" });
    expect(t.priceUsd).toBeGreaterThan(0);
  });

  it("parses a pool with dex, mints, reserve and windowed volume", () => {
    const p = parsePool(fx("cg_token_pools").data[0]);
    expect(p.baseMint).toBe(BONK);
    expect(p.quoteMint).toBe("So11111111111111111111111111111111111111112");
    expect(p.dex).toBe("orca");
    expect(p.reserveUsd).toBeGreaterThan(0);
    expect(p.volumeUsd.h24).toBeGreaterThan(0);
  });
});

describe("CoinGeckoClient", () => {
  it("rejects an untrusted base URL before any request", () => {
    expect(() => new CoinGeckoClient({ apiKey: KEY, baseUrl: "https://evil.example.com/api/v3" })).toThrow(UntrustedHostError);
  });

  it("paginates token pools and flags truncation when the last page is full", async () => {
    const { fetchImpl, calls } = fakeFetch([[(u) => u.pathname.endsWith("/pools"), () => ({ body: page(20) })]]);
    const cg = new CoinGeckoClient({ apiKey: KEY, fetchImpl, minIntervalMs: 0 });
    const r = await cg.tokenPools(BONK, 2);
    expect(calls.map((c) => c.url.searchParams.get("page"))).toEqual(["1", "2"]);
    expect(r.value).toMatchObject({ pagesFetched: 2, truncated: true });
    expect(r.value.pools).toHaveLength(40);
    expect(r.caveats.join(" ")).toMatch(/truncated/);
    expect(r.provenance).toHaveLength(2);
    expect(r.level).toBe("aggregator_report");
  });

  it("stops at a short page and reports no truncation", async () => {
    let n = 0;
    const { fetchImpl } = fakeFetch([[() => true, () => ({ body: page(n++ === 0 ? 20 : 3) })]]);
    const r = await new CoinGeckoClient({ apiKey: KEY, fetchImpl, minIntervalMs: 0 }).tokenPools(BONK, 5);
    expect(r.value).toMatchObject({ pagesFetched: 2, truncated: false });
    expect(r.value.pools).toHaveLength(23);
  });

  it("forces network=solana on megafilter and uses the pro key header", async () => {
    const { fetchImpl, calls } = fakeFetch([[() => true, () => ({ body: fx("cg_megafilter") })]]);
    const r = await new CoinGeckoClient({ apiKey: KEY, fetchImpl, minIntervalMs: 0 }).megafilter({ networks: "eth", sort: "h24_volume_usd_desc" });
    expect(calls[0]!.url.searchParams.get("networks")).toBe("solana");
    expect((calls[0]!.init.headers as Record<string, string>)["x-cg-pro-api-key"]).toBe(KEY);
    expect(r.value.length).toBeGreaterThan(0);
  });

  it("returns search pools with included token refs", async () => {
    const { fetchImpl, calls } = fakeFetch([[() => true, () => ({ body: fx("cg_search_pools_bonk") })]]);
    const r = await new CoinGeckoClient({ apiKey: KEY, fetchImpl, minIntervalMs: 0 }).searchPools("BONK");
    expect(calls[0]!.url.searchParams.get("include")).toBe("base_token,quote_token");
    expect(r.value.tokens.find((t) => t.mint === BONK)?.decimals).toBe(5);
  });

  it("parses trades and OHLCV rows", async () => {
    const { fetchImpl } = fakeFetch([
      [(u) => u.pathname.endsWith("/trades"), () => ({ body: fx("cg_pool_trades") })],
      [(u) => u.pathname.includes("/ohlcv/"), () => ({ body: fx("cg_pool_ohlcv_day") })],
    ]);
    const cg = new CoinGeckoClient({ apiKey: KEY, fetchImpl, minIntervalMs: 0 });
    const trades = await cg.poolTrades("p");
    expect(trades.value[0]).toMatchObject({ kind: expect.any(String), fromMint: expect.any(String) });
    const ohlcv = await cg.poolOhlcv("p");
    expect(ohlcv.value[0]).toHaveLength(6);
  });
});
