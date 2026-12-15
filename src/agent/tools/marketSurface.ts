/**
 * Tool B: Market Formation Auditor (deterministic; no requests).
 *
 * Splits a Token Detail report into separate evidence stages. Each stage says what
 * was observed and, explicitly, what that observation does NOT prove. There is no
 * composite score and no stage implies the next:
 *   valid mint ⇏ formed market; discovered pool ⇏ substantial activity;
 *   TVL ⇏ executable depth; quote ⇏ realized execution.
 *
 * Stage-optional design follows egpivo/onchain-execution-lineage (MIT,
 * © 2026 Wen-Ting (Joseph) Wang): a missing input is a missing stage, never an
 * empty fake one, and a signature alone is a pointer, not settlement evidence.
 * Ported as design only; no code copied. Framing from the blog posts
 * "The Token Appeared Twice. The AMM Market Formed Once" and
 * "What Can a Landed Solana Transaction Actually Prove?".
 */
import type { TokenReport } from "../../api/token.ts";
import type { EvidenceLevel, Provenance } from "../../evidence/types.ts";

export interface Stage<S extends string, D> {
  status: S;
  level: EvidenceLevel | "not_requested";
  detail: D;
  doesNotProve: string[];
  /** Source records the stage rests on (RPC, CoinGecko or Jupiter), as Token Detail recorded them. */
  provenance: Provenance[];
}

export interface MarketSurface {
  mint: string;
  mintIdentity: Stage<"rpc_verified" | "unavailable", { program: string | null; decimals: number | null; mintAuthorityRevoked: boolean | null; freezeAuthorityRevoked: boolean | null; reason: string | null }>;
  poolSurface: Stage<"pools_observed" | "no_pools_observed" | "unavailable", { distinctPools: number | null; rowsFetched: number | null; duplicatePoolRows: number | null; truncated: boolean | null; dexes: string[]; reason: string | null }>;
  historicalActivity: Stage<
    "activity_reported" | "no_activity_reported" | "unavailable",
    { tokenVolumeUsdH24: number | null; poolsWithVolumeH24: number | null; poolsWithoutVolumeData: number | null; reason: string | null }
  >;
  executionAccess: Stage<"quotes_available" | "partial" | "no_quotes" | "not_requested" | "unavailable", { quotedRungs: number; failedRungs: number; rungsUsd: number[]; reason: string | null }>;
  settlement: Stage<"not_requested", { reason: string }>;
  notes: string[];
}

const DNP = {
  mint: ["that a market has formed", "that the token is tradable", "anything about issuer intent or safety"],
  pools: ["substantial or recent trading activity", "executable depth (TVL is reported marked capital)", "that pools beyond the fetched pages are absent"],
  activity: ["execution cost", "future capacity", "that the next order will fill at a similar price"],
  access: ["realized execution", "that a transaction would land or settle", "total executable market capacity"],
  settlement: ["any realized execution: no transaction signature was supplied to a settlement verifier"],
};

export class MintMismatchError extends Error {}

const uniq = (...ps: (Provenance[] | undefined)[]): Provenance[] => {
  const seen = new Set<string>();
  return ps.flatMap((p) => p ?? []).filter((x) => {
    const k = JSON.stringify(x);
    return seen.has(k) ? false : (seen.add(k), true);
  });
};

