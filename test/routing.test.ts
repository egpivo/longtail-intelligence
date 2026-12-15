import { describe, expect, it } from "vitest";
import { rawFromV2 } from "../src/routing/adapter.ts";
import { ConfigError, evaluateSet, requestBudget, rng, shuffle } from "../src/routing/experiment.ts";
import { buildReport, renderMarkdown, runExperiment } from "../src/routing/report.ts";
import { DOCUMENTED_ROUTERS } from "../src/routing/types.ts";
import { cfg, fakeAdapter, INPUT, market, SOL, step } from "./helpers/routingFixtures.ts";

const run = async (reply: Parameters<typeof fakeAdapter>[0], c = cfg(), o: Parameters<typeof fakeAdapter>[1] = {}) => {
  const ad = fakeAdapter(reply, o);
  const r = await runExperiment(ad, INPUT, c, () => new Date("2026-12-13T00:00:00Z"));
  return { ad, r, set: r.sets[0]!, arm: (x: string) => r.sets[0]!.arms.find((a) => a.router === x)! };
};

describe("routing harness: LOO and fallback", () => {
  it("computes LOO = 10,000 × (q_all/q_-r − 1) and fallback = q_-r/q_all from the A1/A2 midpoint", async () => {
    const { set, arm } = await run(market({ jupiterz: "990000", metis: "1000000" }, ["1000100", "999900"]));
    expect(set.qAllRaw).toBe("1000000");
    expect(set.driftBps).toBeCloseTo(2, 6);
    expect(set.stable).toBe(true);
    expect(arm("jupiterz").looBps).toBeCloseTo(10_000 * (1_000_000 / 990_000 - 1), 6);
    expect(arm("jupiterz").fallbackRatio).toBeCloseTo(0.99, 12);
    expect(arm("metis").looBps).toBe(0);
    expect(arm("metis").fallbackRatio).toBe(1);
  });

  it("allows a negative LOO (exclusion improves the quote) without clamping", async () => {
    const { arm } = await run(market({ okx: "1001000" }));
    expect(arm("okx").looBps!).toBeLessThan(0);
    expect(arm("okx").fallbackRatio!).toBeGreaterThan(1);
  });

  it("sends exclusion through the API parameter for every arm, A1 first and A2 last", async () => {
    const { ad } = await run(market({}));
    expect(ad.calls[0]).toEqual({ key: "A1", excludeRouters: [] });
    expect(ad.calls.at(-1)).toEqual({ key: "A2", excludeRouters: [] });
    for (const c of ad.calls.slice(1, -1)) expect(c.excludeRouters).toEqual([c.key]);
    expect(ad.calls).toHaveLength(2 + DOCUMENTED_ROUTERS.length);
  });
});

describe("routing harness: bracket stability", () => {
  it("rejects a set whose A1/A2 drift reaches the threshold and keeps it with reasons", async () => {
    const { set, r } = await run(market({}, ["1000000", "1000600"]));
    expect(set.stable).toBe(false);
    expect(set.rejectionReasons.join()).toMatch(/drift .* ≥ 5 bps/);
    expect(set.arms.every((a) => a.looBps !== null)).toBe(true); // metrics still computed, flagged unstable
    const rep = buildReport(r);
    expect(rep.sets.unstable).toHaveLength(1);
    expect(rep.dependency.every((d) => d.n === 0 && d.medianLooBps === null)).toBe(true);
  });

  it("rejects a set whose bracket span exceeds the max duration", async () => {
    const { set } = await run(market({}), cfg({ maxBracketSpanMs: 20_000 }), { stepMs: 5_000 });
    expect(set.spanMs).toBe(30_000);
    expect(set.stable).toBe(false);
    expect(set.rejectionReasons.join()).toMatch(/bracket span 30000 ms > 20000/);
  });

  it("configurable thresholds", async () => {
    const { set } = await run(market({}, ["1000000", "1000600"]), cfg({ maxDriftBps: 10 }));
    expect(set.stable).toBe(true);
  });

  it("rejects when a baseline is missing (A2 failed) and never fabricates q_all", async () => {
    const { set } = await run((k) => (k === "A2" ? null : market({})(k)));
    expect(set.stable).toBe(false);
    expect(set.qAllRaw).toBeNull();
    expect(set.arms.every((a) => a.status === "baseline_unavailable" && a.looBps === null && a.fallbackRatio === null)).toBe(true);
  });
});

