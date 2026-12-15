/**
 * Cross-isolate rate limiting for /api/research (G2.4, D23).
 *
 * One coordinated Durable Object instance (LIMITER_NAME) holds the global counter and
 * every per-client counter. Cloudflare routes all requests for that name to a single
 * instance, so counts are shared by all Worker isolates. Both limits are checked, and
 * both counters written, in one synchronous section of SQLite-backed KV calls: nothing
 * can interleave, and a rejected request consumes neither quota.
 *
 * Windows are fixed and epoch-aligned: window n covers [n·W, (n+1)·W) with W = windowSec
 * (for 3600 s, each UTC clock hour). Keys carry W and n, so counters from a finished
 * window never affect a new one; an alarm at the window end deletes finished windows.
 * Raw IP addresses are never stored: clients are HMAC-SHA-256(RATE_LIMIT_HASH_KEY, ip).
 */

export interface LimitPolicy {
  perClient: number;
  global: number;
  windowSec: number;
}

export interface CheckRequest extends LimitPolicy {
  /** HMAC client id (32 hex) or "anonymous". Never a raw IP. */
  client: string;
}

export interface Decision {
  allowed: boolean;
  /** Which limit rejected the request (client is checked first). */
  scope?: "client" | "global";
  /** Seconds until the current window ends (≥ 1). */
  retryAfterSec: number;
}

export const windowIndex = (nowMs: number, windowSec: number) => Math.floor(nowMs / (windowSec * 1000));
const windowEndMs = (n: number, windowSec: number) => (n + 1) * windowSec * 1000;

/** Pure decision from the current counts. Counts change only if `allowed`. */
export function decide(clientCount: number, globalCount: number, nowMs: number, p: LimitPolicy): Decision {
  const n = windowIndex(nowMs, p.windowSec);
  const retryAfterSec = Math.max(1, Math.ceil((windowEndMs(n, p.windowSec) - nowMs) / 1000));
  if (clientCount >= p.perClient) return { allowed: false, scope: "client", retryAfterSec };
  if (globalCount >= p.global) return { allowed: false, scope: "global", retryAfterSec };
  return { allowed: true, retryAfterSec };
}

const CLIENT_RE = /^(anonymous|[0-9a-f]{32})$/;
const isInt = (v: unknown, lo: number, hi: number) => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi;
export function validCheck(x: unknown): x is CheckRequest {
  const q = x as CheckRequest;
  return !!q && typeof q.client === "string" && CLIENT_RE.test(q.client) && isInt(q.perClient, 0, 100_000) && isInt(q.global, 0, 1_000_000) && isInt(q.windowSec, 1, 86_400);
}

/* ---- Minimal Durable Object surface (avoids a @cloudflare/workers-types dependency) ---- */

export interface SyncKv {
  get(key: string): unknown;
  put(key: string, value: unknown): void;
  delete(key: string): boolean;
  list(options?: { prefix?: string }): Iterable<[string, unknown]>;
}
export interface DoStorage {
  kv: SyncKv;
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTimeMs: number): Promise<void>;
}
export interface DoState {
  storage: DoStorage;
}
export interface DoStub {
  fetch(input: string, init?: RequestInit): Promise<Response>;
}
export interface DoNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): DoStub;
}

/** The single coordinated instance. */
export const LIMITER_NAME = "research";

/** Key layout: w:<windowSec>:<n>:g and w:<windowSec>:<n>:c:<client>. */
export const globalKey = (p: { windowSec: number }, n: number) => `w:${p.windowSec}:${n}:g`;
export const clientKeyName = (p: { windowSec: number }, n: number, client: string) => `w:${p.windowSec}:${n}:c:${client}`;
function parseKey(k: string): { windowSec: number; n: number } | null {
  const [tag, ws, n] = k.split(":");
  const windowSec = Number(ws);
  const idx = Number(n);
  return tag === "w" && Number.isInteger(windowSec) && windowSec > 0 && Number.isInteger(idx) ? { windowSec, n: idx } : null;
}

export class ResearchRateLimiter {
  private readonly state: DoState;
  private readonly now: () => number;
  constructor(state: DoState, _env?: unknown, now: () => number = Date.now) {
    this.state = state;
    this.now = now;
  }

  async fetch(req: Request): Promise<Response> {
    if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return new Response("bad request", { status: 400 });
    }
    if (!validCheck(body)) return new Response("bad request", { status: 400 });

    // ---- Synchronous section: read both counters, decide, write both or neither. ----
    const kv = this.state.storage.kv;
    const now = this.now();
    const n = windowIndex(now, body.windowSec);
    const gk = globalKey(body, n);
    const ck = clientKeyName(body, n, body.client);
    const g = (kv.get(gk) as number | undefined) ?? 0;
    const c = (kv.get(ck) as number | undefined) ?? 0;
    const decision = decide(c, g, now, body);
    if (decision.allowed) {
      kv.put(gk, g + 1);
      kv.put(ck, c + 1);
    }
    // ---- end synchronous section ----