export function assessMarketSurface(mint: string, r: TokenReport): MarketSurface {
  if (mint !== r.mint) throw new MintMismatchError(`mint ${mint} does not match the report's mint ${r.mint}`);
  const gap = (field: string) => r.unresolved.find((u) => u.field === field)?.reason ?? null;
  const notes: string[] = [];

  // 1. Mint identity
  const mf = r.mintFacts;
  const mintIdentity: MarketSurface["mintIdentity"] = mf
    ? {
        status: "rpc_verified",
        level: mf.level,
        detail: { program: mf.value.program, decimals: mf.value.decimals, mintAuthorityRevoked: mf.value.mintAuthority === null, freezeAuthorityRevoked: mf.value.freezeAuthority === null, reason: null },
        doesNotProve: DNP.mint,
        provenance: uniq(mf.provenance),
      }
    : { status: "unavailable", level: "unresolved", detail: { program: null, decimals: null, mintAuthorityRevoked: null, freezeAuthorityRevoked: null, reason: gap("mintFacts") ?? "mint facts not returned" }, doesNotProve: DNP.mint, provenance: [] };

  // 2. Public pool surface
  const pools = r.pools;
  const conc = r.concentration?.tvl.value ?? null;
  const poolSurface: MarketSurface["poolSurface"] = pools
    ? {
        status: pools.value.rows.length > 0 ? "pools_observed" : "no_pools_observed",
        level: pools.level,
        detail: {
          distinctPools: new Set(pools.value.rows.map((p) => p.poolId)).size,
          rowsFetched: pools.value.rows.length,
          duplicatePoolRows: conc?.duplicatePoolCount ?? pools.value.rows.length - new Set(pools.value.rows.map((p) => p.poolId)).size,
          truncated: pools.value.truncated,
          dexes: [...new Set(pools.value.rows.map((p) => p.dex).filter((d): d is string => !!d))].sort(),
          reason: null,
        },
        doesNotProve: DNP.pools,
        provenance: uniq(pools.provenance),
      }
    : { status: "unavailable", level: "unresolved", detail: { distinctPools: null, rowsFetched: null, duplicatePoolRows: null, truncated: null, dexes: [], reason: gap("pools") ?? "pool list not returned" }, doesNotProve: DNP.pools, provenance: [] };
  if (mintIdentity.status === "rpc_verified" && poolSurface.status === "no_pools_observed") notes.push("The mint is verified but no public pools were observed: a valid mint does not show that a market has formed.");

  // 3. Historical activity (reported, not measured). Three distinct outcomes:
  //    positive volume observed → activity_reported; only explicit zeros → no_activity_reported;
  //    no numeric volume observed at all → unavailable (missing is never read as zero).
  const seen = new Set<string>();
  const distinct = (pools?.value.rows ?? []).filter((p) => (seen.has(p.poolId) ? false : (seen.add(p.poolId), true)));
  const h24 = (p: (typeof distinct)[number]) => (typeof p.volumeUsd.h24 === "number" && Number.isFinite(p.volumeUsd.h24) ? p.volumeUsd.h24 : null);
  const poolVols = distinct.map(h24).filter((x): x is number => x !== null);
  const tv = r.token?.value.volumeUsdH24;
  const tokenVol = typeof tv === "number" && Number.isFinite(tv) ? tv : null;
  const observed = [...poolVols, ...(tokenVol !== null ? [tokenVol] : [])];
  const actDetail = {
    tokenVolumeUsdH24: tokenVol,
    poolsWithVolumeH24: pools ? poolVols.filter((x) => x > 0).length : null,
    poolsWithoutVolumeData: pools ? distinct.length - poolVols.length : null,
  };
  const actProv = uniq(tokenVol !== null ? r.token?.provenance : [], poolVols.length ? pools?.provenance : []);
  let historicalActivity: MarketSurface["historicalActivity"];
  if (observed.length === 0) {
    historicalActivity = {
      status: "unavailable",
      level: "unresolved",
      detail: { ...actDetail, reason: !pools && !r.token ? (gap("pools") ?? gap("token") ?? "no activity source returned") : "sources returned no numeric 24h volume (missing is not zero)" },
      doesNotProve: DNP.activity,
      provenance: [],
    };
  } else {
    historicalActivity = { status: observed.some((x) => x > 0) ? "activity_reported" : "no_activity_reported", level: "aggregator_report", detail: { ...actDetail, reason: null }, doesNotProve: DNP.activity, provenance: actProv };
    if (poolSurface.status === "pools_observed" && historicalActivity.status === "no_activity_reported") notes.push("Pools were observed but only zero 24h volume was reported: a discovered pool does not show substantial activity.");
  }

  // 4. Execution access (quote evidence)
  const l = r.exitLadder;
  let executionAccess: MarketSurface["executionAccess"];
  if (!l) executionAccess = { status: "unavailable", level: "unresolved", detail: { quotedRungs: 0, failedRungs: 0, rungsUsd: [], reason: gap("ladder") ?? "no ladder" }, doesNotProve: DNP.access, provenance: [] };
  else if (l.mode === "screening_only" && l.rungs.length === 0)
    executionAccess = { status: "not_requested", level: "not_requested", detail: { quotedRungs: 0, failedRungs: 0, rungsUsd: [], reason: l.unresolved[0]?.reason ?? gap("ladder") ?? "quotes not requested" }, doesNotProve: DNP.access, provenance: [] };
  else {
    const q = l.rungs.filter((x) => x.level !== "unresolved");
    const f = l.rungs.length - q.length;
    executionAccess = {
      status: q.length === 0 ? "no_quotes" : f > 0 ? "partial" : "quotes_available",
      level: q.length ? "quote_observation" : "unresolved",
      detail: { quotedRungs: q.length, failedRungs: f, rungsUsd: l.rungs.map((x) => x.value.notionalUsd), reason: null },
      doesNotProve: DNP.access,
      provenance: uniq(...l.rungs.map((x) => x.provenance)),
    };
  }

  // 5. Settlement: never inferred from quotes.
  const settlement: MarketSurface["settlement"] = {
    status: "not_requested",
    level: "not_requested",
    detail: { reason: "No transaction signature was supplied; settlement requires a separate verifier (see verifyExecutionLineage, not implemented)." },
    doesNotProve: DNP.settlement,
    provenance: [],
  };
  if (executionAccess.status === "quotes_available" || executionAccess.status === "partial") notes.push("Quotes are available but there is no settlement evidence: quote availability does not show realized execution.");
  if (poolSurface.status === "pools_observed") notes.push("Reported TVL is marked capital, not executable depth.");

  return { mint, mintIdentity, poolSurface, historicalActivity, executionAccess, settlement, notes };
}