describe("routing harness: randomized order", () => {
  it("is deterministic for a seed and differs across seeds", async () => {
    const a = await run(market({}), cfg({ seed: 1 }));
    const b = await run(market({}), cfg({ seed: 1 }));
    expect(a.set.armOrder).toEqual(b.set.armOrder);
    const orders = new Set<string>();
    for (let s = 1; s <= 20; s++) orders.add(shuffle(DOCUMENTED_ROUTERS, rng(s)).join());
    expect(orders.size).toBeGreaterThan(1);
    expect([...a.set.armOrder].sort()).toEqual([...DOCUMENTED_ROUTERS].sort());
  });
});

describe("routing harness: failures stay visible", () => {
  it("unknown router id fails config validation (the API silently ignores invalid ids)", async () => {
    await expect(run(market({}), cfg({ routers: ["notarouter" as never] }))).rejects.toThrow(ConfigError);
    await expect(run(market({}), cfg({ routers: ["metis", "metis"] }))).rejects.toThrow(ConfigError);
  });

  it("budget above maxRequests is refused before any request", async () => {
    const ad = fakeAdapter(market({}));
    await expect(runExperiment(ad, INPUT, cfg({ sizesUsd: [10, 100, 1000], maxRequests: 10 }))).rejects.toThrow(/budget 18 exceeds/);
    expect(ad.calls).toHaveLength(0);
    expect(requestBudget(cfg({ sizesUsd: [10, 100], observationsPerSize: 2 }))).toBe(24);
  });

  it("adapter without exclusion support marks arms BLOCKED and sends no exclusion request", async () => {
    const { ad, arm } = await run(market({}), cfg(), { supportsRouterExclusion: false });
    expect(ad.calls.map((c) => c.key)).toEqual(["A1", "A2"]);
    expect(arm("metis").status).toBe("blocked");
    expect(arm("metis").looBps).toBeNull();
  });

  it("failed exclusion quote is kept as failed with its reason, not zero", async () => {
    const { arm, r } = await run((k) => (k === "dflow" ? null : market({})(k)));
    expect(arm("dflow")).toMatchObject({ status: "failed", reason: "HTTP 400: no route", looBps: null, fallbackRatio: null, outAmountRaw: null });
    expect(buildReport(r).availability.find((a) => a.router === "dflow")!.counts.failed).toBe(1);
  });

  it("an exclusion the API did not honour is flagged, never post-filtered", async () => {
    const { arm } = await run((k) => (k === "okx" ? { selectedRouter: "okx", outAmountRaw: "1000000" } : market({})(k)));
    expect(arm("okx").status).toBe("exclusion_not_honoured");
    expect(arm("okx").looBps).toBeNull();
  });

  it("missing output amount is a failure, not zero", () => {
    const q = rawFromV2({ kind: "baseline", label: "A1" }, { inputMint: "a", outputMint: "b", amountRaw: "1", excludeRouters: [], slippageBps: 50 }, { mode: "manual", router: "metis" }, { requestedAt: "t", respondedAt: "t", httpStatus: 200, provenance: null });
    expect(q.ok).toBe(false);
    expect(q.outAmountRaw).toBeNull();
    expect(q.failureReason).toBe("missing outAmount");
  });

  it("duplicate observations (same requestId) reject the set", async () => {
    const { set } = await run((k) => ({ ...market({})(k), requestId: k === "A2" ? "dup" : k === "A1" ? "dup" : `x-${k}` }));
    expect(set.stable).toBe(false);
    expect(set.rejectionReasons).toContain("duplicate observation");
  });

  it("incomplete provenance is reported as an evidence issue", async () => {
    const { set } = await run((k) => ({ ...market({})(k), ...(k === "metis" ? { provenance: null } : {}) }));
    expect(set.evidenceIssues.join()).toMatch(/exclude:metis: missing provenance/);
  });

  it("API mode mismatch rejects the set", async () => {
    const { set } = await run((k) => ({ ...market({})(k), apiMode: k === "A2" ? "ultra" : "manual" }));
    expect(set.stable).toBe(false);
    expect(set.arms.every((a) => a.status === "mode_mismatch")).toBe(true);
  });
});

