import { evidence, unresolved } from "../evidence/build.ts";
import type { Evidence, Unresolved } from "../evidence/types.ts";
import { turnover } from "../liquidity/metrics.ts";
import { LABELS, poolMetrics, type AggregateTurnover, type LabelledConcentration } from "../liquidity/poolMetrics.ts";
import { buildExitLadder, type ReferencePrice } from "../quotes/ladder.ts";
import { isBase58Address } from "../solana/address.ts";
import { MintLookupError, type MintFacts, type SolanaRpc } from "../solana/mint.ts";
import type { CgPool, CgToken, CgTokenInfo, CoinGeckoClient } from "../sources/coingecko.ts";
import type { JupiterClient } from "../sources/jupiter.ts";

export { LABELS };

export interface PoolRow extends CgPool {
  turnoverH24: number | null;
}

export interface TokenReport {
  mint: string;
  generatedAt: string;
  mintFacts: Evidence<MintFacts> | null;
  token: Evidence<CgToken> | null;
  tokenInfo: Evidence<CgTokenInfo> | null;
  pools: Evidence<{ rows: PoolRow[]; pagesFetched: number; truncated: boolean }> | null;
  concentration: { tvl: Evidence<LabelledConcentration>; volumeH24: Evidence<LabelledConcentration> } | null;
  aggregateTurnoverH24: Evidence<AggregateTurnover> | null;
  referencePrice: Evidence<ReferencePrice> | null;
  exitLadder: Awaited<ReturnType<typeof buildExitLadder>> | null;
  unresolved: Unresolved[];
  scope: string[];
}

export class BadRequestError extends Error {}

export interface TokenDeps {
  cg: Pick<CoinGeckoClient, "token" | "tokenInfo" | "tokenPools">;
  rpc: Pick<SolanaRpc, "mintFacts">;
  jupiter: Pick<JupiterClient, "order">;
  now?: () => Date;
  rungsUsd?: readonly number[];
  maxPoolPages?: number;
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function buildTokenReport(mint: string, deps: TokenDeps): Promise<TokenReport> {
  if (!isBase58Address(mint)) throw new BadRequestError("mint must be a base58 Solana address");
  const now = deps.now ?? (() => new Date());
  const gaps: Unresolved[] = [];

  const [mintR, tokenR, infoR, poolsR] = await Promise.allSettled([
    deps.rpc.mintFacts(mint),
    deps.cg.token(mint),
    deps.cg.tokenInfo(mint),
    deps.cg.tokenPools(mint, deps.maxPoolPages ?? 3),
  ]);

  let mintFacts: Evidence<MintFacts> | null = null;
  if (mintR.status === "fulfilled") mintFacts = mintR.value;
  else {
    const e = mintR.reason;
    const kind = e instanceof MintLookupError ? e.kind : "rpc_error";
    gaps.push(unresolved("mintFacts", `${kind}: ${msg(e)}`, "Solana RPC getAccountInfo on the mint"));
    if (kind === "not_a_mint" || kind === "not_found") {
      // Not a token: stop before spending quote budget.
      return {
        mint, generatedAt: now().toISOString(), mintFacts: null, token: null, tokenInfo: null, pools: null,
        concentration: null, aggregateTurnoverH24: null, referencePrice: null, exitLadder: null, unresolved: gaps, scope: SCOPE,
      };
    }
  }
  const token = tokenR.status === "fulfilled" ? tokenR.value : null;
  if (!token) gaps.push(unresolved("token", `CoinGecko token: ${msg((tokenR as PromiseRejectedResult).reason)}`));
  const tokenInfo = infoR.status === "fulfilled" ? infoR.value : null;
  if (!tokenInfo) gaps.push(unresolved("tokenInfo", `CoinGecko token info: ${msg((infoR as PromiseRejectedResult).reason)}`));

  const decimals = mintFacts?.value.decimals ?? null;
  if (mintFacts && token?.value.decimals !== null && token?.value.decimals !== undefined && token.value.decimals !== mintFacts.value.decimals) {
    gaps.push(unresolved("decimals", `CoinGecko reports ${token.value.decimals} decimals, RPC reports ${mintFacts.value.decimals}; RPC value used`));
  }

  let pools: TokenReport["pools"] = null;
  let conc: TokenReport["concentration"] = null;
  let aggTurnover: TokenReport["aggregateTurnoverH24"] = null;
  if (poolsR.status === "fulfilled") {
    const pv = poolsR.value;
    const rows: PoolRow[] = pv.value.pools
      .filter((p) => p.baseMint === mint || p.quoteMint === mint)
      .map((p) => ({ ...p, turnoverH24: p.volumeUsd.h24 !== null && p.reserveUsd !== null ? turnover(p.volumeUsd.h24, p.reserveUsd) : null }));
    const dropped = pv.value.pools.length - rows.length;
    const caveats = [...pv.caveats, "reserve_in_usd is the whole pool's reported TVL (both sides), not this token's side."];
    if (dropped > 0) caveats.push(`${dropped} returned pool(s) did not contain this mint and were dropped.`);
    pools = evidence({ rows, pagesFetched: pv.value.pagesFetched, truncated: pv.value.truncated }, "aggregator_report", pv.provenance, caveats);
    const m = poolMetrics(rows, pv.provenance);
    conc = m.concentration;
    aggTurnover = m.aggregateTurnoverH24;
    if (pv.value.truncated) gaps.push(unresolved("pools", "Pool list truncated; concentration covers fetched pools only"));
  } else {
    gaps.push(unresolved("pools", `CoinGecko token pools: ${msg(poolsR.reason)}`));
  }

  let referencePrice: TokenReport["referencePrice"] = null;
  if (token && token.value.mint === mint && token.value.priceUsd !== null && token.value.priceUsd > 0) {
    referencePrice = evidence<ReferencePrice>({
      mint,
      priceUsd: token.value.priceUsd,
      observedAt: token.provenance[0]?.fetchedAt ?? now().toISOString(),
      provenance: token.provenance,
    }, "aggregator_report", token.provenance, [
      "CoinGecko onchain price_usd; used only to size rungs, not as an execution price.",
      "The source gives no per-price timestamp; observedAt is the fetch time.",
    ]);
  } else {
    gaps.push(unresolved("referencePrice", "No CoinGecko onchain USD price for this mint"));
  }

  const exitLadder = await buildExitLadder({
    mint, decimals, referencePrice: referencePrice?.value ?? null, jupiter: deps.jupiter, now,
    ...(deps.rungsUsd ? { rungsUsd: deps.rungsUsd } : {}),
  });
  gaps.push(...exitLadder.unresolved);

  return {
    mint, generatedAt: now().toISOString(), mintFacts, token, tokenInfo, pools, concentration: conc,
    aggregateTurnoverH24: aggTurnover, referencePrice, exitLadder, unresolved: gaps, scope: SCOPE,
  };
}

export const SCOPE = [
  "Read-only. No wallet, no signing, no transaction building or submission.",
  "Pool data are CoinGecko onchain aggregator reports. Quotes are Jupiter Swap V2 router proposals.",
  "TVL- and volume-weighted concentration describe capital and activity, not executable capacity.",
  "Total executable market capacity is not measured by this report.",
];
