/**
 * Total upstream request budget of one run_router_loo call: the quote experiment
 * (requestBudget(), Jupiter arms only) plus the CoinGecko reference-price request.
 * Single definition shared by ResearchProvider (enforcement) and the CORDIS resolver (plans).
 */
import { requestBudget } from "../routing/experiment.ts";
import type { ExperimentConfig } from "../routing/types.ts";

export const REFERENCE_PRICE_REQUESTS = 1;

export function probeBudget(cfg: Pick<ExperimentConfig, "sizesUsd" | "observationsPerSize" | "routers">): { quoteExperimentRequests: number; referencePriceRequests: number; totalRequests: number } {
  const q = requestBudget(cfg as ExperimentConfig);
  return { quoteExperimentRequests: q, referencePriceRequests: REFERENCE_PRICE_REQUESTS, totalRequests: q + REFERENCE_PRICE_REQUESTS };
}
