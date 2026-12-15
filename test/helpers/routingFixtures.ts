import type { QuoteAdapter } from "../../src/routing/adapter.ts";
import type { ExperimentInput } from "../../src/routing/report.ts";
import { DEFAULT_CONFIG, type Arm, type ExperimentConfig, type RawQuote, type RouteStep } from "../../src/routing/types.ts";

export const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
export const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const SOL = "So11111111111111111111111111111111111111112";

export const INPUT: ExperimentInput = {
  inputMint: BONK,
  outputMint: USDC,
  inputDecimals: 5,
  outputDecimals: 6,
  reference: { priceUsd: 0.00002, observedAt: "2026-12-13T00:00:00.000Z", provenance: [] },
};

export const cfg = (o: Partial<ExperimentConfig> = {}): ExperimentConfig => ({ ...DEFAULT_CONFIG, sizesUsd: [100], ...o });

export const step = (o: Partial<RouteStep> = {}): RouteStep => ({ venueLabel: "Whirlpool", marketKey: "pool1", inputMint: BONK, outputMint: USDC, inAmountRaw: "1", outAmountRaw: "1", allocationBps: 10_000, ...o });

export type Reply = Partial<Omit<RawQuote, "arm" | "request">> | null;
export const armKey = (a: Arm) => (a.kind === "baseline" ? a.label : a.router);

/**
 * Deterministic adapter: `reply(armKey, callIndex)` gives the response fields. A fake clock
 * advances `stepMs` per call. Every request is recorded for assertions.
 */
export function fakeAdapter(reply: (key: string, i: number) => Reply, o: { stepMs?: number; supportsRouterExclusion?: boolean; start?: number } = {}) {
  let t = o.start ?? Date.parse("2026-12-13T00:00:00.000Z");
  const calls: { key: string; excludeRouters: string[] }[] = [];
  const adapter: QuoteAdapter & { calls: typeof calls } = {
    name: "fixture",
    supportsRouterExclusion: o.supportsRouterExclusion ?? true,
    calls,
    async quote(arm, req) {
      const key = armKey(arm);
      calls.push({ key, excludeRouters: [...req.excludeRouters] });
      const requestedAt = new Date(t).toISOString();
      t += o.stepMs ?? 1000;
      const r = reply(key, calls.length - 1);
      const base: RawQuote = { arm, request: req, requestedAt, respondedAt: new Date(t).toISOString(), httpStatus: 200, ok: true, failureReason: null, apiMode: "manual", selectedRouter: "metis", inAmountRaw: req.amountRaw, outAmountRaw: "1000000", priceImpactPoints: -0.1, requestId: `req-${calls.length}`, routePlan: [step()], provenance: { source: "jupiter", endpoint: "/swap/v2/order", fetchedAt: requestedAt } as never };
      if (r === null) return { ...base, ok: false, httpStatus: 400, failureReason: "HTTP 400: no route", outAmountRaw: null, selectedRouter: null, requestId: null, routePlan: [] };
      return { ...base, ...r };
    },
  };
  return adapter;
}

/** Typical market: baseline via JupiterZ (RFQ) at 1,000,000; each exclusion gives `outs[router]`. */
export const market = (outs: Record<string, string>, baseline: [string, string] = ["1000000", "1000000"]) => (key: string): Reply => {
  if (key === "A1") return { selectedRouter: "jupiterz", outAmountRaw: baseline[0], routePlan: [step({ venueLabel: "JupiterZ", marketKey: null })] };
  if (key === "A2") return { selectedRouter: "jupiterz", outAmountRaw: baseline[1], routePlan: [step({ venueLabel: "JupiterZ", marketKey: null })] };
  if (key === "jupiterz") return { selectedRouter: "metis", outAmountRaw: outs[key] ?? "1000000", routePlan: [step({ allocationBps: 4901, outputMint: SOL }), step({ venueLabel: "Scorch", allocationBps: 5099, outputMint: SOL }), step({ venueLabel: "Obsidian", inputMint: SOL })] };
  return { selectedRouter: "jupiterz", outAmountRaw: outs[key] ?? "1000000", routePlan: [step({ venueLabel: "JupiterZ", marketKey: null })] };
};
