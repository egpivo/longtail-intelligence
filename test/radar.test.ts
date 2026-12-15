import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BadSortError, buildRadar, clampLimits, HARD_RADAR_LIMITS, isRadarExcluded, maxUpstreamRequests, RADAR_EXCLUDED_MINTS, SORT_SCOPE_CAVEAT, sortCandidates } from "../src/radar/scan.ts";
import { poolMetrics } from "../src/liquidity/poolMetrics.ts";
import { isBase58Address } from "../src/solana/address.ts";
import { CoinGeckoClient } from "../src/sources/coingecko.ts";
import { handle } from "../src/worker.ts";
import { buildTokenReport } from "../src/api/token.ts";
import { fakeClock, fx } from "./helpers/fixtures.ts";

const SOL = "So11111111111111111111111111111111111111112";
const KEY = "cg-test-key-0123456789";
const TRENDING = fx("cg_discover_trending_pools");
const NEW = fx("cg_discover_new_pools");
const MULTI = fx("cg_tokens_multi");
const mintOf = (id: string) => id.replace(/^solana_/, "");
const baseMints = (b: any): string[] => b.data.map((p: any) => mintOf(p.relationships.base_token.data.id));

/** Pool page for `mint`: BONK fixture pools re-pointed at `mint`, optionally edited. */
function poolsFor(mint: string, n: number, edit: (a: any, i: number) => void = () => {}) {
  const src = fx("cg_token_pools").data;
  const data = Array.from({ length: n }, (_, i) => {
    const p = structuredClone(src[i % src.length]);
    p.attributes.address = `${mint.slice(0, 8)}Pool${i}`;
    p.relationships.base_token.data.id = `solana_${mint}`;
    p.relationships.quote_token.data.id = `solana_${SOL}`;
    edit(p.attributes, i);
    return p;
  });
  return { data };
}

interface Scenario {
  trending?: (page: number) => { status?: number; body: unknown };
  newPools?: (page: number) => { status?: number; body: unknown };
  multi?: (mints: string[]) => { status?: number; body: unknown };
  pools?: (mint: string, page: number) => { status?: number; body: unknown };
}

function setup(s: Scenario = {}) {
  const clock = fakeClock();
  const page = (u: URL) => Number(u.searchParams.get("page") ?? "1");
  // Router with URL-aware handlers; unmatched paths return 599.
  const calls: URL[] = [];
  const fetchImpl = async (raw: string) => {
    const u = new URL(raw);
    calls.push(u);
    let r: { status?: number; body: unknown };
    if (u.pathname.endsWith("/trending_pools")) r = (s.trending ?? ((p) => ({ body: p === 1 ? TRENDING : { data: [] } })))(page(u));
    else if (u.pathname.endsWith("/new_pools")) r = (s.newPools ?? ((p) => ({ body: p === 1 ? NEW : { data: [] } })))(page(u));
    else if (u.pathname.includes("/tokens/multi/")) {
      const mints = decodeURIComponent(u.pathname.split("/tokens/multi/")[1]!).split(",");
      r = (s.multi ?? (() => ({ body: { data: MULTI.data.filter((d: any) => mints.includes(d.attributes.address)) } })))(mints);
    } else if (/\/tokens\/[^/]+\/pools$/.test(u.pathname)) {
      const mint = u.pathname.split("/tokens/")[1]!.split("/")[0]!;
      r = (s.pools ?? ((m) => ({ body: poolsFor(m, 3) })))(mint, page(u));
    } else r = { status: 599, body: { error: "no route" } };
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
  };
  const cg = new CoinGeckoClient({ apiKey: KEY, fetchImpl, now: clock.now, sleep: clock.sleep });
  return { cg, calls, now: clock.now };
}

