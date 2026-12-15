/**
 * Evaluation harness for the research tools (Tool A quote audit, Tool B market surface).
 * Deterministic fixtures only: synthetic ladders (labelled), recorded CoinGecko/RPC/Jupiter
 * fixtures through the real builders, and the reproducible live snapshot in docs/evidence.
 */
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildTokenReport, type TokenDeps, type TokenReport } from "../src/api/token.ts";
import { validateModelReport } from "../src/agent/report.ts";
import { buildExecutionFacts, pctDisplay } from "../src/agent/tools/executionFacts.ts";
import { assessMarketSurface, MintMismatchError } from "../src/agent/tools/marketSurface.ts";
import { auditExitQuoteLadder } from "../src/agent/tools/quoteAudit.ts";
import { evidence } from "../src/evidence/build.ts";
import type { LadderResult, LadderRungResult } from "../src/quotes/ladder.ts";
import { parseMintAccount } from "../src/solana/mint.ts";
import { parsePool, parseToken, parseTokenInfo } from "../src/sources/coingecko.ts";
import { BONK, fx } from "./helpers/fixtures.ts";

const P = (source: any) => [{ source, requestUrl: "https://example.invalid/x", fetchedAt: "2026-12-12T00:00:00.000Z", fromCache: false }];
const T = (s: number) => new Date(Date.parse("2026-12-12T00:00:00Z") + s * 1000).toISOString();
const MID = "So11111111111111111111111111111111111111112";

/** Synthetic rung (test-only). in/out are raw integer strings. */
function rung(o: Partial<LadderRungResult> & { notionalUsd: number; inAmountRaw: string; outAmountRaw: string | null }): LadderResult["rungs"][number] {
  const v: LadderRungResult = {
    minOutAmountRaw: o.outAmountRaw, effectivePrice: null, priceImpact: null, router: "metis", routeLabels: [], routeHops: 1, contextSlot: null, requestId: null, quotedAt: T(0),
    ammRoute: true, routerKind: "amm", valueRetention: null, degradationVsFirst: null, distinctVenues: ["Raydium"], intermediateMints: [], failureReason: null, ...o,
  };
  return evidence(v, o.outAmountRaw === null ? "unresolved" : "quote_observation", P("jupiter"));
}
const ladder = (rungs: LadderResult["rungs"]): LadderResult => ({ mode: "quoted", inputMint: BONK, outputMint: "USDC", rungs, unresolved: [] });

