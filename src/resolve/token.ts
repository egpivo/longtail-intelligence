import { isBase58Address } from "../solana/address.ts";
import type { CoinGeckoClient, CgTokenRef } from "../sources/coingecko.ts";

export interface TokenCandidate extends CgTokenRef {
  /** Pools in the search result that contain this mint. */
  poolCount: number;
  /** Sum of reported reserve_in_usd over those pools (TVL; not depth). */
  reportedReserveUsd: number;
}

export type Resolution =
  | { kind: "mint"; mint: string }
  | { kind: "candidates"; query: string; candidates: TokenCandidate[]; note: string }
  | { kind: "invalid"; query: string; reason: string };

/**
 * Resolve user input to a mint. A base58 address is treated as a mint (its
 * existence is verified separately via RPC). Anything else is a symbol or name
 * search, which ALWAYS returns candidates for the user to choose from: a symbol
 * is not an identifier, so no candidate is auto-selected, even when only one matches.
 */
export async function resolveToken(input: string, cg: Pick<CoinGeckoClient, "searchPools">): Promise<Resolution> {
  const q = input.trim();
  if (!q) return { kind: "invalid", query: input, reason: "empty input" };
  if (isBase58Address(q)) return { kind: "mint", mint: q };
  if (q.length > 64) return { kind: "invalid", query: q, reason: "input too long" };

  const res = await cg.searchPools(q);
  const needle = q.toLowerCase();
  const byMint = new Map<string, TokenCandidate>();
  for (const t of res.value.tokens) {
    const sym = t.symbol?.toLowerCase();
    const name = t.name?.toLowerCase();
    if (sym !== needle && name !== needle) continue;
    if (!byMint.has(t.mint)) byMint.set(t.mint, { ...t, poolCount: 0, reportedReserveUsd: 0 });
  }
  for (const p of res.value.pools) {
    for (const m of [p.baseMint, p.quoteMint]) {
      const c = m ? byMint.get(m) : undefined;
      if (c) {
        c.poolCount += 1;
        c.reportedReserveUsd += p.reserveUsd ?? 0;
      }
    }
  }
  const candidates = [...byMint.values()].sort((a, b) => b.reportedReserveUsd - a.reportedReserveUsd);
  return {
    kind: "candidates",
    query: q,
    candidates,
    note: "Symbols are not identifiers. Choose a mint address explicitly; candidates are ordered by reported reserve (TVL) in the search result, which is not a quality signal.",
  };
}