    const end = windowEndMs(n, body.windowSec);
    const alarm = await this.state.storage.getAlarm();
    if (alarm === null || alarm > end) await this.state.storage.setAlarm(end);
    return Response.json(decision);
  }

  /** Delete counters of finished windows; reschedule for any window still live. */
  async alarm(): Promise<void> {
    const kv = this.state.storage.kv;
    const now = this.now();
    let next = Infinity;
    for (const [k] of [...kv.list({ prefix: "w:" })]) {
      const p = parseKey(k);
      if (!p) {
        kv.delete(k);
        continue;
      }
      const end = windowEndMs(p.n, p.windowSec);
      if (end <= now) kv.delete(k);
      else next = Math.min(next, end);
    }
    if (next !== Infinity) await this.state.storage.setAlarm(next);
  }
}

/* ---- Worker-side gate ---- */

export interface LimiterEnv {
  RESEARCH_LIMITER?: DoNamespace;
  /** Secret HMAC key for client identifiers; ≥ 32 bytes (UTF-8). */
  RATE_LIMIT_HASH_KEY?: string;
  RESEARCH_LIMIT_PER_CLIENT?: string;
  RESEARCH_LIMIT_GLOBAL?: string;
  RESEARCH_LIMIT_WINDOW_SEC?: string;
}

/** Proposed defaults, pending Owner approval (D23). */
export const DEFAULT_LIMITS = { perClient: 5, global: 50, windowSec: 3600 } as const;
export const MIN_HASH_KEY_BYTES = 32;

export type GateResult = { ok: true } | { ok: false; status: 429 | 503; body: { error: string; scope?: "client" | "global"; retryAfterSec?: number }; retryAfterSec?: number };

function intVar(v: string | undefined, d: number): number | null {
  if (v === undefined || v === "") return d;
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

export const hashKeyOk = (k: string | undefined): k is string => typeof k === "string" && new TextEncoder().encode(k).length >= MIN_HASH_KEY_BYTES;

/** HMAC-SHA-256(key, ip), hex, first 32 chars. */
export async function clientKey(ip: string, secret: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(ip)));
  return [...sig.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Client identity is CF-Connecting-IP only (set by Cloudflare; X-Forwarded-For is
 * ignored). With no CF-Connecting-IP, all such requests share one "anonymous" bucket.
 */
export function clientIp(req: Request): string | null {
  const ip = req.headers.get("cf-connecting-ip")?.trim();
  return ip ? ip : null;
}

const unavailable = (error: string): GateResult => ({ ok: false, status: 503, body: { error } });

/**
 * Fails closed: a missing binding, missing/short hash key, bad config or limiter error
 * returns 503 and the research workflow is not started. Error text never includes the key.
 */
export async function researchGate(req: Request, env: LimiterEnv): Promise<GateResult> {
  const ns = env.RESEARCH_LIMITER;
  if (!ns || !hashKeyOk(env.RATE_LIMIT_HASH_KEY)) return unavailable("research is unavailable: rate limiter not configured");
  const perClient = intVar(env.RESEARCH_LIMIT_PER_CLIENT, DEFAULT_LIMITS.perClient);
  const global = intVar(env.RESEARCH_LIMIT_GLOBAL, DEFAULT_LIMITS.global);
  const windowSec = intVar(env.RESEARCH_LIMIT_WINDOW_SEC, DEFAULT_LIMITS.windowSec);
  if (perClient === null || global === null || windowSec === null || windowSec < 1 || windowSec > 86_400) return unavailable("research is unavailable: rate limiter misconfigured");

  try {
    const ip = clientIp(req);
    const client = ip ? await clientKey(ip, env.RATE_LIMIT_HASH_KEY) : "anonymous";
    const check: CheckRequest = { client, perClient, global, windowSec };
    const res = await ns.get(ns.idFromName(LIMITER_NAME)).fetch("https://rate-limiter/check", { method: "POST", body: JSON.stringify(check) });
    if (!res.ok) throw new Error(`limiter ${res.status}`);
    const d = (await res.json()) as Decision;
    if (d.allowed === true) return { ok: true };
    if (d.allowed !== false || !Number.isInteger(d.retryAfterSec)) throw new Error("bad limiter response");
    return { ok: false, status: 429, retryAfterSec: d.retryAfterSec, body: { error: "rate limit exceeded", ...(d.scope ? { scope: d.scope } : {}), retryAfterSec: d.retryAfterSec } };
  } catch {
    return unavailable("research is unavailable: rate limiter error");
  }
}
