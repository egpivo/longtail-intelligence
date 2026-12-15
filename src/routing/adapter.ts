/**
 * Quote adapter for the routing harness. Read-only: `taker` is never sent, so the API
 * returns no transaction, and any response carrying one is rejected. No cache: the A1
 * and A2 baselines are identical requests and must both reach the API.
 */
import type { Provenance } from "../evidence/types.ts";
import { SourceClient } from "../sources/client.ts";
import { SourceHttpError, type FetchLike } from "../sources/transport.ts";
import type { Arm, QuoteRequest, RawQuote, RouteStep } from "./types.ts";

export const JUPITER_V2_ORDER_URL = "https://api.jup.ag/swap/v2/order";

export interface QuoteAdapter {
  /** False ⇒ exclusion arms are BLOCKED; they are never simulated. */
  readonly supportsRouterExclusion: boolean;
  readonly name: string;
  /** `signal` aborts an in-flight request (probe deadline); the arm is then recorded as failed. */
  quote(arm: Arm, req: QuoteRequest, signal?: AbortSignal): Promise<RawQuote>;
}

interface V2Step {
  percent?: number;
  bps?: number;
  swapInfo?: { label?: string; ammKey?: string; inputMint?: string; outputMint?: string; inAmount?: string; outAmount?: string };
}
interface V2Order {
  mode?: string;
  router?: string;
  inAmount?: string;
  outAmount?: string;
  priceImpact?: number;
  requestId?: string;
  routePlan?: V2Step[];
  transaction?: string | null;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
const rawInt = (v: unknown): string | null => (typeof v === "string" && /^\d+$/.test(v) ? v : null);

export function parseRoutePlan(plan: unknown): RouteStep[] {
  if (!Array.isArray(plan)) return [];
  return (plan as V2Step[]).map((s) => ({
    venueLabel: str(s?.swapInfo?.label),
    marketKey: str(s?.swapInfo?.ammKey),
    inputMint: str(s?.swapInfo?.inputMint),
    outputMint: str(s?.swapInfo?.outputMint),
    inAmountRaw: rawInt(s?.swapInfo?.inAmount),
    outAmountRaw: rawInt(s?.swapInfo?.outAmount),
    // Only the reported `bps` is kept; `percent` has a different, unverified base and is not converted.
    allocationBps: typeof s?.bps === "number" && Number.isFinite(s.bps) ? s.bps : null,
  }));
}

/** Build a RawQuote from a V2 /order body. Missing values stay null; nothing defaults to zero. */
export function rawFromV2(arm: Arm, req: QuoteRequest, body: unknown, meta: { requestedAt: string; respondedAt: string; httpStatus: number; provenance: Provenance | null }): RawQuote {
  const b = (body ?? {}) as V2Order;
  if (b.transaction !== null && b.transaction !== undefined) {
    return { ...emptyQuote(arm, req, meta.requestedAt), respondedAt: meta.respondedAt, httpStatus: meta.httpStatus, failureReason: "response carried a transaction; rejected (read-only harness)", provenance: meta.provenance };
  }
  const out = rawInt(b.outAmount);
  return {
    arm,
    request: req,
    requestedAt: meta.requestedAt,
    respondedAt: meta.respondedAt,
    httpStatus: meta.httpStatus,
    ok: out !== null,
    failureReason: out === null ? "missing outAmount" : null,
    apiMode: str(b.mode),
    selectedRouter: str(b.router),
    inAmountRaw: rawInt(b.inAmount),
    outAmountRaw: out,
    priceImpactPoints: typeof b.priceImpact === "number" && Number.isFinite(b.priceImpact) ? b.priceImpact : null,
    requestId: str(b.requestId),
    routePlan: parseRoutePlan(b.routePlan),
    provenance: meta.provenance,
  };
}

export function emptyQuote(arm: Arm, req: QuoteRequest, requestedAt: string): RawQuote {
  return { arm, request: req, requestedAt, respondedAt: null, httpStatus: null, ok: false, failureReason: null, apiMode: null, selectedRouter: null, inAmountRaw: null, outAmountRaw: null, priceImpactPoints: null, requestId: null, routePlan: [], provenance: null };
}

export class JupiterV2QuoteAdapter implements QuoteAdapter {
  readonly supportsRouterExclusion = true; // verified live 2026-12-13 (docs/ROUTING_HARNESS.md)
  readonly name = "jupiter-v2-order";
  private readonly http: SourceClient;
  private readonly now: () => Date;
  constructor(opts: { apiKey?: string | undefined; fetchImpl?: FetchLike; now?: () => Date; sleep?: (ms: number) => Promise<void>; minIntervalMs?: number }) {
    this.now = opts.now ?? (() => new Date());
    this.http = new SourceClient({
      source: "jupiter",
      credential: opts.apiKey,
      minIntervalMs: opts.minIntervalMs ?? (opts.apiKey ? 1_100 : 2_100),
      cacheTtlMs: 0,
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      now: this.now,
      ...(opts.sleep ? { sleep: opts.sleep } : {}),
    });
  }

  async quote(arm: Arm, req: QuoteRequest, signal?: AbortSignal): Promise<RawQuote> {
    const requestedAt = this.now().toISOString();
    const query: Record<string, string> = { inputMint: req.inputMint, outputMint: req.outputMint, amount: req.amountRaw, slippageBps: String(req.slippageBps) };
    if (req.excludeRouters.length) query.excludeRouters = req.excludeRouters.join(",");
    try {
      const r = await this.http.request<unknown>({ method: "GET", url: JUPITER_V2_ORDER_URL, query }, signal ? { signal } : {});
      return rawFromV2(arm, req, r.body, { requestedAt, respondedAt: this.now().toISOString(), httpStatus: 200, provenance: r.provenance });
    } catch (e) {
      const q = emptyQuote(arm, req, requestedAt);
      q.respondedAt = this.now().toISOString();
      if (e instanceof SourceHttpError) {
        q.httpStatus = e.status;
        let reason = `HTTP ${e.status}`;
        try {
          const b = JSON.parse(e.bodySnippet);
          if (typeof b?.error === "string") reason = `HTTP ${e.status}: ${b.error}`;
        } catch {
          /* status only */
        }
        q.failureReason = reason;
      } else q.failureReason = signal?.aborted ? "timeout: in-flight request aborted at probe deadline" : (e as Error).message;
      return q;
    }
  }
}
