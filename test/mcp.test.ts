import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { allowedTools, parseCapabilities, TOOL_NAMES, type Principal } from "../src/mcp/capability.ts";
import { FileJournal, MemoryJournal, scrub } from "../src/mcp/journal.ts";
import { ResourceLimiter } from "../src/mcp/limits.ts";
import { boundedAdapter, ResearchProvider, TOOL_SCHEMAS } from "../src/mcp/provider.ts";
import { ApprovingProvider } from "./helpers/approval.ts";
import { remoteToolCall, type PrincipalVerifier } from "../src/mcp/remote.ts";
import { BONK, fakeAdapter, market, type Reply } from "./helpers/routingFixtures.ts";

const READ: Principal = { id: "alice", capabilities: ["longtail.read"], transport: "stdio" };
const PROBE: Principal = { id: "alice", capabilities: ["longtail.read", "longtail.routing_probe"], transport: "stdio" };
const BOB: Principal = { id: "bob", capabilities: ["longtail.read", "longtail.routing_probe"], transport: "stdio" };

const cgToken = { token: async () => ({ value: { priceUsd: 0.00002, decimals: 5 }, provenance: [{ fetchedAt: "2026-12-13T00:00:00.000Z" }] }) };

function setup(o: { reply?: (k: string, i: number) => Reply; limits?: ConstructorParameters<typeof ResourceLimiter>[0]; cg?: unknown; slowMs?: number } = {}) {
  let t = Date.parse("2026-12-13T00:00:00Z");
  const now = () => t;
  const adapters: ReturnType<typeof fakeAdapter>[] = [];
  const journal = new MemoryJournal();
  const limiter = new ResourceLimiter(o.limits ?? {}, now);
  const provider = new ApprovingProvider({
    deps: {
      cg: (o.cg ?? cgToken) as never,
      quoteAdapter: () => {
        const a = fakeAdapter(o.reply ?? market({ jupiterz: "990000" }));
        adapters.push(a);
        if (!o.slowMs) return a;
        return { ...a, quote: async (arm, req) => { t += o.slowMs!; return a.quote(arm, req); } };
      },
    },
    journal,
    limiter,
    now,
  });
  return { provider, journal, limiter, adapters, advance: (ms: number) => (t += ms) };
}

const probeArgs = { mint: BONK, sizesUsd: [100], routers: ["jupiterz", "metis"] };

describe("MCP capabilities", () => {
  it("parses fail-closed", () => {
    expect(() => parseCapabilities(undefined)).toThrow(/fail closed/);
    expect(() => parseCapabilities("")).toThrow();
    expect(() => parseCapabilities("longtail.read,longtail.admin")).toThrow(/unknown/);
    expect(() => parseCapabilities("longtail.read,longtail.read")).toThrow(/duplicate/);
    expect(parseCapabilities("longtail.read")).toEqual(["longtail.read"]);
  });

  it("separates read and probe tools; no signing or submission tool exists", () => {
    expect(allowedTools(["longtail.read"])).not.toContain("run_router_loo");
    expect(allowedTools(["longtail.routing_probe"])).toEqual(["run_router_loo", "request_approval", "get_approval_status"]);
    for (const n of TOOL_NAMES) expect(n).not.toMatch(/sign|send|submit|swap|transfer|execute|wallet/i);
    const { provider } = setup();
    // D29: longtail.read also grants the two CORDIS control-plane tools; run_router_loo still needs routing_probe.
    expect(provider.listTools(READ).map((t) => t.name)).toEqual(["discover_tokens", "inspect_route_composition", "get_research_evidence", "resolve_capabilities", "record_execution_trace", "get_research_report"]);
  });

  it("enforces capability on every call, before validation or any request", async () => {
    const { provider, adapters } = setup();
    expect(await provider.call(READ, "run_router_loo", probeArgs)).toMatchObject({ ok: false, code: "capability" });
    expect(await provider.call(PROBE, "sign_transaction", {})).toMatchObject({ ok: false, code: "capability" });
    expect(await provider.call({ ...PROBE, capabilities: [] }, "get_research_evidence", { runId: "run_00000000" })).toMatchObject({ ok: false, code: "capability" });
    expect(adapters).toHaveLength(0);
  });
});