function deps(over: Partial<TokenDeps> = {}): TokenDeps {
  return {
    rpc: { mintFacts: async () => evidence(parseMintAccount(BONK, fx("rpc_mint_spl_bonk")), "rpc_observation", P("solana_rpc")) },
    cg: {
      token: async () => evidence(parseToken(fx("cg_token")), "aggregator_report", P("coingecko")),
      tokenInfo: async () => evidence(parseTokenInfo(fx("cg_token_info")), "aggregator_report", P("coingecko")),
      tokenPools: async () => evidence({ pools: fx("cg_token_pools").data.map(parsePool), pagesFetched: 1, truncated: false }, "aggregator_report", P("coingecko")),
    },
    jupiter: { order: async () => ({ ok: true, body: fx("jup_order_bonk_usdc"), provenance: P("jupiter")[0]! }) },
    rungsUsd: [100, 1000],
    now: () => new Date("2026-12-12T00:00:00Z"),
    ...over,
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("Tool A: auditExitQuoteLadder", () => {
  it("derives output rate and deterioration with exact integer arithmetic", () => {
    // Rates: 2/1, then 19/10 → deterioration exactly 5%.
    const a = auditExitQuoteLadder(ladder([rung({ notionalUsd: 100, inAmountRaw: "1000000000000000000", outAmountRaw: "2000000000000000000" }), rung({ notionalUsd: 1000, inAmountRaw: "10000000000000000000", outAmountRaw: "19000000000000000000" })]));
    expect(a.rungs.map((r) => r.outputRate)).toEqual([2, 1.9]);
    expect(a.rungs[1]!.deteriorationVsBaseline).toBe(0.05);
    expect(a.rungs[0]!.deteriorationVsBaseline).toBe(0);
    expect(a.baselineNotionalUsd).toBe(100);
  });

  it("scenario: API impact sign mismatch is a diagnostic; the API value is not overwritten", () => {
    // Output rate gets worse by 10%, but the API reports a smaller loss than at the baseline.
    const a = auditExitQuoteLadder(ladder([
      rung({ notionalUsd: 100, inAmountRaw: "100", outAmountRaw: "1000", priceImpact: -0.02 }),
      rung({ notionalUsd: 1000, inAmountRaw: "1000", outAmountRaw: "9000", priceImpact: 0.03 }),
    ]));
    const r = a.rungs[1]!;
    expect(r.derivedDirection).toBe("worse");
    expect(r.apiDirection).toBe("better");
    expect(r.directionMismatch).toBe(true);
    expect(r.apiPriceImpact).toBe(0.03);
    expect(a.directionMismatches).toEqual([1000]);
    expect(a.apiReportsGain).toEqual([1000]);
    expect(a.notes.join(" ")).toMatch(/opposite directions/);
  });

  it("agreeing directions are not flagged (numerical equality is not required)", () => {
    const a = auditExitQuoteLadder(ladder([
      rung({ notionalUsd: 100, inAmountRaw: "100", outAmountRaw: "1000", priceImpact: -0.001 }),
      rung({ notionalUsd: 1000, inAmountRaw: "1000", outAmountRaw: "9000", priceImpact: -0.25 }),
    ]));
    expect(a.rungs[1]!.directionMismatch).toBe(false);
    expect(a.rungs[1]!.apiDirection).toBe("worse");
  });

  it("scenario: high route complexity with low output deterioration stay separate", () => {
    const a = auditExitQuoteLadder(ladder([
      rung({ notionalUsd: 100, inAmountRaw: "100", outAmountRaw: "100000", routeHops: 1, distinctVenues: ["Raydium"] }),
      rung({ notionalUsd: 1000, inAmountRaw: "1000", outAmountRaw: "999800", routeHops: 4, distinctVenues: ["Raydium", "Orca", "Meteora", "Phoenix"], intermediateMints: [MID] }),
    ]));
    expect(a.routeComplexity.maxRouteHops).toBe(4);
    expect(a.rungs[1]!.deteriorationVsBaseline).toBeCloseTo(0.0002, 12);
    expect(a.rungs[1]!.derivedDirection).toBe("worse");
    expect(a.routeComplexity.changesBySize[0]!.changes).toEqual(["routeHops", "venues", "intermediateMints"]);
    expect(a.routeComplexity.intermediateMints).toEqual([MID]);
  });

  it("scenario: low route complexity with high output deterioration", () => {
    const a = auditExitQuoteLadder(ladder([
      rung({ notionalUsd: 100, inAmountRaw: "100", outAmountRaw: "100000" }),
      rung({ notionalUsd: 10000, inAmountRaw: "10000", outAmountRaw: "6000000" }),
    ]));
    expect(a.routeComplexity.maxRouteHops).toBe(1);
    expect(a.routeComplexity.changesBySize).toEqual([]);
    expect(a.rungs[1]!.deteriorationVsBaseline).toBe(0.4);
  });

  it("scenario: failed rung stays null with its reason; nothing is interpolated; baseline is the first success", () => {
    const a = auditExitQuoteLadder(ladder([
      rung({ notionalUsd: 100, inAmountRaw: "100", outAmountRaw: null, failureReason: "HTTP 400: no route" }),
      rung({ notionalUsd: 1000, inAmountRaw: "1000", outAmountRaw: "9000" }),
      rung({ notionalUsd: 10000, inAmountRaw: "10000", outAmountRaw: null, failureReason: "timeout" }),
      rung({ notionalUsd: 50000, inAmountRaw: "50000", outAmountRaw: "400000" }),
    ]));
    expect(a.baselineNotionalUsd).toBe(1000);
    expect(a.rungs.filter((r) => r.status === "failed").map((r) => [r.notionalUsd, r.failureReason, r.outputRate, r.deteriorationVsBaseline])).toEqual([
      [100, "HTTP 400: no route", null, null],
      [10000, "timeout", null, null],
    ]);
    expect(a.failedCount).toBe(2);
    expect(a.rungs.find((r) => r.notionalUsd === 50000)!.deteriorationVsBaseline).toBeCloseTo(1 - 8 / 9, 11);
  });

  it("scenario: missing slots → same-state comparison explicitly unavailable", () => {
    const a = auditExitQuoteLadder(ladder([rung({ notionalUsd: 100, inAmountRaw: "1", outAmountRaw: "1", contextSlot: 5 }), rung({ notionalUsd: 1000, inAmountRaw: "1", outAmountRaw: "1", contextSlot: null })]));
    expect(a.timing.slotsAvailable).toBe(false);
    expect(a.timing.slotSpan).toBeNull();
    expect(a.notes.join(" ")).toMatch(/same-state comparison across rungs cannot be established/);
    const b = auditExitQuoteLadder(ladder([rung({ notionalUsd: 100, inAmountRaw: "1", outAmountRaw: "1", contextSlot: 5 }), rung({ notionalUsd: 1000, inAmountRaw: "1", outAmountRaw: "1", contextSlot: 9 })]));
    expect(b.timing).toMatchObject({ slotsAvailable: true, slotSpan: 4 });
  });

  it("scenario: excessive quote-time span is flagged with its threshold", () => {
    const a = auditExitQuoteLadder(ladder([rung({ notionalUsd: 100, inAmountRaw: "1", outAmountRaw: "1", quotedAt: T(0) }), rung({ notionalUsd: 1000, inAmountRaw: "1", outAmountRaw: "1", quotedAt: T(40) })]));
    expect(a.timing).toMatchObject({ spanMs: 40_000, maxSpanMs: 15_000, spanExceedsMax: true });
    expect(auditExitQuoteLadder(ladder([rung({ notionalUsd: 100, inAmountRaw: "1", outAmountRaw: "1", quotedAt: T(0) })])).timing.spanExceedsMax).toBe(false);
  });

  it("screening_only ladder: nothing to audit, stated explicitly", () => {
    const a = auditExitQuoteLadder({ mode: "screening_only", inputMint: BONK, outputMint: "USDC", rungs: [], unresolved: [] });
    expect(a.quotedCount).toBe(0);
    expect(a.baselineNotionalUsd).toBeNull();
    expect(a.notes[0]).toMatch(/screening_only/);
  });

  it("recorded live snapshot (docs/evidence): router switch detected, directions agree, slots unavailable", () => {
    const snap = JSON.parse(readFileSync("docs/evidence/token_NV2RYH95_20261212T110201Z.json", "utf8")) as TokenReport;
    const a = auditExitQuoteLadder(snap.exitLadder!);
    expect(a.quotedCount).toBe(5);
    expect(a.directionMismatches).toEqual([]);
    expect(a.routeComplexity.changesBySize[0]).toMatchObject({ fromNotionalUsd: 100, toNotionalUsd: 1000 });
    expect(a.routeComplexity.changesBySize[0]!.changes).toContain("router");
    expect(a.timing.slotsAvailable).toBe(false);
    // Raw-integer deterioration agrees in sign with the existing float degradationVsFirst.
    for (const r of a.rungs.slice(1)) expect(Math.sign(r.deteriorationVsBaseline!)).toBe(Math.sign(snap.exitLadder!.rungs.find((x) => x.value.notionalUsd === r.notionalUsd)!.value.degradationVsFirst!));
  });
});

describe("Tool B: assessMarketSurface", () => {
  it("full report: every stage populated separately; settlement not requested; no score", async () => {
    const r = await buildTokenReport(BONK, deps());
    const s = assessMarketSurface(BONK, r);
    expect(s.mintIdentity.status).toBe("rpc_verified");
    expect(s.poolSurface.status).toBe("pools_observed");
    expect(s.historicalActivity.status).toBe("activity_reported");
    expect(["quotes_available", "partial"]).toContain(s.executionAccess.status);
    expect(s.settlement.status).toBe("not_requested");
    expect(JSON.stringify(s)).not.toMatch(/"score"|"rating"|"safe"\s*:/i);
    for (const st of [s.mintIdentity, s.poolSurface, s.historicalActivity, s.executionAccess, s.settlement]) expect(st.doesNotProve.length).toBeGreaterThan(0);
  });

  it("scenario: duplicate pool observations are counted, not double-counted", async () => {
    const pools = fx("cg_token_pools").data.map(parsePool);
    const r = await buildTokenReport(BONK, deps({ cg: { ...deps().cg, tokenPools: async () => evidence({ pools: [...pools, pools[0], pools[1]], pagesFetched: 1, truncated: false }, "aggregator_report", P("coingecko")) } }));
    const s = assessMarketSurface(BONK, r);
    expect(s.poolSurface.detail).toMatchObject({ distinctPools: pools.length, rowsFetched: pools.length + 2, duplicatePoolRows: 2 });
  });

  it("scenario: verified mint without observed pools", async () => {
    const r = await buildTokenReport(BONK, deps({ cg: { ...deps().cg, tokenPools: async () => evidence({ pools: [], pagesFetched: 1, truncated: false }, "aggregator_report", P("coingecko")) } }));
    const s = assessMarketSurface(BONK, r);
    expect(s.mintIdentity.status).toBe("rpc_verified");
    expect(s.poolSurface.status).toBe("no_pools_observed");
    expect(s.notes.join(" ")).toMatch(/valid mint does not show that a market has formed/);
  });

  it("scenario: observed pools without historical activity", async () => {
    const pools = fx("cg_token_pools").data.map(parsePool).map((p: any) => ({ ...p, volumeUsd: { h1: 0, h6: 0, h24: 0 } }));
    const tok = parseToken(fx("cg_token"));
    const r = await buildTokenReport(BONK, deps({
      cg: { ...deps().cg, token: async () => evidence({ ...tok, volumeUsdH24: 0 }, "aggregator_report", P("coingecko")), tokenPools: async () => evidence({ pools, pagesFetched: 1, truncated: false }, "aggregator_report", P("coingecko")) },
    }));
    const s = assessMarketSurface(BONK, r);
    expect(s.poolSurface.status).toBe("pools_observed");
    expect(s.historicalActivity).toMatchObject({ status: "no_activity_reported", detail: { poolsWithVolumeH24: 0 } });
    expect(s.notes.join(" ")).toMatch(/discovered pool does not show substantial activity/);
  });

  it("scenario: quotes available without settlement evidence", async () => {
    const s = assessMarketSurface(BONK, await buildTokenReport(BONK, deps()));
    expect(s.settlement.status).toBe("not_requested");
    expect(s.notes.join(" ")).toMatch(/quote availability does not show realized execution/);
  });

  it("sources failing → stages unavailable with reasons, never zero", async () => {
    const fail = async () => {
      throw new Error("HTTP 429");
    };
    const r = await buildTokenReport(BONK, deps({ cg: { token: fail, tokenInfo: fail, tokenPools: fail } }));
    const s = assessMarketSurface(BONK, r);
    expect(s.poolSurface).toMatchObject({ status: "unavailable", detail: { distinctPools: null } });
    expect(s.historicalActivity).toMatchObject({ status: "unavailable", detail: { tokenVolumeUsdH24: null } });
    expect(s.poolSurface.detail.reason).toMatch(/429/);
  });

  it("liquidity-only (D19) report: execution access is not_requested, mint unavailable", async () => {
    const r = await buildTokenReport(BONK, deps({ rpc: { mintFacts: async () => { throw new Error("not requested"); } } }));
    const s = assessMarketSurface(BONK, r);
    expect(s.mintIdentity.status).toBe("unavailable");
    expect(s.executionAccess.status).toBe("not_requested");
  });
});

describe("execution evidence sheet", () => {
  it("tools are pure: no network access", async () => {
    const r = await buildTokenReport(BONK, deps());
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    buildExecutionFacts(auditExitQuoteLadder(r.exitLadder!), assessMarketSurface(BONK, r));
    expect(f).not.toHaveBeenCalled();
  });

  it("facts feed the existing validator: cited displays pass, invented numbers fail", async () => {
    const snap = JSON.parse(readFileSync("docs/evidence/token_NV2RYH95_20261212T110201Z.json", "utf8")) as TokenReport;
    const facts = buildExecutionFacts(auditExitQuoteLadder(snap.exitLadder!), assessMarketSurface(snap.mint, snap));
    expect(facts.every((f) => f.section === "execution" && /^E\d+$/.test(f.id))).toBe(true);
    const det = facts.find((f) => /\$100,000: output-rate deterioration/.test(f.label))!;
    const mk = (text: string, ids: string[]) => {
      const s = [{ text: "Router quotes were collected for the exit ladder.", factIds: [] }];
      return { executiveSummary: s, liquidityStructure: s, tradingActivity: [{ text, factIds: ids }], riskAndDataQuality: s, researchConclusion: s, uncertainties: ["Same-state comparison is unavailable."], furtherData: ["Context slots for each quote."] };
    };
    expect(validateModelReport(mk(`At the largest rung, the output rate is ${det.display} below the baseline rung.`, [det.id]), facts).ok).toBe(true);
    expect(validateModelReport(mk("At the largest rung, the output rate is 37.50% below the baseline rung.", [det.id]), facts).ok).toBe(false);
  });
});

/* ---------------- Owner review corrections (PR #9) ---------------- */
const nullVolPools = () => fx("cg_token_pools").data.map(parsePool).map((p: any) => ({ ...p, volumeUsd: { h1: null, h6: null, h24: null } }));
const poolsDep = (pools: any[]) => async () => evidence({ pools, pagesFetched: 1, truncated: false }, "aggregator_report", P("coingecko"));
const tokenDep = (volumeUsdH24: number | null) => async () => evidence({ ...parseToken(fx("cg_token")), volumeUsdH24 }, "aggregator_report", P("coingecko"));

describe("review: historical activity missingness", () => {
  it("token and pools returned but every volume is null → unavailable, level unresolved, not no_activity_reported", async () => {
    const r = await buildTokenReport(BONK, deps({ cg: { ...deps().cg, token: tokenDep(null), tokenPools: poolsDep(nullVolPools()) } }));
    const a = assessMarketSurface(BONK, r).historicalActivity;
    expect(a).toMatchObject({ status: "unavailable", level: "unresolved", provenance: [] });
    expect(a.detail).toMatchObject({ tokenVolumeUsdH24: null, poolsWithVolumeH24: 0 });
    expect(a.detail.poolsWithoutVolumeData).toBeGreaterThan(0);
    expect(a.detail.reason).toMatch(/missing is not zero/);
  });

  it("explicit zero volume → no_activity_reported (aggregator_report)", async () => {
    const zero = nullVolPools().map((p: any) => ({ ...p, volumeUsd: { h1: 0, h6: 0, h24: 0 } }));
    const r = await buildTokenReport(BONK, deps({ cg: { ...deps().cg, token: tokenDep(null), tokenPools: poolsDep(zero) } }));
    expect(assessMarketSurface(BONK, r).historicalActivity).toMatchObject({ status: "no_activity_reported", level: "aggregator_report" });
  });

  it("any positive volume → activity_reported, even if other pools lack data", async () => {
    const mixed = nullVolPools().map((p: any, i: number) => (i === 0 ? { ...p, volumeUsd: { h1: null, h6: null, h24: 12.5 } } : p));
    const r = await buildTokenReport(BONK, deps({ cg: { ...deps().cg, token: tokenDep(null), tokenPools: poolsDep(mixed) } }));
    const a = assessMarketSurface(BONK, r).historicalActivity;
    expect(a).toMatchObject({ status: "activity_reported", level: "aggregator_report", detail: { poolsWithVolumeH24: 1 } });
    expect(a.provenance.length).toBeGreaterThan(0);
  });
});

describe("review: execution facts provenance and levels", () => {
  it("every observed or derived fact cites sources and a fetch time; mint level comes from the surface", async () => {
    const r = await buildTokenReport(BONK, deps());
    const surface = assessMarketSurface(BONK, r);
    const facts = buildExecutionFacts(auditExitQuoteLadder(r.exitLadder!), surface);
    const mintFact = facts.find((f) => f.label.startsWith("Mint identity"))!;
    expect(mintFact.level).toBe(surface.mintIdentity.level);
    expect(mintFact.sources.length).toBeGreaterThan(0);
    for (const f of facts) {
      if (f.level === "unresolved" || f.label === "Settlement stage") continue;
      expect([f.label, f.sources.length > 0, f.fetchedAt]).toEqual([f.label, true, expect.stringMatching(/^\d{4}-/)]);
    }
    expect(facts.find((f) => f.label === "Settlement stage")).toMatchObject({ sources: [], fetchedAt: null });
    expect(new Set(facts.map((f) => f.id)).size).toBe(facts.length);
  });

  it("an unavailable mint stage stays unresolved with no sources", async () => {
    const r = await buildTokenReport(BONK, deps({ rpc: { mintFacts: async () => { throw new Error("rpc down"); } } }));
    const f = buildExecutionFacts(auditExitQuoteLadder(r.exitLadder!), assessMarketSurface(BONK, r)).find((x) => x.label.startsWith("Mint identity"))!;
    expect(f).toMatchObject({ level: "unresolved", sources: [], fetchedAt: null, value: "unavailable" });
  });
});

describe("review: small changes are never displayed as zero", () => {
  it("pctDisplay keeps non-zero values non-zero and agrees with the value", () => {
    expect(pctDisplay(0.00004)).toBe("0.0040%");
    expect(pctDisplay(-0.0000012)).toBe("-0.00012%");
    expect(pctDisplay(0.000000000001)).toBe("0.00000000010%");
    expect(pctDisplay(0.0525)).toBe("5.25%");
    expect(pctDisplay(0)).toBe("0.00%");
    expect(pctDisplay(null)).toBe("unavailable");
    for (const v of [0.00004, -0.0000012, 0.000000000001, 0.0525]) expect(Number.parseFloat(pctDisplay(v))).not.toBe(0);
  });

  it("a tiny deterioration fact passes the validator with its precise display", () => {
    const a = auditExitQuoteLadder(ladder([rung({ notionalUsd: 100, inAmountRaw: "1000000", outAmountRaw: "1000000" }), rung({ notionalUsd: 1000, inAmountRaw: "10000000", outAmountRaw: "9999996" })]));
    const facts = buildExecutionFacts(a, { mintIdentity: { status: "unavailable", level: "unresolved", detail: {}, doesNotProve: [], provenance: [] }, poolSurface: { status: "unavailable", level: "unresolved", detail: {}, doesNotProve: [], provenance: [] }, historicalActivity: { status: "unavailable", level: "unresolved", detail: {}, doesNotProve: [], provenance: [] }, executionAccess: { status: "quotes_available", level: "quote_observation", detail: {}, doesNotProve: [], provenance: [] }, settlement: { status: "not_requested", level: "not_requested", detail: {}, doesNotProve: [], provenance: [] } } as any);
    const det = facts.find((f) => /\$1,000: output-rate deterioration/.test(f.label))!;
    expect(det.value).toBeCloseTo(0.0000004, 12);
    expect(det.display).toBe("0.000040%");
  });
});

describe("review: mint identity consistency", () => {
  it("assessMarketSurface refuses a report for a different mint", async () => {
    const r = await buildTokenReport(BONK, deps());
    expect(() => assessMarketSurface("So11111111111111111111111111111111111111112", r)).toThrow(MintMismatchError);
  });
});
