import { afterEach, describe, expect, it, vi } from "vitest";
import { clientKey, clientKeyName, decide, DEFAULT_LIMITS, globalKey, LIMITER_NAME, researchGate, ResearchRateLimiter, windowIndex, type DoNamespace } from "../src/ratelimit/limiter.ts";
import { MemoryDoNamespace } from "../src/ratelimit/memory.ts";
import { handle, type Env } from "../src/worker.ts";
import { BONK } from "./helpers/fixtures.ts";

/** 64 hex chars, the shape of `openssl rand -hex 32` (not a real secret). */
const HASH_KEY = "0123456789abcdef".repeat(4);
const W = 60;
const T0 = 1_000 * W * 1000; // start of a window
const req = (ip?: string, extra: Record<string, string> = {}) =>
  new Request(`https://x/api/research?mint=${BONK}`, { headers: { ...(ip ? { "cf-connecting-ip": ip } : {}), ...extra } });

function env(ns: DoNamespace, over: Partial<Env> = {}): Env {
  return { COINGECKO_API_KEY: "k", RESEARCH_LIMITER: ns, RATE_LIMIT_HASH_KEY: HASH_KEY, RESEARCH_LIMIT_PER_CLIENT: "2", RESEARCH_LIMIT_GLOBAL: "100", RESEARCH_LIMIT_WINDOW_SEC: String(W), ...over };
}
function clock(start = T0) {
  let t = start;
  return { now: () => t, advance: (ms: number) => void (t += ms) };
}
/** Counters of the single coordinated instance for the current window. */
async function counts(ns: MemoryDoNamespace, now: number, ip?: string) {
  const inst = ns.instances.get(LIMITER_NAME);
  const n = windowIndex(now, W);
  const p = { windowSec: W };
  const client = ip ? await clientKey(ip, HASH_KEY) : "anonymous";
  return { global: (inst?.data.get(globalKey(p, n)) as number | undefined) ?? 0, client: (inst?.data.get(clientKeyName(p, n, client)) as number | undefined) ?? 0 };
}

afterEach(() => vi.unstubAllGlobals());

describe("decision", () => {
  it("rejects at either limit and reports time to the window end", () => {
    const p = { perClient: 2, global: 3, windowSec: W };
    expect(decide(0, 0, T0, p)).toEqual({ allowed: true, retryAfterSec: W });
    expect(decide(2, 0, T0 + 30_500, p)).toEqual({ allowed: false, scope: "client", retryAfterSec: 30 });
    expect(decide(1, 3, T0 + 59_999, p)).toEqual({ allowed: false, scope: "global", retryAfterSec: 1 });
  });
});

