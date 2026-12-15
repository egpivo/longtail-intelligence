import type { Provenance, SourceId } from "../evidence/types.ts";

/**
 * Typed request. GET for REST APIs (CoinGecko, GeckoTerminal, Jupiter);
 * POST with a JSON body for Solana JSON-RPC.
 */
export type SourceRequest =
  | { method: "GET"; url: string; query?: Record<string, string> }
  | { method: "POST"; url: string; body: unknown };

export interface SourceResponse<T = unknown> {
  status: number;
  body: T;
  provenance: Provenance;
}

/**
 * Adapter contract, modelled on rwa-audit's SourceAdapter (sources/adapter.rs).
 * Implementations call `transportRequest`, which enforces the host and
 * credential policy in hosts.ts.
 */
export interface SourceAdapter {
  readonly id: SourceId;
  request<T = unknown>(req: SourceRequest): Promise<SourceResponse<T>>;
}

export interface SourceProfile {
  id: SourceId;
  baseUrl: string;
  /** Minimum spacing between requests, ms (G1). */
  rateLimitMs: number;
  /** Response cache TTL, ms. 0 disables caching (G1). Quotes use a short TTL. */
  cacheTtlMs: number;
}
