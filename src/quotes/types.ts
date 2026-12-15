import type { Evidence, Unresolved } from "../evidence/types.ts";

/**
 * One rung of an exit ladder, from Jupiter Swap API V2 `GET /swap/v2/order`
 * called WITHOUT `taker` (quote only; `transaction` must be null).
 */
export interface ExitQuoteRung {
  notionalUsd: number;
  inAmountRaw: string;
  /** null when the router returned no route. Never estimated from TVL. */
  outAmountRaw: string | null;
  /**
   * Quote's minimum output after slippage (`otherAmountThreshold`).
   * A quoted figure only: not an on-chain guarantee, since no transaction
   * is built or submitted.
   */
  minOutAmountRaw: string | null;
  effectivePrice: number | null;
  /** V2 `priceImpact` (percentage points) / 100. Decimal fraction: 0.01 = 1%. */
  priceImpact: number | null;
  /** Which Jupiter router won the quote (metis | jupiterz | dflow | okx). */
  router: string | null;
  routeLabels: string[];
  routeHops: number;
  /** Not in the documented V2 schema; kept when the response supplies it. */
  contextSlot: number | null;
  requestId: string | null;
  quotedAt: string;
}

export interface ExitLadder {
  mode: "quoted" | "screening_only";
  inputMint: string;
  outputMint: string;
  rungs: Evidence<ExitQuoteRung>[];
  unresolved: Unresolved[];
}