describe("atomic accounting (single coordinated Durable Object)", () => {
  it("both limits permit: both counters increment exactly once", async () => {
    const c = clock();
    const ns = new MemoryDoNamespace(c.now);
    expect((await researchGate(req("198.51.100.1"), env(ns))).ok).toBe(true);
    expect(await counts(ns, c.now(), "198.51.100.1")).toEqual({ global: 1, client: 1 });
    expect([...ns.instances.keys()]).toEqual([LIMITER_NAME]);
  });

  it("global limit reached: the rejected request does not consume client quota", async () => {
    const c = clock();
    const ns = new MemoryDoNamespace(c.now);
    const e = env(ns, { RESEARCH_LIMIT_PER_CLIENT: "5", RESEARCH_LIMIT_GLOBAL: "2" });
    await researchGate(req("198.51.100.1"), e);
    await researchGate(req("198.51.100.2"), e);
    const r = await researchGate(req("198.51.100.3"), e);
    expect(r).toMatchObject({ ok: false, status: 429, body: { scope: "global" } });
    expect(await counts(ns, c.now(), "198.51.100.3")).toEqual({ global: 2, client: 0 });
  });

  it("client limit reached: the rejected request does not consume global quota", async () => {
    const c = clock();
    const ns = new MemoryDoNamespace(c.now);
    const e = env(ns, { RESEARCH_LIMIT_PER_CLIENT: "2", RESEARCH_LIMIT_GLOBAL: "3" });
    await researchGate(req("198.51.100.1"), e);
    await researchGate(req("198.51.100.1"), e);
    for (let i = 0; i < 5; i++) expect(await researchGate(req("198.51.100.1"), e)).toMatchObject({ ok: false, status: 429, body: { scope: "client" } });
    expect(await counts(ns, c.now(), "198.51.100.1")).toEqual({ global: 2, client: 2 });
    // The remaining global slot is still available to another client.
    expect((await researchGate(req("198.51.100.2"), e)).ok).toBe(true);
  });

  it("concurrent requests cannot exceed either limit", async () => {
    const c = clock();
    const ns = new MemoryDoNamespace(c.now);
    const e = env(ns, { RESEARCH_LIMIT_PER_CLIENT: "3", RESEARCH_LIMIT_GLOBAL: "7" });
    const ips = ["203.0.113.1", "203.0.113.2", "203.0.113.3", "203.0.113.4"];
    const results = await Promise.all(Array.from({ length: 40 }, (_, i) => researchGate(req(ips[i % 4]), e).then((r) => [ips[i % 4]!, r] as const)));
    const ok = results.filter(([, r]) => r.ok);
    expect(ok).toHaveLength(7);
    for (const ip of ips) expect(ok.filter(([x]) => x === ip).length).toBeLessThanOrEqual(3);
    expect((await counts(ns, c.now())).global).toBe(7);
  });

  it("window reset and alarm cleanup (finished windows deleted, live window kept)", async () => {
    const c = clock();
    const ns = new MemoryDoNamespace(c.now);
    const e = env(ns);
    for (let i = 0; i < 2; i++) await researchGate(req("198.51.100.1"), e);
    expect((await researchGate(req("198.51.100.1"), e)).ok).toBe(false);
    const inst = ns.instances.get(LIMITER_NAME)!;
    expect(inst.alarm).toBe(T0 + W * 1000);
    // Next window starts before the alarm has run: old counters must not apply.
    c.advance(W * 1000);
    expect((await researchGate(req("198.51.100.1"), e)).ok).toBe(true);
    await ns.runAlarms();
    const n = windowIndex(c.now(), W);
    expect([...inst.data.keys()].every((k) => k.startsWith(`w:${W}:${n}:`))).toBe(true);
    expect(inst.data.size).toBe(2);
    expect(inst.alarm).toBe((n + 1) * W * 1000);
    c.advance(W * 1000);
    await ns.runAlarms();
    expect(inst.data.size).toBe(0);
    expect(inst.alarm).toBeNull();
  });

  it("shares state across Worker isolates (distinct env objects, same namespace)", async () => {
    const ns = new MemoryDoNamespace(clock().now);
    expect((await researchGate(req("198.51.100.9"), env(ns))).ok).toBe(true);
    expect((await researchGate(req("198.51.100.9"), env(ns))).ok).toBe(true);
    expect((await researchGate(req("198.51.100.9"), env(ns))).ok).toBe(false);
  });

  it("puts requests without CF-Connecting-IP into one shared bucket", async () => {
    const ns = new MemoryDoNamespace(clock().now);
    const e = env(ns);
    expect((await researchGate(req(), e)).ok).toBe(true);
    expect((await researchGate(req(), e)).ok).toBe(true);
    expect((await researchGate(req(), e)).ok).toBe(false);
  });

  it("ignores X-Forwarded-For and other spoofable headers", async () => {
    const ns = new MemoryDoNamespace(clock().now);
    const e = env(ns);
    for (let i = 0; i < 2; i++) await researchGate(req("198.51.100.1", { "x-forwarded-for": `10.0.0.${i}` }), e);
    expect((await researchGate(req("198.51.100.1", { "x-forwarded-for": "10.9.9.9", "x-real-ip": "10.9.9.9", "true-client-ip": "10.9.9.9" }), e)).ok).toBe(false);
    await researchGate(req(undefined, { "x-forwarded-for": "10.1.1.1" }), e);
    await researchGate(req(undefined, { "x-forwarded-for": "10.1.1.2" }), e);
    expect((await researchGate(req(undefined, { "x-forwarded-for": "10.1.1.3" }), e)).ok).toBe(false);
  });

  it("stores only an HMAC of the IP, never the raw address", async () => {
    const ns = new MemoryDoNamespace(clock().now);
    await researchGate(req("198.51.100.77"), env(ns));
    const stored = JSON.stringify([...ns.instances.values()].map((i) => [...i.data.entries()]));
    expect(stored).not.toContain("198.51.100.77");
    expect(stored).toContain(await clientKey("198.51.100.77", HASH_KEY));
  });

  it("uses the proposed defaults when vars are unset", async () => {
    const ns = new MemoryDoNamespace(clock().now);
    const e: Env = { COINGECKO_API_KEY: "k", RESEARCH_LIMITER: ns, RATE_LIMIT_HASH_KEY: HASH_KEY };
    const r = [];
    for (let i = 0; i <= DEFAULT_LIMITS.perClient; i++) r.push((await researchGate(req("198.51.100.1"), e)).ok);
    expect(r.filter(Boolean)).toHaveLength(DEFAULT_LIMITS.perClient);
  });

  it("the DO rejects non-POST, raw IPs as client ids and invalid policies", async () => {
    const ns = new MemoryDoNamespace(clock().now);
    const stub = ns.get(LIMITER_NAME);
    expect((await stub.fetch("https://l/")).status).toBe(405);
    for (const b of [{ client: "198.51.100.1", perClient: 1, global: 1, windowSec: 60 }, { client: "anonymous", perClient: -1, global: 1, windowSec: 60 }, { client: "anonymous", perClient: 1, global: 1, windowSec: 0 }])
      expect((await stub.fetch("https://l/", { method: "POST", body: JSON.stringify(b) })).status).toBe(400);
    expect(ResearchRateLimiter).toBeTypeOf("function");
  });
});

