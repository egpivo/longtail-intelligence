import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BadRequestError, buildTokenReport, LABELS, type TokenDeps } from "../src/api/token.ts";
import { evidence } from "../src/evidence/build.ts";
import { MintLookupError, parseMintAccount } from "../src/solana/mint.ts";
import { parsePool, parseToken, parseTokenInfo } from "../src/sources/coingecko.ts";
import { depsFor, handle } from "../src/worker.ts";
import { BONK, fx } from "./helpers/fixtures.ts";

const P = (source: any) => [{ source, requestUrl: "https://x/", fetchedAt: "2026-12-12T00:00:00.000Z", fromCache: false }];

function deps(over: Partial<TokenDeps> = {}) {
  const quotes: any[] = [];
  const d: TokenDeps = {
    rpc: { mintFacts: async () => evidence(parseMintAccount(BONK, fx("rpc_mint_spl_bonk")), "rpc_observation", P("solana_rpc")) },
    cg: {
      token: async () => evidence(parseToken(fx("cg_token")), "aggregator_report", P("coingecko")),
      tokenInfo: async () => evidence(parseTokenInfo(fx("cg_token_info")), "aggregator_report", P("coingecko")),
      tokenPools: async () => {
        const pools = fx("cg_token_pools").data.map(parsePool);
        return evidence({ pools: [...pools, pools[0]], pagesFetched: 1, truncated: false }, "aggregator_report", P("coingecko"));
      },
    },
    jupiter: { order: async (q) => (quotes.push(q), { ok: true, body: fx("jup_order_bonk_usdc"), provenance: P("jupiter")[0]! }) },
    rungsUsd: [100, 1000],
    now: () => new Date("2026-12-12T00:00:00Z"),
    ...over,
  };
  return { d, quotes };
}

describe("buildTokenReport", () => {
  it("assembles mint facts, pools, labelled concentration, turnover and ladder", async () => {
    const { d, quotes } = deps();
    const r = await buildTokenReport(BONK, d);
    expect(r.mintFacts?.value.decimals).toBe(5);
    expect(r.pools?.value.rows.length).toBeGreaterThan(0);
    expect(r.concentration?.tvl.value.label).toBe(LABELS.tvl);
    expect(r.concentration?.tvl.value.duplicatePoolCount).toBe(1);
    expect(r.concentration?.volumeH24.value.basis).toBe("volume");
    expect(r.referencePrice?.value.mint).toBe(BONK);
    expect(r.referencePrice?.level).toBe("aggregator_report");
    expect(r.exitLadder?.mode).toBe("quoted");
    expect(quotes).toHaveLength(2);
    expect(r.scope.join(" ")).toMatch(/not measured/);
  });

  it("rejects a malformed mint before any request", async () => {
    await expect(buildTokenReport("not-a-mint!", deps().d)).rejects.toThrow(BadRequestError);
  });

  it("stops before quoting when the address is not a mint", async () => {
    const { d, quotes } = deps({ rpc: { mintFacts: async () => { throw new MintLookupError("not_a_mint", "nope"); } } });
    const r = await buildTokenReport(BONK, d);
    expect(quotes).toHaveLength(0);
    expect(r.exitLadder).toBeNull();
    expect(r.unresolved[0]!.reason).toMatch(/not_a_mint/);
  });

  it("degrades to unresolved fields when a source fails, without failing the report", async () => {
    const { d } = deps({
      cg: {
        token: async () => { throw new Error("HTTP 429"); },
        tokenInfo: async () => { throw new Error("HTTP 429"); },
        tokenPools: async () => { throw new Error("HTTP 429"); },
      },
    });
    const r = await buildTokenReport(BONK, d);
    expect(r.pools).toBeNull();
    expect(r.exitLadder?.mode).toBe("screening_only");
    expect(r.unresolved.map((u) => u.field)).toEqual(expect.arrayContaining(["token", "pools", "referencePrice", "ladder"]));
  });

  it("flags CoinGecko/RPC decimals disagreement and uses RPC", async () => {
    const { d } = deps({
      cg: { ...deps().d.cg, token: async () => evidence({ ...parseToken(fx("cg_token")), decimals: 9 }, "aggregator_report", P("coingecko")) },
    });
    const r = await buildTokenReport(BONK, d);
    expect(r.unresolved.find((u) => u.field === "decimals")?.reason).toMatch(/RPC value used/);
  });
});