describe("radar discovery", () => {
  it("discovers mints from trending and new pools and records the source of each (1)", async () => {
    const { cg } = setup();
    const r = await buildRadar({ cg, limits: { maxCandidates: 50 } });
    expect(r.discoverySources.map((d) => [d.feed, d.status])).toEqual([["trending_pools", "ok"], ["new_pools", "ok"]]);
    const t = r.candidates.find((c) => c.mint === baseMints(TRENDING)[0])!;
    const n = r.candidates.find((c) => c.mint === baseMints(NEW)[0])!;
    expect(t.discoverySources).toEqual(["trending_pools"]);
    expect(n.discoverySources).toEqual(["new_pools"]);
    expect(r.candidates.every((c) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(c.mint))).toBe(true);
  });

  it("de-duplicates pools by address across feeds and pages (2)", async () => {
    const both = { data: [...TRENDING.data, TRENDING.data[0]], included: TRENDING.included };
    const { cg } = setup({ trending: (p) => ({ body: p <= 2 ? both : { data: [] } }), newPools: () => ({ body: TRENDING }) });
    const r = await buildRadar({ cg, limits: { discoveryPagesPerFeed: 2, maxCandidates: 50 } });
    expect(r.discoveryPoolCount).toBe(TRENDING.data.length);
  });

  it("de-duplicates mints: one candidate per mint, listing every feed that found it (3)", async () => {
    const { cg } = setup({ newPools: () => ({ body: TRENDING }) });
    const r = await buildRadar({ cg, limits: { maxCandidates: 50 } });
    const mints = r.candidates.map((c) => c.mint);
    expect(new Set(mints).size).toBe(mints.length);
    const first = r.candidates.find((c) => c.mint === baseMints(TRENDING)[0])!;
    expect(first.discoverySources).toEqual(["trending_pools", "new_pools"]);
  });

  it("excludes quote assets by mint allowlist, keeps both non-quote sides of a pair (4)", async () => {
    const { cg } = setup();
    const r = await buildRadar({ cg, limits: { maxCandidates: 50 } });
    expect(r.candidates.some((c) => c.mint in RADAR_EXCLUDED_MINTS)).toBe(false);
    // Fixture pool HSvdX4…/ANTBTZ… pairs two non-quote tokens: both become candidates.
    const pair = TRENDING.data.find((p: any) => !mintOf(p.relationships.quote_token.data.id).startsWith("So111"));
    expect(r.candidates.map((c) => c.mint)).toContain(mintOf(pair.relationships.quote_token.data.id));
    // A token whose SYMBOL looks like a quote asset is still a candidate: exclusion is by mint only.
    const fakeSol = r.candidates.find((c) => c.symbol === "sol");
    expect(fakeSol?.mint).not.toBe(SOL);
  });
});