describe("MCP schema validation", () => {
  it("rejects unbounded, unknown and malformed arguments", async () => {
    const { provider, adapters } = setup();
    const bad = [
      { ...probeArgs, mint: "not-a-mint" },
      { ...probeArgs, sizesUsd: [] },
      { ...probeArgs, sizesUsd: [10, 100, 1000, 10000] },
      { ...probeArgs, sizesUsd: [1_000_000] },
      { ...probeArgs, routers: ["notarouter"] },
      { ...probeArgs, routers: ["metis", "metis"] },
      { ...probeArgs, observationsPerSize: 5 },
      { ...probeArgs, url: "https://evil.example" },
      { ...probeArgs, headers: { authorization: "x" } },
    ];
    for (const a of bad) expect(await provider.call(PROBE, "run_router_loo", a)).toMatchObject({ ok: false, code: "invalid_args" });
    expect(await provider.call(READ, "discover_tokens", { limit: 50 })).toMatchObject({ ok: false, code: "invalid_args" });
    expect(await provider.call(READ, "get_research_evidence", { runId: "../../etc/passwd" })).toMatchObject({ ok: false, code: "invalid_args" });
    expect(adapters).toHaveLength(0);
    expect(TOOL_SCHEMAS.run_router_loo.safeParse(probeArgs).success).toBe(true);
  });
});