describe("aggregate turnover", () => {
  it("excludes pools with missing volume or reserve instead of treating them as 0", async () => {
    const base = fx("cg_token_pools").data.map(parsePool);
    const a = { ...base[0], poolId: "A", reserveUsd: 100, volumeUsd: { ...base[0].volumeUsd, h24: 50 } };
    const b = { ...base[1], poolId: "B", reserveUsd: 100, volumeUsd: { ...base[1].volumeUsd, h24: null } };
    const { d } = deps({ cg: { ...deps().d.cg, tokenPools: async () => evidence({ pools: [a, b], pagesFetched: 1, truncated: false }, "aggregator_report", P("coingecko")) } });
    const r = await buildTokenReport(BONK, d);
    // Old behaviour: 50 / 200 = 0.25. Correct: 50 / 100 over the one complete pool.
    expect(r.aggregateTurnoverH24?.value).toEqual({ value: 0.5, includedPoolCount: 1, excludedPoolCount: 1 });
    expect(r.aggregateTurnoverH24?.caveats.join(" ")).toMatch(/excluded/);
  });

  const run = async (pools: any[]) => {
    const { d } = deps({ cg: { ...deps().d.cg, tokenPools: async () => evidence({ pools, pagesFetched: 1, truncated: false }, "aggregator_report", P("coingecko")) } });
    return (await buildTokenReport(BONK, d)).aggregateTurnoverH24!;
  };
  const row = (id: string, reserveUsd: number | null, h24: number | null) => {
    const b = parsePool(fx("cg_token_pools").data[0]);
    return { ...b, poolId: id, reserveUsd, volumeUsd: { ...b.volumeUsd, h24 } };
  };

  it("excludes a zero-reserve pool with positive volume from numerator and denominator", async () => {
    const t = await run([row("A", 100, 50), row("Z", 0, 1_000_000)]);
    expect(t.value).toEqual({ value: 0.5, includedPoolCount: 1, excludedPoolCount: 1 });
  });

  it("excludes a negative-volume pool", async () => {
    const t = await run([row("A", 100, 50), row("N", 100, -40)]);
    expect(t.value).toEqual({ value: 0.5, includedPoolCount: 1, excludedPoolCount: 1 });
  });

  it("is unresolved with null value when every row is invalid", async () => {
    const t = await run([row("Z", 0, 10), row("N", 100, -1), row("M", Number.NaN, 5), row("I", 100, Number.POSITIVE_INFINITY)]);
    expect(t.value).toEqual({ value: null, includedPoolCount: 0, excludedPoolCount: 4 });
    expect(t.level).toBe("unresolved");
  });

  it("is unresolved when no pool has both values", async () => {
    const base = fx("cg_token_pools").data.map(parsePool);
    const b = { ...base[0], poolId: "B", reserveUsd: null };
    const { d } = deps({ cg: { ...deps().d.cg, tokenPools: async () => evidence({ pools: [b], pagesFetched: 1, truncated: false }, "aggregator_report", P("coingecko")) } });
    const r = await buildTokenReport(BONK, d);
    expect(r.aggregateTurnoverH24?.value.value).toBeNull();
    expect(r.aggregateTurnoverH24?.level).toBe("unresolved");
  });
});

describe("labels (AC3)", () => {
  it("never presents TVL or volume concentration as capacity or executable depth", () => {
    for (const label of [LABELS.tvl, LABELS.volume]) {
      expect(label).toMatch(/Not executable depth/);
      expect(label.toLowerCase()).not.toMatch(/(?<!not )executable capacity|capacity-weighted/);
    }
  });
});

describe("worker", () => {
  it("reuses clients across requests so cache and rate limit are shared", () => {
    const env = { COINGECKO_API_KEY: "test-key" };
    const a = depsFor(env);
    expect(depsFor(env)).toBe(a);
    expect(depsFor(env).jupiter).toBe(a.jupiter);
  });

  const env = { COINGECKO_API_KEY: "k" };
  it("returns 400 for a malformed mint, 404 for unknown routes, 405 for POST", async () => {
    expect((await handle(new Request("https://x/api/token/bad!"), env)).status).toBe(400);
    expect((await handle(new Request("https://x/nope"), env)).status).toBe(404);
    expect((await handle(new Request("https://x/api/token/a", { method: "POST" }), env)).status).toBe(405);
  });
  it("returns a generic 500 without configuration details", async () => {
    const res = await handle(new Request(`https://x/api/token/${BONK}`), { COINGECKO_API_KEY: "" });
    expect(res.status).toBe(500);
    expect(await res.text()).not.toMatch(/COINGECKO|key/i);
  });
});

describe("no transaction path (AC8)", () => {
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : [join(dir, f)]));
  it("has no signing, sending, /execute or /build calls in src", () => {
    for (const f of files("src")) {
      const code = readFileSync(f, "utf8").replace(/\/\/.*$|\/\*[\s\S]*?\*\//gm, "");
      expect(code, f).not.toMatch(/sendTransaction|sendRawTransaction|signTransaction|signAllTransactions|swap\/v2\/execute|swap\/v2\/build|["']taker["']/);
    }
  });
});
