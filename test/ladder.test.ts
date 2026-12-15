import { describe, expect, it } from "vitest";
import { buildExitLadder, classifyRouter, NON_AMM_CAVEAT, UNKNOWN_ROUTER_CAVEAT, usdToRaw, type ReferencePrice } from "../src/quotes/ladder.ts";
import { UnexpectedTransactionError } from "../src/quotes/jupiterV2.ts";
import type { OrderResult } from "../src/sources/jupiter.ts";
import { JupiterClient } from "../src/sources/jupiter.ts";
import { BONK, fakeClock, fakeFetch, fx } from "./helpers/fixtures.ts";

const prov = { source: "coingecko" as const, requestUrl: "https://pro-api.coingecko.com/x", fetchedAt: "2026-12-12T00:00:00.000Z", fromCache: false };
const ref: ReferencePrice = { mint: BONK, priceUsd: 0.000002, observedAt: prov.fetchedAt, provenance: [prov] };
const okOrder = (body: any): OrderResult => ({ ok: true, body, provenance: { ...prov, source: "jupiter", requestUrl: "https://api.jup.ag/swap/v2/order" } });

function scripted(results: OrderResult[]) {
  const calls: any[] = [];
  return { calls, jupiter: { order: async (q: any) => (calls.push(q), results[calls.length - 1]!) } };
}

describe("usdToRaw", () => {
  it("is exact where float division is not", () => {
    // 0.3 / 0.1 = 2.9999999999999996 in floats; exact math gives 3 tokens.
    expect(usdToRaw(0.3, 0.1, 0)).toBe("3");
    expect(usdToRaw(0.3, 0.1, 6)).toBe("3000000");
    // exponent-notation inputs
    expect(usdToRaw(1, 1e-7, 0)).toBe("10000000");
    expect(usdToRaw(1e21, 1, 0)).toBeNull();
    // floors, never rounds up (old toFixed path returned 666667 and would oversize the rung)
    expect(usdToRaw(2, 3, 6)).toBe("666666");
    expect(usdToRaw(1, 3, 6)).toBe("333333");
  });

  it("sizes rungs in base units with exact integer output", () => {
    expect(usdToRaw(100, 0.000002, 5)).toBe("5000000000000");
    expect(usdToRaw(1, 2, 6)).toBe("500000");
  });
  it("handles amounts beyond 2^53 without float overflow", () => {
    expect(BigInt(usdToRaw(1_000_000, 0.0000001, 9)!)).toBe(10n ** 22n);
  });
  it("rejects invalid inputs", () => {
    expect(usdToRaw(0, 1, 6)).toBeNull();
    expect(usdToRaw(100, 0, 6)).toBeNull();
    expect(usdToRaw(100, 1, -1)).toBeNull();
  });
});

