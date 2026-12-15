/**
 * Per-request and global resource limits for tool calls (D27). Fail closed: a call that
 * cannot reserve its whole budget is rejected before any upstream request.
 * Rolling-window events live in memory, optionally mirrored to a synchronous store. The
 * remote MCP runs one limiter inside a single Durable Object instance (McpResearchState)
 * whose SQLite KV is that store, so every Worker isolate shares the same counts.
 */
export interface Limits {
  /** Max upstream requests one routing probe may issue. */
  maxRequestsPerProbe: number;
  /** Rolling-window caps. */
  windowMs: number;
  maxProbesPerPrincipal: number;
  maxProbeRequestsGlobal: number;
  maxReadCallsPerPrincipal: number;
  /** Concurrency. */
  maxConcurrentProbesPerPrincipal: number;
  maxConcurrentProbesGlobal: number;
  /** Wall-clock deadline for one probe; quotes after it are not sent. */
  probeTimeoutMs: number;
}

export const DEFAULT_LIMITS: Limits = {
  maxRequestsPerProbe: 30,
  windowMs: 3_600_000,
  maxProbesPerPrincipal: 5,
  maxProbeRequestsGlobal: 300,
  maxReadCallsPerPrincipal: 30,
  maxConcurrentProbesPerPrincipal: 1,
  maxConcurrentProbesGlobal: 2,
  probeTimeoutMs: 120_000,
};

export class LimitError extends Error {
  readonly retryAfterSec: number | null;
  constructor(message: string, retryAfterSec: number | null = null) {
    super(message);
    this.retryAfterSec = retryAfterSec;
  }
}

export interface LimitEvent {
  at: number;
  principal: string;
  kind: "probe" | "read";
  requests: number;
}

/** Synchronous persistence for rolling-window events (e.g. Durable Object SQLite KV). */
export interface LimitStore {
  load(): LimitEvent[];
  save(events: LimitEvent[]): void;
}

export class ResourceLimiter {
  readonly limits: Limits;
  private readonly now: () => number;
  private readonly events: LimitEvent[];
  private readonly store: LimitStore | null;
  private readonly active = new Map<string, number>();
  private activeGlobal = 0;
  constructor(limits: Partial<Limits> = {}, now: () => number = Date.now, store: LimitStore | null = null) {
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.now = now;
    this.store = store;
    this.events = store ? store.load() : [];
  }
  private prune() {
    const cut = this.now() - this.limits.windowMs;
    while (this.events.length && this.events[0]!.at <= cut) this.events.shift();
  }
  private record(e: LimitEvent) {
    this.events.push(e);
    this.store?.save(this.events);
  }
  private retryAfter(): number {
    const oldest = this.events[0];
    return oldest ? Math.max(1, Math.ceil((oldest.at + this.limits.windowMs - this.now()) / 1000)) : 1;
  }

  /** Read-tool call accounting. */
  admitRead(principal: string): void {
    this.prune();
    const n = this.events.filter((e) => e.principal === principal && e.kind === "read").length;
    if (n >= this.limits.maxReadCallsPerPrincipal) throw new LimitError("read call rate limit reached", this.retryAfter());
    this.record({ at: this.now(), principal, kind: "read", requests: 0 });
  }

  /**
   * Reserve a probe: checks per-probe budget, rolling caps and concurrency, then holds a
   * slot. The caller MUST call the returned release() in a finally block.
   */
  reserveProbe(principal: string, requestBudget: number): () => void {
    this.prune();
    if (!(requestBudget > 0) || requestBudget > this.limits.maxRequestsPerProbe) throw new LimitError(`request budget ${requestBudget} exceeds per-probe maximum ${this.limits.maxRequestsPerProbe}`);
    const mine = this.events.filter((e) => e.principal === principal && e.kind === "probe").length;
    if (mine >= this.limits.maxProbesPerPrincipal) throw new LimitError("probe rate limit reached for this principal", this.retryAfter());
    const used = this.events.filter((e) => e.kind === "probe").reduce((s, e) => s + e.requests, 0);
    if (used + requestBudget > this.limits.maxProbeRequestsGlobal) throw new LimitError("global probe request budget exhausted", this.retryAfter());
    if ((this.active.get(principal) ?? 0) >= this.limits.maxConcurrentProbesPerPrincipal) throw new LimitError("a probe is already running for this principal");
    if (this.activeGlobal >= this.limits.maxConcurrentProbesGlobal) throw new LimitError("too many concurrent probes");
    // Charge the full budget up front: a probe cannot exceed what it reserved.
    this.record({ at: this.now(), principal, kind: "probe", requests: requestBudget });
    this.active.set(principal, (this.active.get(principal) ?? 0) + 1);
    this.activeGlobal++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active.set(principal, (this.active.get(principal) ?? 1) - 1);
      this.activeGlobal--;
    };
  }
}
