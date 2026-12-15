import { describe, expect, it } from "vitest";
import { evidence } from "../src/evidence/build.ts";
import { parseIncludedTokens, parsePool } from "../src/sources/coingecko.ts";
import { resolveToken } from "../src/resolve/token.ts";
import { BONK, fx } from "./helpers/fixtures.ts";

const fromFixture = {
  searchPools: async () => {
    const b = fx("cg_search_pools_bonk");
    return evidence({ pools: b.data.map(parsePool), tokens: parseIncludedTokens(b) }, "aggregator_report", []);
  },
};
const noSearch = {
  searchPools: async () => {
    throw new Error("must not search");
  },
};

describe("resolveToken", () => {
  it("treats a base58 address as a mint without searching", async () => {
    expect(await resolveToken(BONK, noSearch)).toEqual({ kind: "mint", mint: BONK });
  });

  it("returns candidates for a symbol and never auto-selects", async () => {
    const r = await resolveToken("bonk", fromFixture);
    expect(r.kind).toBe("candidates");
    if (r.kind !== "candidates") return;
    expect(r.candidates.map((c) => c.mint)).toContain(BONK);
    expect(r.candidates.every((c) => c.symbol?.toLowerCase() === "bonk" || c.name?.toLowerCase() === "bonk")).toBe(true);
    expect(r.note).toMatch(/not identifiers/);
  });

  it("returns multiple mints when several tokens share a symbol", async () => {
    const dup = {
      searchPools: async () =>
        evidence(
          {
            pools: [],
            tokens: [
              { mint: "Mint1111111111111111111111111111111111111111", symbol: "DOG", name: "Dog A", decimals: 6 },
              { mint: "Mint2222222222222222222222222222222222222222", symbol: "DOG", name: "Dog B", decimals: 9 },
            ],
          },
          "aggregator_report",
          [],
        ),
    };
    const r = await resolveToken("DOG", dup);
    expect(r.kind === "candidates" && r.candidates.length).toBe(2);
  });

  it("rejects empty input", async () => {
    expect((await resolveToken("  ", noSearch)).kind).toBe("invalid");
  });
});
