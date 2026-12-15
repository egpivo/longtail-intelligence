import type { SourceId } from "../evidence/types.ts";
import { transportRequest, type FetchLike } from "./transport.ts";
import type { SourceRequest, SourceResponse } from "./types.ts";

/**
 * Per-source client: the secure transport plus minimum request spacing and an
 * in-memory TTL cache (per Worker isolate / per Node process).
 *
 * Adapted from egpivo/rwa-audit sources/{registry,cache}.rs (MIT,
 * (c) 2026 Joseph (Wen-Ting) Wang): rate_limit_ms spacing, TTL expiry,
 * cache key from method + URL + query/body.
 */
export interface ClientOptions {
  source: SourceId;
  credential?: string | undefined;
  /** Minimum ms between requests to this source. */
  minIntervalMs?: number;
  /** Cache TTL in ms. 0 disables caching. */
  cacheTtlMs?: number;
  fetchImpl?: FetchLike;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

export class SourceClient {
  readonly source: SourceId;
  private readonly opts: ClientOptions;
  private readonly cache = new Map<string, { at: number; res: SourceResponse<unknown> }>();
  private chain: Promise<void> = Promise.resolve();
  private lastAt = -Infinity;

  constructor(opts: ClientOptions) {
    this.source = opts.source;
    this.opts = opts;
  }

  private nowMs(): number {
    return (this.opts.now ?? (() => new Date()))().getTime();
  }

  static cacheKey(req: SourceRequest): string {
    if (req.method === "GET") {
      const q = Object.entries(req.query ?? {}).sort(([a], [b]) => a.localeCompare(b));
      return `GET ${req.url} ${JSON.stringify(q)}`;
    }
    return `POST ${req.url} ${JSON.stringify(req.body)}`;
  }

  async request<T = unknown>(req: SourceRequest, opts: { bypassCache?: boolean; signal?: AbortSignal } = {}): Promise<SourceResponse<T>> {
    const ttl = this.opts.cacheTtlMs ?? 0;
    const key = SourceClient.cacheKey(req);
    if (ttl > 0 && !opts.bypassCache) {
      const hit = this.cache.get(key);
      if (hit && this.nowMs() - hit.at <= ttl) {
        return { ...(hit.res as SourceResponse<T>), provenance: { ...hit.res.provenance, fromCache: true } };
      }
    }
    const res = await this.throttled(() =>
      transportRequest<T>(req, {
        source: this.opts.source,
        credential: this.opts.credential,
        ...(this.opts.fetchImpl ? { fetchImpl: this.opts.fetchImpl } : {}),
        ...(this.opts.now ? { now: this.opts.now } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      }),
    );
    if (ttl > 0) this.cache.set(key, { at: this.nowMs(), res });
    return res;
  }

  /** Serialise requests and keep at least minIntervalMs between their starts. */
  private throttled<T>(fn: () => Promise<T>): Promise<T> {
    const gap = this.opts.minIntervalMs ?? 0;
    const sleep = this.opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const run = this.chain.then(async () => {
      const wait = this.lastAt + gap - this.nowMs();
      if (wait > 0) await sleep(wait);
      this.lastAt = this.nowMs();
    });
    this.chain = run.catch(() => undefined);
    return run.then(fn);
  }
}
