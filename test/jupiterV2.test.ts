import { describe, expect, it } from "vitest";
import { parseOrder, priceImpactFraction, UnexpectedTransactionError } from "../src/quotes/jupiterV2.ts";

const ctx = { notionalUsd: 100, inAmountRaw: "1000", quotedAt: "2026-12-12T00:00:00.000Z" };

describe("Jupiter V2 /order parsing", () => {
  it("converts priceImpact percentage points to a fraction", () => {
    expect(priceImpactFraction(-0.1)).toBeCloseTo(-0.001);
    expect(priceImpactFraction(0.11077754573583155)).toBeCloseTo(0.0011077754573583156);
    expect(priceImpactFraction(undefined)).toBeNull();
  });

  it("ignores deprecated priceImpactPct", () => {
    const r = parseOrder({ priceImpactPct: "0.5", transaction: null }, ctx);
    expect(r.priceImpact).toBeNull();
  });

  it("keeps route, router, amounts, minimum-out and request id", () => {
    const r = parseOrder(
      {
        inAmount: "1000",
        outAmount: "42",
        otherAmountThreshold: "40",
        priceImpact: 0.25,
        router: "metis",
        routePlan: [{ swapInfo: { label: "Whirlpool" } }, { swapInfo: { label: "Meteora DLMM" } }],
        requestId: "req-1",
        transaction: null,
      },
      ctx,
    );
    expect(r).toMatchObject({ outAmountRaw: "42", minOutAmountRaw: "40", router: "metis", routeHops: 2, requestId: "req-1", contextSlot: null });
    expect(r.priceImpact).toBeCloseTo(0.0025);
    expect(r.routeLabels).toEqual(["Whirlpool", "Meteora DLMM"]);
  });

  it("refuses a response that carries a transaction", () => {
    expect(() => parseOrder({ transaction: "AAAA" }, ctx)).toThrow(UnexpectedTransactionError);
  });
});
