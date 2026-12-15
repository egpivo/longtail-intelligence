import type { Provenance } from "../evidence/types.ts";
import type { JupiterV2Order } from "../quotes/jupiterV2.ts";
import { SourceClient } from "./client.ts";
import { SourceHttpError, type FetchLike } from "./transport.ts";

export const JUPITER_ORDER_URL = "https://api.jup.ag/swap/v2/order";

export type OrderResult =
  | { ok: true; body: JupiterV2Order; provenance: Provenance }
  | { ok: false; status: number | null; reason: string; requestUrl: string | null };

/**
 * Jupiter Swap API V2 quotes. `taker` is never sent, so no transaction is built.
 * There is deliberately no /execute or /build client in this codebase.
 */
export class JupiterClient {
  private readonly http: SourceClient;
  constructor(opts: { apiKey?: string | undefined; fetchImpl?: FetchLike; now?: () => Date; sleep?: (ms: number) => Promise<void>; minIntervalMs?: number }) {
    this.http = new SourceClient({
      source: "jupiter",
      credential: opts.apiKey,
      // Keyless tier is 0.5 RPS; keyed Free tier is 1 RPS. Default to the safe side.
      minIntervalMs: opts.minIntervalMs ?? (opts.apiKey ? 1_100 : 2_100),
      cacheTtlMs: 15_000,
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      ...(opts.now ? { now: opts.now } : {}),
      ...(opts.sleep ? { sleep: opts.sleep } : {}),
    });
  }

  async order(q: { inputMint: string; outputMint: string; amountRaw: string; slippageBps: number }): Promise<OrderResult> {
    try {
      const r = await this.http.request<JupiterV2Order>({
        method: "GET",
        url: JUPITER_ORDER_URL,
        query: { inputMint: q.inputMint, outputMint: q.outputMint, amount: q.amountRaw, slippageBps: String(q.slippageBps) },
      });
      return { ok: true, body: r.body, provenance: r.provenance };
    } catch (e) {
      if (e instanceof SourceHttpError) {
        let reason = `HTTP ${e.status}`;
        try {
          const b = JSON.parse(e.bodySnippet);
          if (typeof b?.error === "string") reason = b.error;
        } catch {
          /* keep status-only reason */
        }
        return { ok: false, status: e.status, reason, requestUrl: e.requestUrl };
      }
      return { ok: false, status: null, reason: (e as Error).message, requestUrl: null };
    }
  }
}