describe("MCP run_router_loo", () => {
  it("runs the engine, journals config, budget, raw, metrics and provenance", async () => {
    const { provider, journal } = setup();
    const r = await provider.call(PROBE, "run_router_loo", probeArgs);
    expect(r.ok).toBe(true);
    const rec = journal.get("alice", r.ok ? r.runId! : "")!;
    expect(rec).toMatchObject({ status: "completed", tool: "run_router_loo", principalId: "alice", requestBudget: 5, requestsIssued: 5 });
    expect(rec.config).toMatchObject({ routers: ["jupiterz", "metis"], maxDriftBps: 5, maxBracketSpanMs: 20_000 });
    expect(rec.validation.ok).toBe(true);
    const rep = rec.result as { dependency: { router: string; medianLooBps: number | null }[] };
    expect(rep.dependency.find((d) => d.router === "jupiterz")!.medianLooBps).toBeCloseTo(101.0101, 3);
    expect(JSON.stringify(rec.raw)).toMatch(/"provenance":\{"source":"jupiter"/);
  });

  it("router exclusion failures and unstable brackets are recorded, not hidden", async () => {
    const { provider, journal } = setup({ reply: (k) => (k === "metis" ? null : k === "A2" ? { ...market({})(k), outAmountRaw: "1010000" } : market({})(k)) });
    const r = await provider.call(PROBE, "run_router_loo", probeArgs);
    const rec = journal.get("alice", r.ok ? r.runId! : "")!;
    expect(rec.validation.ok).toBe(false);
    expect(rec.validation.issues.join()).toMatch(/drift/);
    expect(rec.unresolved.join()).toMatch(/exclude:metis: failed/);
    expect(rec.outcome).toBe("0/1 stable matched sets");
  });

  it("missing reference data fails the run without sending quotes", async () => {
    const { provider, adapters, journal } = setup({ cg: { token: async () => ({ value: { priceUsd: null, decimals: 5 }, provenance: [] }) } });
    const r = await provider.call(PROBE, "run_router_loo", probeArgs);
    expect(r).toMatchObject({ ok: false, code: "upstream" });
    expect(adapters).toHaveLength(0);
    expect(journal.list("alice", 10)[0]).toMatchObject({ status: "failed" });
  });

  it("dedupes identical completed requests and idempotency keys", async () => {
    const { provider, adapters } = setup();
    const a = await provider.call(PROBE, "run_router_loo", { ...probeArgs, idempotencyKey: "abcdefgh" });
    const b = await provider.call(PROBE, "run_router_loo", { ...probeArgs, idempotencyKey: "abcdefgh" });
    expect(b.ok && a.ok && b.duplicateOf === a.runId).toBe(true);
    expect(adapters).toHaveLength(1);
  });

  it("dedupe semantics match the manifest: 600 s window, key extends reuse only for identical args, traceId excluded", async () => {
    const { provider, adapters, advance } = setup();
    const a = await provider.call(PROBE, "run_router_loo", { ...probeArgs, traceId: "trace_dd000000-0001" });
    const b = await provider.call(PROBE, "run_router_loo", { ...probeArgs, traceId: "trace_dd000000-0002" }); // traceId is not part of the identity
    expect(b.ok && a.ok && b.duplicateOf === a.runId).toBe(true);
    advance(601_000);
    const c = await provider.call(PROBE, "run_router_loo", probeArgs); // window expired, no key: new run
    expect(c.ok && !c.duplicateOf && c.runId !== (a.ok ? a.runId : "")).toBe(true);
    const k1 = await provider.call(PROBE, "run_router_loo", { ...probeArgs, idempotencyKey: "keykeykey1" });
    advance(3_600_000 + 1); // also clears the hourly probe limit
    const k2 = await provider.call(PROBE, "run_router_loo", { ...probeArgs, idempotencyKey: "keykeykey1" }); // matching key + identical args: reused beyond 600 s
    expect(k2.ok && k1.ok && k2.duplicateOf === k1.runId).toBe(true);
    const k3 = await provider.call(PROBE, "run_router_loo", { ...probeArgs, seed: 7, idempotencyKey: "keykeykey1" }); // key alone never dedupes different args
    expect(k3.ok && !k3.duplicateOf && k3.runId !== (k1.ok ? k1.runId : "")).toBe(true);
    expect(adapters).toHaveLength(4); // a, c, k1, k3 executed; b and k2 reused
  });

  it("observationsPerSize=2 is accepted, but a computed budget above 30 is rejected before any upstream request", async () => {
    const cgCalls: string[] = [];
    const { provider, adapters } = setup({ cg: { token: async () => (cgCalls.push("token"), cgToken.token()) } });
    const big = await provider.call(PROBE, "run_router_loo", { mint: BONK, sizesUsd: [100, 200, 300], observationsPerSize: 2, routers: ["jupiterz", "metis", "dflow", "okx"] }); // 3*2*6+1 = 37
    expect(big).toMatchObject({ ok: false, code: "limit", error: expect.stringMatching(/exceeds per-probe maximum 30/) });
    expect(adapters).toHaveLength(0);
    expect(cgCalls).toHaveLength(0);
    const ok = await provider.call(PROBE, "run_router_loo", { ...probeArgs, observationsPerSize: 2 }); // 1*2*4+1 = 9
    expect(ok.ok).toBe(true);
  });

  it("rejects a concurrent identical or second probe for the same principal", async () => {
    // Deterministic ordering: the CoinGecko reference-price call happens only after reserveProbe()
    // succeeded, so once it is entered, probe `a` holds the principal's slot. Only then is `b` sent.
    let entered!: () => void;
    const aHoldsSlot = new Promise<void>((r) => (entered = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slowCg = { token: async () => { entered(); await gate; return cgToken.token(); } };
    const { provider } = setup({ cg: slowCg });
    const pa = provider.call(PROBE, "run_router_loo", probeArgs);
    await aHoldsSlot;
    const b = await provider.call(PROBE, "run_router_loo", { ...probeArgs, seed: 7 });
    release();
    const a = await pa;
    expect(a.ok).toBe(true);
    expect(b).toMatchObject({ ok: false, code: "limit" });
    expect((b as { error: string }).error).toMatch(/already running/);
  });

  it("budget exhaustion: per-probe cap, per-principal window and global cap", async () => {
    const tight = setup({ limits: { maxRequestsPerProbe: 4 } });
    expect(await tight.provider.call(PROBE, "run_router_loo", probeArgs)).toMatchObject({ ok: false, code: "limit" });
    const { provider, adapters, advance } = setup({ limits: { maxProbesPerPrincipal: 2, maxProbeRequestsGlobal: 14 } });
    for (const seed of [1, 2]) expect((await provider.call(PROBE, "run_router_loo", { ...probeArgs, seed })).ok).toBe(true);
    const third = await provider.call(PROBE, "run_router_loo", { ...probeArgs, seed: 3 });
    expect(third).toMatchObject({ ok: false, code: "limit" });
    expect((third as { retryAfterSec: number }).retryAfterSec).toBeGreaterThan(0);
    expect(await provider.call(BOB, "run_router_loo", { ...probeArgs, seed: 4 })).toMatchObject({ ok: false, code: "limit" }); // global: 10 used + 5 > 14
    expect(adapters).toHaveLength(2);
    advance(3_600_001);
    expect((await provider.call(PROBE, "run_router_loo", { ...probeArgs, seed: 5 })).ok).toBe(true);
  });

  it("timeout stops further requests; unsent arms are recorded as failed", async () => {
    const { provider, journal } = setup({ slowMs: 70_000, limits: { probeTimeoutMs: 120_000 } });
    const r = await provider.call(PROBE, "run_router_loo", { ...probeArgs, routers: ["jupiterz", "metis", "okx", "dflow"] });
    const rec = journal.get("alice", r.ok ? r.runId! : "")!;
    expect(rec.unresolved.join()).toMatch(/timeout/);
    expect(rec.requestsIssued).toBeLessThan(rec.requestBudget!);
  });

  it("boundedAdapter never exceeds its request cap", async () => {
    const inner = fakeAdapter(market({}));
    const b = boundedAdapter(inner, Number.MAX_SAFE_INTEGER, 2, () => 0);
    const req = { inputMint: "a", outputMint: "b", amountRaw: "1", excludeRouters: [], slippageBps: 50 };
    for (let i = 0; i < 4; i++) await b.quote({ kind: "baseline", label: "A1" }, req);
    expect(inner.calls).toHaveLength(2);
  });
});

describe("MCP evidence and isolation", () => {
  it("inspect and evidence read the journal only, and are isolated per principal", async () => {
    const { provider, adapters } = setup();
    const r = await provider.call(PROBE, "run_router_loo", probeArgs);
    const runId = r.ok ? r.runId! : "";
    const insp = await provider.call(READ, "inspect_route_composition", { runId });
    expect(insp.ok).toBe(true);
    expect(JSON.stringify(insp)).toMatch(/"routerClass":"rfq"/);
    const ev = await provider.call(READ, "get_research_evidence", { runId });
    expect(ev.ok && (ev.data as { raw: string }).raw).toMatch(/omitted/);
    expect(adapters).toHaveLength(1);
    expect(await provider.call(BOB, "get_research_evidence", { runId })).toMatchObject({ ok: false, code: "not_found" });
    expect(await provider.call(BOB, "inspect_route_composition", { runId })).toMatchObject({ ok: false, code: "not_found" });
  });

  it("journal scrubs credential-named fields and never stores keys", () => {
    const s = scrub({ args: { mint: "x", apiKey: "k1", nested: { Authorization: "Bearer t", "x-cg-pro-api-key": "k2" } }, tokenMint: "keep" });
    expect(JSON.stringify(s)).not.toMatch(/k1|k2|Bearer t/);
    expect(s.tokenMint).toBe("keep");
  });

  it("file journal isolates principals and rejects path-like run ids", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lt-journal-"));
    const j = new FileJournal(dir);
    const rec = { runId: "run_0123abcd", principalId: "alice", tool: "run_router_loo", args: {}, dedupeKey: "d", createdAt: "2026-12-13T00:00:00Z", finishedAt: null, status: "completed", requestBudget: 1, requestsIssued: 1, config: null, raw: null, result: null, validation: { ok: true, issues: [] }, unresolved: [], outcome: "x" } as never;
    j.put(rec);
    expect(j.get("alice", "run_0123abcd")).not.toBeNull();
    expect(j.get("bob", "run_0123abcd")).toBeNull();
    expect(j.get("alice", "../run_0123abcd")).toBeNull();
    const files = readdirSync(dir, { recursive: true }).map(String);
    expect(files.some((f) => f.endsWith("run_0123abcd.json"))).toBe(true);
    expect(readFileSync(join(dir, files.find((f) => f.endsWith(".json"))!), "utf8")).not.toMatch(/authorization/i);
  });
});

describe("remote MCP boundary", () => {
  const verifier = (claims: Record<string, { subject: string; capabilities: string }>): PrincipalVerifier => ({
    verify: async (req) => claims[req.headers.get("authorization") ?? ""] ?? null,
  });
  const post = (auth: string | null, body: unknown, extra: Record<string, string> = {}) =>
    new Request("https://x/mcp", { method: "POST", headers: { ...(auth ? { authorization: auth } : {}), ...extra }, body: JSON.stringify(body) });

  it("auth failure is 401 and never reaches the provider", async () => {
    const { provider, adapters } = setup();
    const v = verifier({});
    expect((await remoteToolCall(post(null, { tool: "run_router_loo", args: probeArgs }), v, provider)).status).toBe(401);
    expect((await remoteToolCall(post("Bearer forged", { tool: "run_router_loo", args: probeArgs }), v, provider)).status).toBe(401);
    expect(adapters).toHaveLength(0);
  });

  it("identity comes from verified claims; client tenant headers and body fields are ignored", async () => {
    const { provider } = setup();
    const v = verifier({ A: { subject: "alice", capabilities: "longtail.read longtail.routing_probe" }, B: { subject: "bob", capabilities: "longtail.read" } });
    const res = await remoteToolCall(post("A", { tool: "run_router_loo", args: probeArgs }), v, provider);
    expect(res.status).toBe(200);
    const { runId } = (await res.json()) as { runId: string };
    const spoof = await remoteToolCall(post("B", { tool: "get_research_evidence", args: { runId }, principal: "remote:alice", tenant: "alice" }, { "x-tenant-id": "alice" }), v, provider);
    expect(spoof.status).toBe(404); // body principal/tenant and x-tenant-id are ignored…
    const asBob = await remoteToolCall(post("B", { tool: "get_research_evidence", args: { runId } }, { "x-tenant-id": "alice" }), v, provider);
    expect(asBob.status).toBe(404); // …and bob cannot see alice's run
    expect((await remoteToolCall(post("B", { tool: "run_router_loo", args: probeArgs }), v, provider)).status).toBe(403);
  });

  it("unknown capability claims fail closed", async () => {
    const { provider } = setup();
    const v = verifier({ A: { subject: "alice", capabilities: "longtail.read admin" } });
    expect((await remoteToolCall(post("A", { tool: "discover_tokens", args: {} }), v, provider)).status).toBe(403);
  });
});

/* ---------------- Owner review corrections (PR #10) ---------------- */
import { CoinGeckoClient } from "../src/sources/coingecko.ts";
import { fx } from "./helpers/fixtures.ts";
import type { Journal, JournalRecord } from "../src/mcp/journal.ts";
import { TOOL_ANNOTATIONS } from "../src/mcp/provider.ts";

function fixtureCg(fail = false) {
  const calls: string[] = [];
  const TR = fx("cg_discover_trending_pools");
  const NEW = fx("cg_discover_new_pools");
  const MULTI = fx("cg_tokens_multi");
  const POOLS = fx("cg_token_pools");
  const fetchImpl = async (raw: string) => {
    const u = new URL(raw);
    calls.push(u.pathname);
    if (fail) return new Response(JSON.stringify({ status: { error_code: 500 } }), { status: 500 });
    const page = Number(u.searchParams.get("page") ?? "1");
    let body: unknown = { data: [] };
    if (u.pathname.endsWith("/trending_pools")) body = page === 1 ? TR : { data: [] };
    else if (u.pathname.endsWith("/new_pools")) body = page === 1 ? NEW : { data: [] };
    else if (u.pathname.includes("/tokens/multi/")) body = MULTI;
    else if (/\/tokens\/[^/]+\/pools$/.test(u.pathname)) body = POOLS;
    else if (/\/tokens\/[^/]+$/.test(u.pathname)) return new Response(JSON.stringify({ status: { error_code: 404 } }), { status: 404 });
    return new Response(JSON.stringify(body), { status: 200 });
  };
  return { cg: new CoinGeckoClient({ apiKey: "test-key-not-real", fetchImpl, sleep: async () => {} }), calls };
}

describe("review: discovery evidence journal", () => {
  it("persists a principal-scoped discovery record retrievable via get_research_evidence", async () => {
    const f = fixtureCg();
    const { provider } = setup({ cg: f.cg });
    const r = await provider.call(READ, "discover_tokens", { limit: 3 });
    expect(r.ok).toBe(true);
    const runId = r.ok ? r.runId : null;
    expect(runId).toMatch(/^run_/);
    const ev = await provider.call(READ, "get_research_evidence", { runId, includeRaw: true });
    expect(ev.ok).toBe(true);
    const rec = (ev as { data: JournalRecord }).data;
    expect(rec).toMatchObject({ tool: "discover_tokens", principalId: "alice", status: "completed", args: { limit: 3, order: "desc" } });
    expect(rec.requestsIssued).toBe(f.calls.length);
    expect(rec.requestBudget).toBeGreaterThanOrEqual(rec.requestsIssued);
    const raw = rec.raw as { generatedAt: string; selectedMints: string[]; discoverySources: { provenance: { source: string }[] }[]; candidates: { provenance: unknown[] }[] };
    expect(raw.generatedAt).toMatch(/^\d{4}-/);
    expect(raw.selectedMints).toEqual(((rec.result as { candidates: { mint: string }[] }).candidates).map((c) => c.mint));
    expect(raw.discoverySources[0]!.provenance[0]!.source).toBe("coingecko");
    expect(raw.candidates.every((c) => c.provenance.length > 0)).toBe(true);
    expect(Array.isArray(rec.unresolved)).toBe(true);
    expect((rec.result as { caveats: string[] }).caveats.length).toBeGreaterThan(0);
    expect(JSON.stringify(rec)).not.toContain("test-key-not-real");
    expect(await provider.call({ ...READ, id: "bob" }, "get_research_evidence", { runId })).toMatchObject({ ok: false, code: "not_found" });
  });

  it("inspect_route_composition refuses a discovery record", async () => {
    const { provider } = setup({ cg: fixtureCg().cg });
    const r = await provider.call(READ, "discover_tokens", { limit: 1 });
    expect(await provider.call(READ, "inspect_route_composition", { runId: r.ok ? r.runId : "" })).toMatchObject({ ok: false, code: "not_found" });
  });
});

describe("review: request accounting and cleanup", () => {
  it("a failed CoinGecko reference request is counted, journaled as failed, and sends no quote", async () => {
    const f = fixtureCg();
    const { provider, adapters, journal } = setup({ cg: f.cg });
    const r = await provider.call(PROBE, "run_router_loo", probeArgs);
    expect(r).toMatchObject({ ok: false, code: "upstream", error: "CoinGecko HTTP 404" });
    const rec = journal.list("alice", 1)[0]!;
    expect(rec).toMatchObject({ status: "failed", requestsIssued: 1, requestBudget: 5 });
    expect(f.calls).toHaveLength(1);
    expect(adapters).toHaveLength(0);
  });

  it("a thrown CoinGecko call is counted too", async () => {
    const { provider, journal } = setup({ cg: { token: async () => { throw new Error("network down"); } } });
    expect((await provider.call(PROBE, "run_router_loo", probeArgs)).ok).toBe(false);
    expect(journal.list("alice", 1)[0]).toMatchObject({ status: "failed", requestsIssued: 1 });
  });

  it("requestsIssued counts every sent quote including failures, never above budget", async () => {
    const { provider, journal } = setup({ reply: (k) => (k === "metis" ? null : market({})(k)) });
    const r = await provider.call(PROBE, "run_router_loo", probeArgs);
    const rec = journal.get("alice", r.ok ? r.runId! : "")!;
    expect(rec.requestsIssued).toBe(5);
    expect(rec.requestsIssued).toBeLessThanOrEqual(rec.requestBudget!);
  });

  it("journal initialization failure still releases the concurrency slot", async () => {
    const mem = new MemoryJournal();
    let failNext = true;
    const flaky: Journal = {
      get: (p, id) => mem.get(p, id),
      findByDedupe: (p, k) => mem.findByDedupe(p, k),
      list: (p, n) => mem.list(p, n),
      put: (rec) => {
        if (failNext) {
          failNext = false;
          throw new Error("disk full");
        }
        mem.put(rec);
      },
    };
    const limiter = new ResourceLimiter({});
    const provider = new ResearchProvider({ deps: { cg: cgToken as never, quoteAdapter: () => fakeAdapter(market({})) }, journal: flaky, limiter });
    expect(await provider.call(PROBE, "run_router_loo", probeArgs)).toMatchObject({ ok: false, code: "internal" });
    expect((await provider.call(PROBE, "run_router_loo", { ...probeArgs, seed: 9 })).ok).toBe(true); // slot was released
  });
});

describe("review: deadline aborts in-flight requests", () => {
  it("propagates an abort signal; the hung arm is failed and later arms are not sent", async () => {
    const sent: string[] = [];
    const hanging = {
      name: "hang",
      supportsRouterExclusion: true,
      async quote(arm: never, req: never, signal?: AbortSignal) {
        const a = fakeAdapter(market({}));
        const key = (arm as { kind: string; label?: string; router?: string }).label ?? (arm as { router: string }).router;
        sent.push(key);
        if (key !== "A1") {
          await new Promise<void>((res) => signal!.addEventListener("abort", () => res(), { once: true }));
          return { ...(await a.quote(arm, req)), ok: false, outAmountRaw: null, failureReason: "timeout: in-flight request aborted at probe deadline" };
        }
        return a.quote(arm, req);
      },
    };
    const limiter = new ResourceLimiter({ probeTimeoutMs: 30 });
    const journal = new MemoryJournal();
    const provider = new ResearchProvider({ deps: { cg: cgToken as never, quoteAdapter: () => hanging as never }, journal, limiter });
    const r = await provider.call(PROBE, "run_router_loo", probeArgs);
    const rec = journal.get("alice", r.ok ? r.runId! : "")!;
    expect(sent).toHaveLength(2); // A1 + the hung arm; nothing after the deadline
    expect(rec.requestsIssued).toBe(3); // 1 CoinGecko + 2 quotes (the aborted one was sent)
    expect(rec.validation.issues.join()).toMatch(/deadline reached/);
    expect(rec.unresolved.join()).toMatch(/aborted in flight|not sent/);
  });

  it("transport combines the caller signal with its own timeout", async () => {
    const { transportRequest } = await import("../src/sources/transport.ts");
    const ac = new AbortController();
    let seen: AbortSignal | undefined;
    const p = transportRequest({ method: "GET", url: "https://api.jup.ag/swap/v2/order" }, { source: "jupiter", signal: ac.signal, fetchImpl: (_u, init) => { seen = init.signal ?? undefined; return new Promise((_, rej) => init.signal!.addEventListener("abort", () => rej(new Error("aborted")))); } });
    ac.abort();
    await expect(p).rejects.toThrow(/aborted/);
    expect(seen?.aborted).toBe(true);
  });
});

describe("review: MCP annotations", () => {
  it("quota-consuming, journal-writing tools are not annotated read-only; none is destructive", () => {
    expect(TOOL_ANNOTATIONS.run_router_loo).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: true, idempotentHint: false });
    expect(TOOL_ANNOTATIONS.discover_tokens.readOnlyHint).toBe(false);
    expect(TOOL_ANNOTATIONS.get_research_evidence).toMatchObject({ readOnlyHint: true, openWorldHint: false });
    const { provider } = setup();
    const loo = provider.listTools(PROBE).find((t) => t.name === "run_router_loo")!;
    expect(loo.description).toMatch(/consumes Jupiter and CoinGecko API quota/);
    expect(loo.description).toMatch(/writes an evidence record/);
    expect(loo.annotations.readOnlyHint).toBe(false);
  });
});