describe("radar enrichment", () => {
  it("keeps missing token metadata and missing reserve/volume as null + unresolved, never 0 (5, 6)", async () => {
    const target = baseMints(TRENDING)[0]!;
    const { cg } = setup({
      multi: () => ({ body: { data: MULTI.data.filter((d: any) => d.attributes.address !== target) } }),
      trending: (p) => ({ body: p === 1 ? { data: TRENDING.data, included: TRENDING.included.filter((t: any) => mintOf(t.id) !== target) } : { data: [] } }),
    });
    const r = await buildRadar({ cg, limits: { maxCandidates: 50 } });
    const c = r.candidates.find((x) => x.mint === target)!;
    expect(c.name).toBeNull();
    expect(c.symbol).toBeNull();
    expect(c.coverage.metadataSource).toBeNull();
    expect(c.coverage.tokenSummary).toBe(false);
    expect(c.totalReserveUsd).toMatchObject({ value: null, level: "unresolved" });
    expect(c.volumeUsdH24).toMatchObject({ value: null, level: "unresolved" });
    expect(c.unresolved.map((u) => u.field)).toEqual(expect.arrayContaining(["tokenSummary", "name", "totalReserveUsd", "volumeUsdH24"]));
    // Live new-pool tokens report null total_reserve_in_usd in tokens/multi.
    const n = r.candidates.find((x) => x.mint === baseMints(NEW)[0])!;
    expect(n.coverage.metadataSource).toBe("tokens_multi");
    expect(n.totalReserveUsd.value).toBeNull();
  });

  it("excludes zero-reserve and negative-volume pools from turnover numerator and denominator (7, 8)", async () => {
    const { cg } = setup({
      pools: (m) => ({
        body: poolsFor(m, 3, (a, i) => {
          a.reserve_in_usd = ["100", "0", "100"][i];
          a.volume_usd = { ...a.volume_usd, h24: ["50", "1000000", "-40"][i] };
        }),
      }),
    });
    const r = await buildRadar({ cg, limits: { maxCandidates: 1 } });
    const t = r.candidates[0]!.turnoverH24!;
    expect(t.value).toEqual({ value: 0.5, includedPoolCount: 1, excludedPoolCount: 2 });
    expect(t.level).toBe("derived");
  });

  it("bounds pool pages and marks truncation; pool count is a lower bound (9)", async () => {
    const { cg, calls } = setup({ pools: (m, p) => ({ body: poolsFor(m, 20, (a) => (a.address = `${m.slice(0, 6)}p${p}${a.address}`)) }) });
    const r = await buildRadar({ cg, limits: { maxCandidates: 2, poolPagesPerCandidate: 2 } });
    const c = r.candidates[0]!;
    expect(c.coverage).toMatchObject({ poolPagesFetched: 2, truncated: true });
    expect(c.poolCount.value).toEqual({ count: 40, isLowerBound: true });
    expect(c.unresolved.map((u) => u.field)).toContain("pools");
    expect(calls.filter((u) => u.pathname.includes(`/tokens/${c.mint}/pools`))).toHaveLength(2);
  });

  it("degrades when a discovery source fails (10)", async () => {
    const { cg } = setup({ trending: () => ({ status: 500, body: { error: "boom" } }) });
    const r = await buildRadar({ cg, limits: { maxCandidates: 50 } });
    expect(r.discoverySources[0]).toMatchObject({ feed: "trending_pools", status: "failed", pagesFetched: 0 });
    expect(r.discoverySources[1]!.status).toBe("ok");
    expect(r.candidateCount).toBeGreaterThan(0);
    expect(r.candidates.every((c) => c.discoverySources.includes("new_pools"))).toBe(true);
    expect(r.unresolved.map((u) => u.field)).toContain("discovery.trending_pools");
    expect(JSON.stringify(r)).not.toContain(KEY);
  });

  it("returns partially enriched candidates when pools or summaries fail (11)", async () => {
    const bad = baseMints(TRENDING)[1]!;
    const { cg } = setup({
      pools: (m) => (m === bad ? { status: 429, body: { error: "rate" } } : { body: poolsFor(m, 3) }),
      multi: () => ({ status: 500, body: {} }),
    });
    const r = await buildRadar({ cg, limits: { maxCandidates: 4 } });
    expect(r.candidateCount).toBe(4);
    const c = r.candidates.find((x) => x.mint === bad)!;
    expect(c.coverage.poolsFetchFailed).toBe(true);
    expect(c.concentration).toBeNull();
    expect(c.turnoverH24).toBeNull();
    expect(c.poolCount.value.count).toBeNull();
    expect(c.name).not.toBeNull(); // fell back to discovery include metadata
    expect(c.coverage.metadataSource).toBe("discovery_include");
    const ok = r.candidates.find((x) => x.mint !== bad)!;
    expect(ok.concentration?.tvl.level).toBe("derived");
    expect(r.unresolved.some((u) => u.field.startsWith("tokensMulti"))).toBe(true);
  });

  it("returns an empty list, not invented candidates, when discovery yields nothing (12)", async () => {
    const { cg, calls } = setup({ trending: () => ({ body: { data: [] } }), newPools: () => ({ status: 503, body: {} }) });
    const r = await buildRadar({ cg });
    expect(r.candidateCount).toBe(0);
    expect(r.candidates).toEqual([]);
    expect(calls.some((u) => u.pathname.includes("/tokens/"))).toBe(false);
  });
});

