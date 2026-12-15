/**
 * Routing Research Harness: data model (D26).
 *
 * Research question: how dependent is a token's QUOTED execution quality on individual
 * routing sources, and how good is the fallback quote when one source is excluded?
 * Terminology: "quote-stage dependency" and "fallback quality". Nothing here measures
 * realized execution, executable capacity, production router share or outage resilience.
 *
 * Raw observations (RawQuote) are kept separate from derived metrics (MatchedSetResult).
 */
import type { Provenance } from "../evidence/types.ts";

/** Routers documented for Jupiter V2 /order `excludeRouters` (verified 2026-12-13). */
export const DOCUMENTED_ROUTERS = ["metis", "jupiterz", "dflow", "okx"] as const;
export type RouterId = (typeof DOCUMENTED_ROUTERS)[number];

/**
 * Router selection layer, NOT a venue or pool. Classification of the selected router:
 * - amm_aggregator: route steps are AMM/venue hops (Metis).
 * - rfq: market-maker quote; no pool hops (JupiterZ).
 * - external_aggregator: third-party routing engine; its steps are not pool evidence (DFlow, OKX).
 */
export type RouterClass = "amm_aggregator" | "rfq" | "external_aggregator" | "unknown";
export const ROUTER_CLASS: Record<string, RouterClass> = { metis: "amm_aggregator", jupiterz: "rfq", dflow: "external_aggregator", okx: "external_aggregator" };
export const routerClass = (r: string | null): RouterClass => (r && ROUTER_CLASS[r]) || "unknown";

/** One routePlan step as returned. `percent`/`bps` are shares of that step's input leg, not of the whole order. */
export interface RouteStep {
  /** Venue label (a liquidity venue or RFQ label), not a pool. */
  venueLabel: string | null;
  /** Pool / market account id when the router reports one. */
  marketKey: string | null;
  inputMint: string | null;
  outputMint: string | null;
  inAmountRaw: string | null;
  outAmountRaw: string | null;
  /** routePlan `bps` as reported (base unverified: see partialAllocationSteps). Route allocation, NOT pool liquidity share. */
  allocationBps: number | null;
}

export type Arm = { kind: "baseline"; label: "A1" | "A2" } | { kind: "exclude"; router: RouterId };

export interface QuoteRequest {
  inputMint: string;
  outputMint: string;
  amountRaw: string;
  /** Routers excluded via the API parameter. Never simulated by filtering a returned route. */
  excludeRouters: RouterId[];
  /** Sent on every arm so all arms share one API mode (any optional param ⇒ mode "manual"). */
  slippageBps: number;
}

export interface RawQuote {
  arm: Arm;
  request: QuoteRequest;
  requestedAt: string;
  respondedAt: string | null;
  httpStatus: number | null;
  ok: boolean;
  failureReason: string | null;
  /** API-reported mode ("ultra" | "manual"); arms are comparable only within one mode. */
  apiMode: string | null;
  selectedRouter: string | null;
  inAmountRaw: string | null;
  outAmountRaw: string | null;
  priceImpactPoints: number | null;
  requestId: string | null;
  routePlan: RouteStep[];
  provenance: Provenance | null;
}

export interface Intent {
  inputMint: string;
  outputMint: string;
  inputDecimals: number;
  outputDecimals: number;
  sizeUsd: number;
  amountRaw: string;
  reference: { priceUsd: number; observedAt: string; provenance: Provenance[] };
}

export interface ExperimentConfig {
  routers: RouterId[];
  sizesUsd: number[];
  observationsPerSize: number;
  seed: number;
  maxDriftBps: number;
  maxBracketSpanMs: number;
  slippageBps: number;
  maxRequests: number;
}

export const DEFAULT_CONFIG: Omit<ExperimentConfig, "sizesUsd"> = {
  routers: [...DOCUMENTED_ROUTERS],
  observationsPerSize: 1,
  seed: 20260823,
  // Defaults from "Who Owns Execution on Solana?" (b0x_20260803): |A1−A2| < 5 bps; span ≤ 20 s.
  maxDriftBps: 5,
  maxBracketSpanMs: 20_000,
  slippageBps: 50,
  maxRequests: 60,
};
