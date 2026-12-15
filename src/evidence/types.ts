/**
 * Evidence discipline for LongTail Exit Radar.
 *
 * Concepts adapted (not copied) from egpivo/onchain-execution-lineage
 * (EvidenceLevel, AttributionClaim, UnresolvedField) and egpivo/rwa-audit
 * (Provenance envelope, ClaimStatus). Both MIT, (c) 2026 Joseph (Wen-Ting) Wang.
 */

export type SourceId = "coingecko" | "geckoterminal" | "jupiter" | "solana_rpc" | "minimax";

/** How a value was obtained. Ordered strongest -> weakest. */
export type EvidenceLevel =
  | "rpc_observation" //   read directly from Solana account state
  | "quote_observation" // a router quote: NOT a realized execution
  | "aggregator_report" // third-party indexed value (TVL, volume, OHLCV)
  | "derived" //           computed by this app from the above
  | "unresolved"; //       explicitly missing; never silently filled

export interface Provenance {
  source: SourceId;
  /** Request URL with credentials stripped. */
  requestUrl: string;
  /** ISO-8601 time the response was received. */
  fetchedAt: string;
  /** Source-reported freshness marker, if any (slot, block, updated_at). */
  sourceTimestamp?: string;
  fromCache: boolean;
  /** sha256 of the raw response body. */
  bodySha256?: string;
}

export interface Evidence<T> {
  value: T;
  level: EvidenceLevel;
  provenance: Provenance[];
  /** Caveats that must travel with the value into the report. */
  caveats: string[];
}

export interface Unresolved {
  field: string;
  reason: string;
  /** What evidence would resolve it. */
  wouldResolve?: string;
}

export type ClaimStatus = "supported" | "partial" | "unresolved";

/** A sentence the report may state, with the evidence it rests on. */
export interface Claim {
  id: string;
  statement: string;
  status: ClaimStatus;
  evidence: Evidence<unknown>[];
  unresolved: Unresolved[];
}