describe("radar contract", () => {
  it("carries evidence level and provenance on every source-backed and derived value (13)", async () => {
    const { cg } = setup();
    const r = await buildRadar({ cg, limits: { maxCandidates: 3 } });
    for (const c of r.candidates) {
      for (const e of [c.referencePriceUsd, c.totalReserveUsd, c.volumeUsdH24, c.poolCount, c.concentration!.tvl, c.concentration!.volume, c.turnoverH24!]) {
        expect(["aggregator_report", "derived", "unresolved"]).toContain(e.level);
        if (e.level !== "unresolved") {
          expect(e.provenance.length).toBeGreaterThan(0);
          for (const p of e.provenance) {
            expect(p.requestUrl.startsWith("https://pro-api.coingecko.com/")).toBe(true);
            expect(p.fetchedAt).toMatch(/Z$/);
          }
        }
      }
    }
    expect(r.discoverySources.every((d) => d.provenance.length === 1)).toBe(true);
    expect(JSON.stringify(r)).not.toContain(KEY);
  });

  it("caps candidates and keeps upstream requests within the documented bound (14)", async () => {
    const { cg, calls } = setup();
    const r = await buildRadar({ cg, limits: { maxCandidates: 5 } });
    expect(r.candidateCount).toBe(5);
    expect(r.candidatesTruncated).toBe(true);
    expect(r.eligibleMintCount).toBeGreaterThan(5);
    expect(r.upstreamRequestBound).toBe(2 + 1 + 5);
    expect(calls.length).toBeLessThanOrEqual(r.upstreamRequestBound);
    expect(r.requestsIssued).toBe(calls.length);
    expect(maxUpstreamRequests(clampLimits())).toBe(33);
    expect(clampLimits({ maxCandidates: 10_000, poolPagesPerCandidate: 99, discoveryPagesPerFeed: 99 })).toEqual(HARD_RADAR_LIMITS);
    expect(maxUpstreamRequests(HARD_RADAR_LIMITS)).toBe(108);
  });

  it("produces no composite score and only independent sortable fields (15)", async () => {
    const { cg } = setup();
    const r = await buildRadar({ cg, limits: { maxCandidates: 50 } });
    const keys = new Set<string>();
    const walk = (v: unknown) => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) (keys.add(k), walk(x));
    };
    walk(r);
    expect([...keys].filter((k) => /score|risk|rating|grade|safe/i.test(k))).toEqual([]);
    const byTvl = sortCandidates(r.candidates, "tvl", "desc");
    const vals = byTvl.map((c) => c.totalReserveUsd.value);
    const firstNull = vals.indexOf(null);
    expect(vals.slice(firstNull).every((v) => v === null)).toBe(true); // nulls last
    const nonNull = vals.slice(0, firstNull) as number[];
    expect([...nonNull].sort((a, b) => b - a)).toEqual(nonNull);
    expect(() => sortCandidates(r.candidates, "riskScore")).toThrow(BadSortError);
  });

  it("calls only CoinGecko: no Jupiter, RPC, signing or submission (16)", async () => {
    const { cg, calls } = setup();
    await buildRadar({ cg, limits: { maxCandidates: 50 } });
    expect(new Set(calls.map((u) => u.host))).toEqual(new Set(["pro-api.coingecko.com"]));
    const src = readFileSync(new URL("../src/radar/scan.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/from "\.\.\/sources\/jupiter|from "\.\.\/solana\/mint|sendTransaction|signTransaction|\/execute|swap\/v2/);
  });
});

describe("worker /api/radar", () => {
  it("rejects an unknown sort field with 400 before any upstream call", async () => {
    const res = await handle(new Request("https://x/api/radar?sort=riskScore"), { COINGECKO_API_KEY: "k" });
    expect(res.status).toBe(400);
    const res2 = await handle(new Request("https://x/api/radar?sort=tvl&order=sideways"), { COINGECKO_API_KEY: "k" });
    expect(res2.status).toBe(400);
  });
});

/* ---------------- PR #4 review corrections ---------------- */

