import { describe, expect, it } from "vitest";
import { concentration, SUPPORTED_BASES, turnover, UnsupportedBasisError } from "../src/liquidity/metrics.ts";

describe("concentration", () => {
  it("supports only tvl and volume", () => {
    expect([...SUPPORTED_BASES]).toEqual(["tvl", "volume"]);
    expect(() => concentration([], "quote_capacity" as never)).toThrow(UnsupportedBasisError);
  });

  it("single pool is fully concentrated", () => {
    const c = concentration([{ poolId: "a", weight: 100 }], "tvl");
    expect(c).toMatchObject({ hhi: 1, effectivePools: 1, top1Share: 1, inputPoolCount: 1, includedPoolCount: 1 });
  });

  it("equal pools give N effective pools", () => {
    const c = concentration(["a", "b", "c", "d"].map((poolId) => ({ poolId, weight: 25 })), "volume");
    expect(c.hhi).toBeCloseTo(0.25);
    expect(c.effectivePools).toBeCloseTo(4);
  });

  it("counts excluded pools: zero, negative, NaN, Infinity", () => {
    const c = concentration(
      [
        { poolId: "a", weight: 90 },
        { poolId: "b", weight: 10 },
        { poolId: "c", weight: 0 },
        { poolId: "d", weight: Number.NaN },
        { poolId: "e", weight: -5 },
        { poolId: "f", weight: Number.POSITIVE_INFINITY },
      ],
      "tvl",
    );
    expect(c).toMatchObject({ inputPoolCount: 6, includedPoolCount: 2, excludedPoolCount: 4, duplicatePoolCount: 0 });
    expect(c.top1Share).toBeCloseTo(0.9);
    expect(c.hhi).toBeCloseTo(0.82);
  });

  it("detects duplicate pool ids and does not double-count them", () => {
    const c = concentration(
      [
        { poolId: "a", weight: 50 },
        { poolId: "b", weight: 50 },
        { poolId: "a", weight: 50 },
        { poolId: "a", weight: 999 },
      ],
      "tvl",
    );
    expect(c).toMatchObject({ inputPoolCount: 4, includedPoolCount: 2, excludedPoolCount: 0, duplicatePoolCount: 2, duplicatePoolIds: ["a"], total: 100 });
    expect(c.hhi).toBeCloseTo(0.5);
  });

  it("returns nulls, not zeros, when there is no evidence", () => {
    const c = concentration([], "tvl");
    expect(c).toMatchObject({ hhi: null, effectivePools: null, top1Share: null, inputPoolCount: 0 });
  });
});

describe("turnover", () => {
  it("computes volume / tvl", () => expect(turnover(50, 100)).toBe(0.5));
  it("is null when tvl is missing or zero", () => expect(turnover(50, 0)).toBeNull());
});