describe("fail closed (503)", () => {
  it("missing binding, invalid config, DO errors or a bad DO response", async () => {
    const ns = new MemoryDoNamespace(clock().now);
    const throwing: DoNamespace = { idFromName: (n) => n, get: () => ({ fetch: async () => { throw new Error("DO down"); } }) };
    const erroring: DoNamespace = { idFromName: (n) => n, get: () => ({ fetch: async () => new Response("x", { status: 500 }) }) };
    const garbage: DoNamespace = { idFromName: (n) => n, get: () => ({ fetch: async () => Response.json({ hello: 1 }) }) };
    const cases: Env[] = [
      { COINGECKO_API_KEY: "k", RATE_LIMIT_HASH_KEY: HASH_KEY },
      env(ns, { RESEARCH_LIMIT_PER_CLIENT: "abc" }),
      env(ns, { RESEARCH_LIMIT_WINDOW_SEC: "0" }),
      env(throwing),
      env(erroring),
      env(garbage),
    ];
    for (const e of cases) expect(await researchGate(req("198.51.100.1"), e)).toMatchObject({ ok: false, status: 503 });
  });

  it("HMAC key: missing, empty and short keys are rejected; ≥ 32 UTF-8 bytes accepted", async () => {
    const ns = new MemoryDoNamespace(clock().now);
    const base = { COINGECKO_API_KEY: "k", RESEARCH_LIMITER: ns };
    const bad: (string | undefined)[] = [undefined, "", "short", "x".repeat(31), "é".repeat(15)]; // é = 2 bytes → 30
    for (const k of bad) {
      const r = await researchGate(req("198.51.100.1"), { ...base, ...(k === undefined ? {} : { RATE_LIMIT_HASH_KEY: k }) });
      expect(r).toMatchObject({ ok: false, status: 503 });
      if (!r.ok && k) expect(JSON.stringify(r.body)).not.toContain(k);
    }
    expect(ns.instances.size).toBe(0);
    for (const k of ["x".repeat(32), "é".repeat(16), HASH_KEY]) expect((await researchGate(req("198.51.100.1"), { ...base, RATE_LIMIT_HASH_KEY: k })).ok).toBe(true);
  });
});

describe("/api/research via the Worker router", () => {
  it("rejected requests (429) return JSON + Retry-After and make zero upstream calls", async () => {
    const upstream = vi.fn(async () => new Response("{}", { status: 599 }));
    vi.stubGlobal("fetch", upstream);
    const ns = new MemoryDoNamespace(clock().now);
    const e = env(ns, { RESEARCH_LIMIT_PER_CLIENT: "1", MINIMAX_API_KEY: "mm" });
    await handle(req("198.51.100.1"), e); // allowed: reaches (stubbed) upstream
    const before = upstream.mock.calls.length;
    expect(before).toBeGreaterThan(0);
    const res = await handle(req("198.51.100.1"), e);
    expect(res.status).toBe(429);
    expect(res.headers.get("content-type")).toMatch(/application\/json/);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(await res.json()).toMatchObject({ error: "rate limit exceeded", scope: "client" });
    expect(upstream.mock.calls.length).toBe(before);
  });

  it("503 (missing limiter, short key, DO error) makes zero upstream calls", async () => {
    const upstream = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", upstream);
    const throwing: DoNamespace = { idFromName: (n) => n, get: () => ({ fetch: async () => { throw new Error("DO down"); } }) };
    for (const e of [{ COINGECKO_API_KEY: "k", MINIMAX_API_KEY: "mm" }, env(new MemoryDoNamespace(), { RATE_LIMIT_HASH_KEY: "short" }), env(throwing)] as Env[]) {
      const res = await handle(req("198.51.100.1"), e);
      expect(res.status).toBe(503);
      expect(await res.text()).not.toContain(HASH_KEY);
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it("validates input (400) before consuming quota", async () => {
    const ns = new MemoryDoNamespace();
    for (let i = 0; i < 5; i++) expect((await handle(new Request("https://x/api/research?mint=bad", { headers: { "cf-connecting-ip": "198.51.100.1" } }), env(ns))).status).toBe(400);
    expect(ns.instances.size).toBe(0);
  });

  it("does not rate-limit the other API routes", async () => {
    const ns = new MemoryDoNamespace();
    expect((await handle(new Request("https://x/api/radar?sort=bogus"), env(ns))).status).toBe(400);
    expect(ns.instances.size).toBe(0);
  });
});