describe("pool de-duplication (one distinct set for every metric)", () => {
  const pool = (poolId: string, reserveUsd: number | null, h24: number | null): any => ({
    poolId, name: null, dex: null, baseMint: "M", quoteMint: SOL, reserveUsd,
    volumeUsd: { h1: null, h6: null, h24 }, createdAt: null, baseTokenPriceUsd: null,
  });
  const P = [{ source: "coingecko" as const, requestUrl: "https://pro-api.coingecko.com/x", fetchedAt: "2026-12-12T00:00:00.000Z", fromCache: false }];
  const strip = (m: ReturnType<typeof poolMetrics>) => ({
    tvl: (({ duplicatePoolCount, duplicatePoolIds, inputPoolCount, ...v }) => v)(m.concentration.tvl.value),
    vol: (({ duplicatePoolCount, duplicatePoolIds, inputPoolCount, ...v }) => v)(m.concentration.volumeH24.value),
    turnover: m.aggregateTurnoverH24.value,
    distinct: m.distinctPoolCount,
  });
  const base = [pool("A", 100, 50), pool("B", 300, 30), pool("Z", 0, 10)];

  it("an identical duplicate row changes no metric", () => {
    const m0 = poolMetrics(base, P);
    const m1 = poolMetrics([...base, pool("A", 100, 50)], P);
    expect(strip(m1)).toEqual(strip(m0));
    expect(m1.duplicateRowCount).toBe(1);
    expect(m1.concentration.tvl.value.duplicatePoolIds).toEqual(["A"]);
  });

  it("a conflicting duplicate row (different reserve and volume) is ignored; first occurrence wins", () => {
    const m0 = poolMetrics(base, P);
    const m1 = poolMetrics([...base, pool("A", 1_000_000, 9_999_999), pool("B", 0, -5)], P);
    expect(strip(m1)).toEqual(strip(m0));
    expect(m1.duplicateRowCount).toBe(2);
    // turnover = (50 + 30) / (100 + 300): zero-reserve Z excluded, duplicates unused.
    expect(m1.aggregateTurnoverH24.value).toEqual({ value: 0.2, includedPoolCount: 2, excludedPoolCount: 1 });
  });

  it("included/excluded counts are over distinct pools", () => {
    const m = poolMetrics([...base, pool("Z", 0, 10), pool("Z", 5, 5), pool("A", 100, 50)], P);
    expect(m.distinctPoolCount).toBe(3);
    expect(m.aggregateTurnoverH24.value.includedPoolCount + m.aggregateTurnoverH24.value.excludedPoolCount).toBe(3);
    expect(m.concentration.tvl.value.includedPoolCount + m.concentration.tvl.value.excludedPoolCount).toBe(3);
    expect(m.concentration.volumeH24.value.includedPoolCount).toBe(3);
  });

  it("radar pool count uses distinct pools; raw rows stay in coverage", async () => {
    const { cg } = setup({
      pools: (m) => {
        const body = poolsFor(m, 3);
        body.data.push(structuredClone(body.data[0]), structuredClone(body.data[1]));
        body.data[4].attributes.reserve_in_usd = "999999999";
        return { body };
      },
    });
    const r = await buildRadar({ cg, limits: { maxCandidates: 1 } });
    const c = r.candidates[0]!;
    expect(c.poolCount.value.count).toBe(3);
    expect(c.coverage).toMatchObject({ poolsFetched: 5, duplicatePoolRows: 2 });
    expect(c.concentration!.tvl.value.includedPoolCount).toBe(3);
    expect(c.turnoverH24!.value.includedPoolCount + c.turnoverH24!.value.excludedPoolCount).toBe(3);
  });
});

describe("round-robin selection across feeds", () => {
  it("includes new-pool candidates even when trending alone could fill the limit", async () => {
    const tMints = new Set(baseMints(TRENDING));
    const newOnly = baseMints(NEW).filter((m) => !tMints.has(m));
    const { cg } = setup();
    const r = await buildRadar({ cg, limits: { maxCandidates: 4 } });
    // Trending alone has >= 4 eligible mints.
    expect(r.eligibleMintsByFeed.trending_pools).toBeGreaterThanOrEqual(4);
    expect(newOnly.length).toBeGreaterThan(0);
    expect(r.candidateCount).toBe(4);
    expect(r.selectedByFeed.trending_pools).toBeGreaterThan(0);
    expect(r.selectedByFeed.new_pools).toBeGreaterThan(0);
    // Interleaved: trending[0], new[0], trending[1], new[1].
    expect(r.candidates.map((c) => c.discoverySources[0])).toEqual(["trending_pools", "new_pools", "trending_pools", "new_pools"]);
    expect(r.candidates.map((c) => c.selectionOrder)).toEqual([0, 1, 2, 3]);
    expect(r.unresolved.find((u) => u.field === "candidates")?.reason).toMatch(/beyond maxCandidates=4/);
  });

  it("de-duplicates a mint found by both feeds and keeps both labels; first-seen order is kept separately", async () => {
    const { cg } = setup({ newPools: () => ({ body: TRENDING }) });
    const r = await buildRadar({ cg, limits: { maxCandidates: 50 } });
    const mints = r.candidates.map((c) => c.mint);
    expect(new Set(mints).size).toBe(mints.length);
    expect(r.candidates[0]!.discoverySources).toEqual(["trending_pools", "new_pools"]);
    expect(r.candidates.map((c) => c.discoveryOrder)).toEqual([...r.candidates.map((c) => c.discoveryOrder)].sort((a, b) => a - b));
  });
});