describe("buildExitLadder", () => {
  it("requests no quotes without a verified mint-specific price (D8)", async () => {
    const { calls, jupiter } = scripted([]);
    const l = await buildExitLadder({ mint: BONK, decimals: 5, referencePrice: null, jupiter });
    expect(calls).toHaveLength(0);
    expect(l.mode).toBe("screening_only");
    expect(l.unresolved[0]!.reason).toMatch(/reference price/);
  });

  it("refuses a reference price for a different mint", async () => {
    const { calls, jupiter } = scripted([]);
    const l = await buildExitLadder({ mint: BONK, decimals: 5, referencePrice: { ...ref, mint: "Other1111111111111111111111111111111111111" }, jupiter });
    expect(calls).toHaveLength(0);
    expect(l.mode).toBe("screening_only");
  });

  it("requests no quotes without verified decimals", async () => {
    const { calls, jupiter } = scripted([]);
    expect((await buildExitLadder({ mint: BONK, decimals: null, referencePrice: ref, jupiter })).mode).toBe("screening_only");
    expect(calls).toHaveLength(0);
  });

  it("builds rungs from a live V2 fixture: price, retention, degradation, venues", async () => {
    const body = fx("jup_order_bonk_usdc");
    // Rung 2 sells 10x the input for only 9.5x the output: a worse effective price.
    const body2 = { ...body, inAmount: (BigInt(body.inAmount) * 10n).toString(), outAmount: String(Math.floor(Number(body.outAmount) * 9.5)) };
    const { calls, jupiter } = scripted([okOrder(body), okOrder(body2)]);
    const l = await buildExitLadder({ mint: BONK, decimals: 5, referencePrice: ref, jupiter, rungsUsd: [100, 1000] });
    expect(calls.map((c) => c.amountRaw)).toEqual(["5000000000000", "50000000000000"]);
    expect(calls.every((c) => c.slippageBps === 50)).toBe(true);
    const [a, b] = l.rungs.map((r) => r.value);
    expect(l.mode).toBe("quoted");
    expect(a!.effectivePrice).toBeGreaterThan(0);
    expect(a!.degradationVsFirst).toBe(0);
    expect(b!.degradationVsFirst).toBeCloseTo(0.05, 6);
    expect(a!.priceImpact).toBeCloseTo(body.priceImpact / 100);
    expect(a!.distinctVenues.length).toBeGreaterThan(0);
    expect(l.rungs[0]!.level).toBe("quote_observation");
    expect(l.rungs[0]!.caveats.join(" ")).toMatch(/not an on-chain guarantee/);
  });

  it("keeps a failed rung as null with the router's reason; never interpolates (AC4)", async () => {
    const body = fx("jup_order_bonk_usdc");
    const { jupiter } = scripted([okOrder(body), { ok: false, status: 400, reason: "No routes found", requestUrl: null }, okOrder(body)]);
    const l = await buildExitLadder({ mint: BONK, decimals: 5, referencePrice: ref, jupiter, rungsUsd: [100, 1000, 10000] });
    const mid = l.rungs[1]!;
    expect(mid.level).toBe("unresolved");
    expect(mid.value).toMatchObject({ outAmountRaw: null, effectivePrice: null, valueRetention: null, failureReason: "No routes found" });
  });

  it("is screening_only when every rung fails", async () => {
    const { jupiter } = scripted([{ ok: false, status: 400, reason: "x", requestUrl: null }]);
    expect((await buildExitLadder({ mint: BONK, decimals: 5, referencePrice: ref, jupiter, rungsUsd: [100] })).mode).toBe("screening_only");
  });

  it("flags non-AMM routers so venue counts are not read as pool fragmentation", async () => {
    const { jupiter } = scripted([okOrder({ ...fx("jup_order_bonk_usdc"), router: "jupiterz" })]);
    const l = await buildExitLadder({ mint: BONK, decimals: 5, referencePrice: ref, jupiter, rungsUsd: [100] });
    expect(l.rungs[0]!.value.ammRoute).toBe(false);
    expect(l.rungs[0]!.caveats).toContain(NON_AMM_CAVEAT);
  });

  it("never labels an unknown router as AMM (allowlist)", async () => {
    expect(classifyRouter("metis")).toBe("amm");
    expect(classifyRouter("okx")).toBe("rfq_external");
    expect(classifyRouter("someNewRouter")).toBe("unknown");
    expect(classifyRouter(null)).toBe("unknown");
    const { jupiter } = scripted([okOrder({ ...fx("jup_order_bonk_usdc"), router: "someNewRouter" })]);
    const l = await buildExitLadder({ mint: BONK, decimals: 5, referencePrice: ref, jupiter, rungsUsd: [100] });
    expect(l.rungs[0]!.value.ammRoute).toBe(false);
    expect(l.rungs[0]!.value.routerKind).toBe("unknown");
    expect(l.rungs[0]!.caveats).toContain(UNKNOWN_ROUTER_CAVEAT);
  });

  it("records missing contextSlot as unresolved", async () => {
    const { jupiter } = scripted([okOrder(fx("jup_order_bonk_usdc"))]);
    const l = await buildExitLadder({ mint: BONK, decimals: 5, referencePrice: ref, jupiter, rungsUsd: [100] });
    expect(l.unresolved.map((u) => u.field)).toContain("ladder.contextSlot");
  });

  it("aborts if a quote ever carries a transaction", async () => {
    const { jupiter } = scripted([okOrder({ ...fx("jup_order_bonk_usdc"), transaction: "AQID" })]);
    await expect(buildExitLadder({ mint: BONK, decimals: 5, referencePrice: ref, jupiter, rungsUsd: [100] })).rejects.toThrow(UnexpectedTransactionError);
  });
});

describe("JupiterClient", () => {
  it("never sends taker, uses x-api-key, and maps HTTP 400 to a reason", async () => {
    const clock = fakeClock();
    const { fetchImpl, calls } = fakeFetch([[() => true, () => ({ status: 400, body: { error: "inputMint or outputMint is not a valid token mint" } })]]);
    const j = new JupiterClient({ apiKey: "jk", fetchImpl, now: clock.now, sleep: clock.sleep });
    const r = await j.order({ inputMint: BONK, outputMint: BONK, amountRaw: "1", slippageBps: 50 });
    expect(r).toMatchObject({ ok: false, status: 400, reason: "inputMint or outputMint is not a valid token mint" });
    expect(calls[0]!.url.searchParams.has("taker")).toBe(false);
    expect(calls[0]!.url.pathname).toBe("/swap/v2/order");
    expect((calls[0]!.init.headers as Record<string, string>)["x-api-key"]).toBe("jk");
  });
});
