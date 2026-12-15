import { describe, expect, it } from "vitest";
import { caveatsFor, fmtUnits, reconcileRoutes } from "../src/mcpApps/reportPayload.ts";
import { reportText } from "../src/mcpApps/register.ts";

const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SOL = "So11111111111111111111111111111111111111112";
const CBBTC = "cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij";
const step = (inputMint: string, outputMint: string, inAmountRaw: string, outAmountRaw: string, allocationBps: number) => ({ venueLabel: "v", marketKey: "k", inputMint, outputMint, inAmountRaw, outAmountRaw, allocationBps });

// Route plans exactly as stored in run_10c55bb6-c02e-4bcb-8dc6-afb51a7fd732 (A1 and exclude:jupiterz).
const raw = {
  sets: [
    {
      setId: "s100-1",
      intent: { outputMint: USDC },
      quotes: [
        { arm: { kind: "baseline", label: "A1" }, ok: true, outAmountRaw: "99762551", routePlan: [step(BONK, USDC, "5283644556315", "99762551", 10000)] },
        {
          arm: { kind: "exclude", router: "jupiterz" },
          ok: true,
          outAmountRaw: "99741484",
          routePlan: [step(BONK, SOL, "5283644556315", "1734742691", 10000), step(SOL, USDC, "1318751393", "75897870", 7602), step(SOL, CBBTC, "415991298", "50530", 2398), step(CBBTC, USDC, "50530", "23943455", 10000)],
        },
        { arm: { kind: "exclude", router: "okx" }, ok: false, outAmountRaw: null, routePlan: [] },
      ],
    },
  ],
};

describe("route breakdown reconciliation", () => {
  const rec = reconcileRoutes(raw);

  it("reconciles a single-leg route and flags the stored multi-leg gap without adjusting it", () => {
    expect(rec).toHaveLength(2); // failed quote skipped
    expect(rec[0]).toMatchObject({ arm: "A1", status: "reconciled", diffRaw: "0" });
    expect(rec[1]).toMatchObject({ ref: "/raw/sets/0/quotes/1", arm: "exclude:jupiterz", terminalLegs: 2, terminalLegSumRaw: "99841325", reportedOutRaw: "99741484", diffRaw: "99841", status: "unreconciled" });
    expect(rec[1]!.diffBpsOfLegs).toBeCloseTo(9.9999, 4);
  });

  it("labels the gap unreconciled and the explanation as an unverified hypothesis", () => {
    const c = caveatsFor(rec, (r) => fmtUnits(r, 6));
    expect(c.map((x) => x.kind)).toEqual(["unreconciled", "hypothesis"]);
    expect(c[0]!.text).toContain("99.841325");
    expect(c[0]!.text).toContain("99.741484");
    expect(c[0]!.text).toContain("the reported total is 0.099841 below the leg sum, 10.00 bps");
    expect(c[0]!.text).toContain("cannot be attributed");
    expect(c[1]!.text).toMatch(/^Hypothesis \(not verified\)/);
    expect(c[0]!.refs).toEqual(["/routeReconciliation/1", "/raw/sets/0/quotes/1"]);
  });

  it("adds no caveat when every route reconciles", () => {
    expect(caveatsFor([rec[0]!], (r) => r)).toEqual([]);
  });

  it("marks routes without amounts not checkable", () => {
    const r = reconcileRoutes({ sets: [{ setId: "s", intent: { outputMint: USDC }, quotes: [{ arm: { kind: "baseline", label: "A1" }, ok: true, outAmountRaw: "5", routePlan: [{ outputMint: USDC, outAmountRaw: null }] }] }] });
    expect(r[0]!.status).toBe("not_checkable");
  });

  it("formats raw amounts exactly", () => {
    expect(fmtUnits("99841325", 6)).toBe("99.841325");
    expect(fmtUnits("50530", 8)).toBe("0.00050530");
    expect(fmtUnits("12", null)).toBe("12 (raw)");
  });

  it("the text fallback carries the labelled caveats", () => {
    const t = reportText({ runId: "run_x", pair: { inputLabel: "a", inputMint: "a", outputLabel: "b", outputMint: "b" }, status: "completed", requests: { issued: 1, budget: 1 }, createdAt: "t", report: { config: { routers: [], sizesUsd: [] }, dependency: [], fallback: [], composition: [], sizeSensitivity: [], availability: [], sets: { attempted: 0, stable: 0, unstable: [] }, evidence: { driftBps: [], spanMs: [], apiModes: [], issues: [], limitations: [], referencePrice: { priceUsd: null, observedAt: null, provenance: [] } }, pair: { inputMint: "a", outputMint: "b" }, harness: "h", generatedAt: "t" }, analysis: { cells: [], looDefinition: "d", flatThresholdBps: 0.005 }, notMeasured: [], evidenceCaveats: caveatsFor(rec, (r) => fmtUnits(r, 6)) } as never);
    expect(t).toContain("## Evidence caveats");
    expect(t).toContain("- UNRECONCILED: Route breakdown unreconciled (s100-1 exclude:jupiterz)");
    expect(t).toContain("- HYPOTHESIS: Hypothesis (not verified)");
  });
});