describe("radar exclusion registry (D17)", () => {
  const WBTC = "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh";
  /** Discovery page with one pool per [base, symbol, name] (quote SOL). */
  const page = (toks: [string, string, string][]) => ({
    data: toks.map(([mint], i) => ({
      id: `solana_P${i}`, type: "pool",
      attributes: { address: `RegistryPool${i}`, name: null, reserve_in_usd: "1000", volume_usd: { h24: "10" } },
      relationships: { base_token: { data: { id: `solana_${mint}` } }, quote_token: { data: { id: `solana_${SOL}` } } },
    })),
    included: toks.map(([mint, symbol, name]) => ({ id: `solana_${mint}`, type: "token", attributes: { address: mint, symbol, name } })),
  });

  it("excludes verified BTC wrappers by mint and reports them; same-symbol and bridged long-tail tokens stay eligible", async () => {
    const fakeWbtc = "WBTCfake1111111111111111111111111111111111";
    const bridged = "Brdg3dLongTai1111111111111111111111111111";
    const { cg } = setup({
      trending: (p) => ({ body: p === 1 ? page([[WBTC, "WBTC", "Wrapped BTC (Wormhole)"], [fakeWbtc, "WBTC", "Not Wrapped BTC"], [bridged, "FOO", "Foo Token (Wormhole)"]]) : { data: [] } }),
      newPools: () => ({ body: { data: [] } }),
      multi: () => ({ body: { data: [] } }),
    });
    const r = await buildRadar({ cg });
    const mints = r.candidates.map((c) => c.mint);
    expect(mints).not.toContain(WBTC);
    expect(mints).toContain(fakeWbtc);
    expect(r.candidates.find((c) => c.mint === fakeWbtc)?.symbol).toBe("WBTC");
    expect(mints).toContain(bridged);
    expect(r.excludedMintsSeen).toContainEqual({ mint: WBTC, symbol: "WBTC", category: "btc_wrapper", occurrences: 1 });
    expect(r.excludedMintsSeen.map((e) => e.mint)).toContain(SOL);
  });

  it("keeps WSOL/USDC/USDT and the verified BTC wrappers in the registry; 21BTC is not listed", () => {
    for (const m of ["So11111111111111111111111111111111111111112", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"]) {
      expect(RADAR_EXCLUDED_MINTS[m]?.category).toBe("quote_asset");
    }
    expect(Object.values(RADAR_EXCLUDED_MINTS).filter((e) => e.category === "btc_wrapper").map((e) => e.symbol).sort()).toEqual(["WBTC", "cbBTC", "tBTC", "xBTC", "zBTC"].sort());
    for (const [mint, e] of Object.entries(RADAR_EXCLUDED_MINTS)) {
      expect(isBase58Address(mint)).toBe(true);
      expect(e.verification.length).toBeGreaterThan(0);
    }
    expect(isRadarExcluded("21BTCo9hWHjGYYUQQLqjLgDBxjcn8vDt4Zic7TB3UbNE")).toBe(false);
  });

  it("Token Detail still analyses an excluded mint", async () => {
    const fail = async () => { throw new Error("offline"); };
    const r = await buildTokenReport(WBTC, { cg: { token: fail, tokenInfo: fail, tokenPools: fail }, rpc: { mintFacts: fail }, jupiter: { order: fail } } as any);
    expect(r.mint).toBe(WBTC); // accepted and analysed (sources degrade to unresolved), not rejected
    const src = readFileSync(new URL("../src/api/token.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/RADAR_EXCLUDED_MINTS|isRadarExcluded/);
  });
});

describe("sort scope caveat", () => {
  it("states that sorting covers only the selected candidates", async () => {
    const { cg } = setup();
    const r = await buildRadar({ cg, limits: { maxCandidates: 3 } });
    expect(r.caveats).toContain(SORT_SCOPE_CAVEAT);
    expect(r.selectionPolicy).toMatch(/Round-robin/);
  });
});