describe("routing harness: route composition", () => {
  it("records different composition per arm, split allocation and intermediate mints", async () => {
    const { arm, r } = await run(market({ jupiterz: "995000" }));
    const j = arm("jupiterz");
    expect(j.selectedRouter).toBe("metis");
    expect(j.selectedRouterClass).toBe("amm_aggregator");
    expect(j.venues).toEqual(["Whirlpool", "Scorch", "Obsidian"]);
    expect(j.intermediateMints).toEqual([SOL]);
    expect(j.partialAllocationSteps).toBe(2);
    const comp = buildReport(r).composition;
    expect(comp.find((c) => c.arm === "A1")).toMatchObject({ selectedRouter: "jupiterz", routerClass: "rfq", partialAllocationSteps: 0 });
  });

  it("distinguishes RFQ from AMM and external aggregators; unknown router stays unknown", async () => {
    const { arm } = await run((k) => (k === "metis" ? { selectedRouter: "dflow" } : k === "okx" ? { selectedRouter: "newrouter" } : market({})(k)));
    expect(arm("metis").selectedRouterClass).toBe("external_aggregator");
    expect(arm("dflow").selectedRouterClass).toBe("rfq");
    expect(arm("okx").selectedRouterClass).toBe("unknown");
  });

  it("keeps routePlan bps as reported and does not convert percent (different, unverified base)", () => {
    const q = rawFromV2({ kind: "baseline", label: "A1" }, { inputMint: "a", outputMint: "b", amountRaw: "1", excludeRouters: [], slippageBps: 50 }, { outAmount: "5", routePlan: [{ bps: 4901, swapInfo: { label: "Whirlpool" } }, { percent: 49.01, swapInfo: { label: "Scorch" } }] }, { requestedAt: "t", respondedAt: "t", httpStatus: 200, provenance: null });
    expect(q.routePlan.map((s) => s.allocationBps)).toEqual([4901, null]);
  });

  it("multi-hop split route (live 2026-12-13 shape): partialAllocationSteps is a step count, not branches or pools", async () => {
    const USDT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
    const multiHop = [
      step({ venueLabel: "Scorch", allocationBps: 8522, outputMint: USDT }),
      step({ venueLabel: "Deriverse", allocationBps: 10_000, inputMint: USDT }),
      step({ venueLabel: "Whirlpool", allocationBps: 1478, outputMint: SOL }),
      step({ venueLabel: "HumidiFi", allocationBps: 10_000, inputMint: SOL }),
    ];
    const { arm } = await run((k) => (k === "jupiterz" ? { selectedRouter: "metis", routePlan: multiHop } : market({})(k)));
    expect(arm("jupiterz").partialAllocationSteps).toBe(2);
    expect(arm("jupiterz").venues).toHaveLength(4);
    expect(arm("jupiterz").intermediateMints.sort()).toEqual([USDT, SOL].sort());
    // Same two branches, if bps were shares of the total swap on every hop: 4 partial steps.
    const totalShare = multiHop.map((s, i) => ({ ...s, allocationBps: [8522, 8522, 1478, 1478][i]! }));
    const b = await run((k) => (k === "jupiterz" ? { selectedRouter: "metis", routePlan: totalShare } : market({})(k)));
    expect(b.arm("jupiterz").partialAllocationSteps).toBe(4);
    expect(Object.keys(arm("jupiterz"))).not.toContain("splitLegs");
  });
});

describe("routing harness: report", () => {
  it("no fabricated metrics: medians only from stable ok arms; limitations always present", async () => {
    const { r } = await run((k) => (k === "metis" ? null : market({ jupiterz: "990000" })(k)), cfg({ sizesUsd: [100, 1000] }));
    const rep = buildReport(r);
    expect(rep.dependency.find((d) => d.router === "metis" && d.sizeUsd === 100)).toMatchObject({ n: 0, medianLooBps: null });
    expect(rep.dependency.find((d) => d.router === "jupiterz" && d.sizeUsd === 1000)!.n).toBe(1);
    expect(rep.evidence.limitations.length).toBeGreaterThan(5);
    expect(rep.evidence.requestsIssued).toBe(12);
    const md = renderMarkdown(rep);
    expect(md).toMatch(/n\/a/);
    expect(md).not.toMatch(/score/i);
  });

  it("rejects a response carrying a transaction (read-only harness)", () => {
    const q = rawFromV2({ kind: "baseline", label: "A1" }, { inputMint: "a", outputMint: "b", amountRaw: "1", excludeRouters: [], slippageBps: 50 }, { outAmount: "5", transaction: "AAAA" }, { requestedAt: "t", respondedAt: "t", httpStatus: 200, provenance: null });
    expect(q.ok).toBe(false);
    expect(q.failureReason).toMatch(/transaction/);
  });

  it("evaluateSet is pure over raw observations", async () => {
    const { r } = await run(market({ jupiterz: "990000" }));
    expect(evaluateSet(r.raw[0]!, r.config)).toEqual(r.sets[0]);
  });
});
