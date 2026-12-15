/**
 * CORDIS Stage 0 (manifest + registry) and Stage 1 (resolver + execution traces), D29.
 * No live requests: CoinGecko and Jupiter are fakes; fetch is spied to prove the resolver and
 * the trace tool make no network calls.
 */
import { ApprovingProvider } from "./helpers/approval.ts";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TOOL_OUTPUT_SCHEMAS, toolContracts } from "../src/cordis/contracts.ts";
import { ManifestSchema, validateRegistry } from "../src/cordis/manifest.ts";
import { Registry, REGISTRY_INDEX, type RegistryIndex } from "../src/cordis/registry.ts";
import { resolve, type Plan, type Resolution } from "../src/cordis/resolver.ts";
import { allowedTools, CAPABILITIES, requiredCapability, TOOL_NAMES, type Capability, type Principal } from "../src/mcp/capability.ts";
import { FileJournal, MemoryJournal, type Journal } from "../src/mcp/journal.ts";
import { KvJournal, KvLimitStore, type SyncKv } from "../src/mcp/kvStore.ts";
import { ResourceLimiter } from "../src/mcp/limits.ts";
import { ResearchProvider, TOOL_ANNOTATIONS } from "../src/mcp/provider.ts";
import { McpResearchState } from "../src/mcp/state.ts";
import { writeFileAtomic, type AtomicFileIO, type CallReceiptStore } from "../src/mcp/traces.ts";
import { FileReceiptStore, FileTraceStore, KvReceiptStore, KvTraceStore, MemoryReceiptStore, MemoryTraceStore, type ExecutionTrace, type ExecutionTraceStore } from "../src/mcp/traces.ts";
import { compile, loadSources } from "../scripts/registry.ts";
import { DEFAULT_RADAR_LIMITS, maxUpstreamRequests } from "../src/radar/scan.ts";
import { BONK, fakeAdapter, market } from "./helpers/routingFixtures.ts";

const READ: readonly Capability[] = ["longtail.read"];
const BOTH: readonly Capability[] = ["longtail.read", "longtail.routing_probe"];
const ALICE: Principal = { id: "remote:auth0|alice", capabilities: BOTH, transport: "http" };
const BOB: Principal = { id: "remote:auth0|bob", capabilities: BOTH, transport: "http" };
const ALICE_READ: Principal = { ...ALICE, capabilities: READ };

class MemKv implements SyncKv {
  m = new Map<string, unknown>();
  get(k: string) { return structuredClone(this.m.get(k)); }
  put(k: string, v: unknown) { this.m.set(k, structuredClone(v)); }
  delete(k: string) { return this.m.delete(k); }
  *list(o: { prefix?: string } = {}) { for (const [k, v] of [...this.m].sort()) if (!o.prefix || k.startsWith(o.prefix)) yield [k, structuredClone(v)] as [string, unknown]; }
}

const cgToken = { token: async () => ({ value: { priceUsd: 0.00002, decimals: 5 }, provenance: [{ source: "coingecko", fetchedAt: "2026-12-13T00:00:00.000Z" }] }) };
function provider(o: { journal?: Journal; traces?: ExecutionTraceStore; now?: () => number } = {}) {
  let t = Date.parse("2026-12-13T00:00:00Z");
  const quotes: string[] = [];
  const p = new ApprovingProvider({
    deps: { cg: cgToken as never, quoteAdapter: () => { const a = fakeAdapter(market({ jupiterz: "990000" })); return { ...a, quote: async (arm, req) => (quotes.push(arm.kind), a.quote(arm, req)) }; } },
    journal: o.journal ?? new MemoryJournal(),
    limiter: new ResourceLimiter({}, () => t),
    traces: o.traces ?? new MemoryTraceStore(),
    now: o.now ?? (() => (t += 1000)),
  });
  return { p, quotes };
}
const planOf = (r: { ok: boolean; data?: unknown }) => (r as { data: Resolution }).data;
const B_INPUT = { intentType: "B" as const, mint: BONK, sizesUsd: [100] };

afterEach(() => vi.restoreAllMocks());

/* ---------------- Stage 0 ---------------- */

describe("Stage 0: manifests and registry", () => {
  it("exactly nine manifests (six reviewed + two D32 harness + one proposed MCP Apps report), one per exposed tool, unique ids, correct scope mapping", () => {
    const ms = Object.values(REGISTRY_INDEX.capabilities).map((e) => e.manifest);
    expect(ms).toHaveLength(9);
    expect(new Set(ms.map((m) => m.id)).size).toBe(9);
    expect(ms.map((m) => m.interface.tool).sort()).toEqual([...TOOL_NAMES].sort());
    for (const m of ms) {
      expect(m.permissions.scopes).toEqual([requiredCapability(m.interface.tool as never)]);
      expect(m.permissions.onChain).toBe("none");
      expect(CAPABILITIES as readonly string[]).not.toContain(m.id); // manifest ids are not OAuth scopes
    }
    expect(REGISTRY_INDEX.capabilities["longtail.run_router_loo"]!.manifest.permissions.scopes).toEqual(["longtail.routing_probe"]);
    expect(REGISTRY_INDEX.capabilities["cordis.record_execution_trace"]!.manifest.permissions.sideEffects).toContain("trace_write");
    expect(REGISTRY_INDEX.capabilities["cordis.resolve_capabilities"]!.manifest.permissions.sideEffects).not.toContain("trace_write");
    for (const m of ms) expect(m.runtime.mcpProtocol).toEqual([...SUPPORTED_PROTOCOL_VERSIONS]);
  });

  it("manifest Owner review corrections (PR #15): receipts, budgets, dedupe, approval, accounting, provenance", () => {
    const m = (id: string) => REGISTRY_INDEX.capabilities[id]!.manifest;
    const all = (x: ReturnType<typeof m>) => [x.description, x.resources.requestBudget, x.cache.notes, ...x.interface.notes].join("\n");
    // 1. receipt_write is a valid side effect and declared exactly where receipts are persisted
    for (const id of ["longtail.discover_tokens", "longtail.run_router_loo", "cordis.record_execution_trace"]) expect(m(id).permissions.sideEffects).toContain("receipt_write");
    for (const id of ["longtail.get_research_evidence", "longtail.inspect_route_composition", "cordis.resolve_capabilities"]) expect(m(id).permissions.sideEffects).not.toContain("receipt_write");
    expect(m("longtail.discover_tokens").permissions.sideEffects).toEqual(expect.arrayContaining(["upstream_requests", "journal_write", "limiter_event"]));
    expect(m("longtail.run_router_loo").permissions.sideEffects).toEqual(expect.arrayContaining(["upstream_requests", "journal_write", "limiter_event"]));
    expect(m("cordis.record_execution_trace").permissions.sideEffects).toEqual(expect.arrayContaining(["trace_write", "limiter_event"]));
    expect(ManifestSchema.safeParse(m("longtail.discover_tokens")).success).toBe(true);
    const bad = structuredClone(m("longtail.discover_tokens")) as { permissions: { sideEffects: string[] } };
    bad.permissions.sideEffects = ["receipt_writes"];
    expect(ManifestSchema.safeParse(bad).success).toBe(false); // the enum stays closed
    // 2. discovery bound: 2 feeds + ceil(10/30) + 10 = 13, equal to the runtime bound
    expect(m("longtail.discover_tokens").resources.maxRequestsPerCall).toBe(13);
    expect(maxUpstreamRequests({ ...DEFAULT_RADAR_LIMITS, maxCandidates: 10 })).toBe(13);
    expect(all(m("longtail.discover_tokens"))).toMatch(/caching can reduce actual outbound HTTP traffic/);
    // 3. router budget examples are qualified
    const loo = m("longtail.run_router_loo");
    expect(loo.resources.requestBudget).toMatch(/7\/13\/19 for 1\/2\/3 sizes with observationsPerSize=1 and 4 routers/);
    expect(loo.resources.maxRequestsPerCall).toBe(30);
    expect(all(loo)).toMatch(/observationsPerSize=2 is allowed.*above 30.*rejected before any upstream request/);
    // 4. dedupe semantics
    expect(loo.cache.notes).toMatch(/within 600 s/);
    expect(loo.cache.notes).toMatch(/matching idempotencyKey and otherwise identical args, reuse extends beyond 600 s/);
    expect(loo.cache.notes).toMatch(/key alone never dedupes different args/);
    expect(loo.cache.notes).toMatch(/traceId is excluded/);
    expect(loo.cache.notes).not.toMatch(/or the same idempotencyKey/);
    // 5. approval and accounting
    expect(loo.resources.approval).toBe("per_call");
    expect(all(loo)).toMatch(/approval: per_call is server-enforced for remote \(http\) callers \(D32\).*single-use approval token.*Local stdio is not gated/);
    for (const id of ["longtail.discover_tokens", "longtail.run_router_loo", "cordis.record_execution_trace"]) expect(all(m(id))).toMatch(/cache hits.*not (guaranteed )?exact wire-level HTTP request/);
    // 6. provenance: final Owner acceptance recorded after the PR #15 follow-up review
    for (const x of Object.values(REGISTRY_INDEX.capabilities)) {
      // D32 harness manifests are new in this PR and must not claim an Owner review they have not had.
      // The MCP Apps report manifest is proposed in this PR: pending review, not active, not used by the resolver.
      if (x.manifest.id === "longtail.get_research_report") expect(x.manifest).toMatchObject({ status: "proposed", provenance: { reviewedBy: "pending Owner review (proposed in the MCP Apps Phase 1 PR)" } });
      else if (x.manifest.id.startsWith("harness.")) expect(x.manifest.provenance).toMatchObject({ reviewedBy: "pending Owner review (D32, Shared Agent Harness V1)" });
      else expect(x.manifest.provenance).toMatchObject({ reviewedBy: "Wen-Ting Wang (Owner; ChatGPT-assisted review)", reviewedAt: "2026-12-14" });
    }
  });

  it("committed index and manifest JSON Schema are up to date (registry:check) and compilation is deterministic", async () => {
    const src = loadSources();
    const a = await compile(src.manifests, src.intents);
    const b = await compile(src.manifests, src.intents);
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(a.text).toBe(b.text);
    expect(readFileSync(new URL("../src/cordis/registry.generated.ts", import.meta.url), "utf8")).toBe(a.text);
    expect(readFileSync(new URL("../capabilities/manifest.schema.json", import.meta.url), "utf8")).toBe(a.schemaText);
    expect(a.indexHash).toBe(REGISTRY_INDEX.indexHash);
  });

  it("schema hashes match the runtime zod schemas; drift fails", async () => {
    const contracts = await toolContracts();
    for (const c of contracts) expect(Object.values(REGISTRY_INDEX.capabilities).find((e) => e.manifest.interface.tool === c.tool)!.manifest.interface.schemaHash).toBe(c.schemaHash);
    const src = loadSources();
    const drift = structuredClone(src.manifests) as { interface: { tool: string; inputSchema: { properties: Record<string, unknown> } } }[];
    const loo = drift.find((m) => m.interface.tool === "run_router_loo")!;
    loo.interface.inputSchema.properties.sizesUsd = { type: "array", maxItems: 30 };
    const r = validateRegistry(drift, src.intents, contracts);
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toMatch(/inputSchema differs from the runtime zod schema/);
  });

  it("rejects unknown tools, duplicate ids, invalid versions, invalid scopes, missing manifests and bad intents", async () => {
    const contracts = await toolContracts();
    const src = loadSources();
    const base = () => structuredClone(src.manifests) as Record<string, any>[];
    const cases: [string, (ms: Record<string, any>[], it: any) => void, RegExp][] = [
      ["unknown tool", (ms) => (ms[0]!.interface.tool = "sign_transaction"), /unknown tool/],
      ["duplicate id", (ms) => (ms[1]!.id = ms[0]!.id), /duplicate id/],
      ["invalid version", (ms) => (ms[0]!.version = "1.0"), /version/],
      ["unknown scope", (ms) => (ms[0]!.permissions.scopes = ["longtail.admin"]), /unknown scope/],
      ["wrong scope", (ms) => (ms.find((m) => m.interface.tool === "run_router_loo")!.permissions.scopes = ["longtail.read"]), /scopes must be exactly \["longtail.routing_probe"\]/],
      ["on-chain", (ms) => (ms[0]!.permissions.onChain = "sign"), /onChain/],
      ["missing manifest", (ms) => ms.pop(), /expected exactly 1 manifest, found 0/],
      ["unknown dependency", (ms) => (ms[0]!.dependencies = [{ capability: "x.unknown_dep", version: "^1" }]), /dependency x.unknown_dep/],
      ["intent maps unknown capability", (_ms, it) => (it.intents.B.facts.router_dependency = "x.nope"), /unknown capability x.nope/],
    ];
    for (const [name, mut, re] of cases) {
      const ms = base();
      const it = structuredClone(src.intents);
      mut(ms, it);
      const r = validateRegistry(ms, it, contracts);
      expect(r.ok, name).toBe(false);
      expect(r.errors.join(" | "), name).toMatch(re);
    }
  });

  it("index lookups by id, intent, fact and status", () => {
    const reg = new Registry();
    expect(reg.get("longtail.run_router_loo")?.manifest.interface.tool).toBe("run_router_loo");
    expect(reg.get("constructor")).toBeNull();
    expect(reg.byIntent("C").map((e) => e.manifest.id)).toContain("longtail.get_research_evidence");
    expect(reg.byFact("route_composition").map((e) => e.manifest.id).sort()).toEqual(["longtail.inspect_route_composition", "longtail.run_router_loo"]);
    expect(reg.byStatus(["revoked"])).toEqual([]);
    expect(reg.byStatus(["active"])).toHaveLength(8);
  });

  it("annotations: resolve read-only idempotent; record writes but is idempotent; neither is open-world", () => {
    expect(TOOL_ANNOTATIONS.resolve_capabilities).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(TOOL_ANNOTATIONS.record_execution_trace).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(allowedTools(["longtail.read"])).toEqual(["discover_tokens", "inspect_route_composition", "get_research_evidence", "resolve_capabilities", "record_execution_trace", "get_research_report"]);
    expect(allowedTools(["longtail.routing_probe"])).toEqual(["run_router_loo", "request_approval", "get_approval_status"]);
  });
});

/* ---------------- Stage 1: resolver ---------------- */

describe("Stage 1: resolve_capabilities", () => {
  it("is deterministic: same input and scopes give the same plan and planId", async () => {
    const a = await resolve({ ...B_INPUT, requestedFacts: [] }, BOTH);
    const b = await resolve({ ...B_INPUT, requestedFacts: [] }, BOTH);
    expect(a).toEqual(b);
    expect(a.kind).toBe("plan");
    expect((a as Plan).planId).toMatch(/^plan_[0-9a-f]{32}$/);
    expect(JSON.stringify(a)).not.toMatch(/20\d\d-\d\d-\d\dT/); // no timestamps
    const c = await resolve({ ...B_INPUT, requestedFacts: [], sizesUsd: [100, 1000] }, BOTH);
    expect(c.resolutionId).not.toBe(a.resolutionId);
  });

  it("exitability plan preserves PR #12 order, conditional fallback, approvals and budgets 7/13/19", async () => {
    for (const [sizes, total] of [[[100], 7], [[100, 1000], 13], [[100, 1000, 10000], 19]] as const) {
      const r = (await resolve({ intentType: "B", requestedFacts: [], mint: BONK, sizesUsd: [...sizes] }, BOTH)) as Plan;
      expect(r.kind).toBe("plan");
      expect(r.budget).toMatchObject({ totalRequests: total, quoteExperimentRequests: total - 1, referencePriceRequests: 1 });
      expect(r.steps.map((s) => s.tool)).toEqual(["run_router_loo", "inspect_route_composition", "get_research_evidence"]);
      expect(r.steps[0]!.approval?.kind).toBe("user_confirmation");
      expect(r.steps[0]!.args).toMatchObject({ mint: BONK, observationsPerSize: 1 });
      expect(r.steps[1]!.condition).toMatch(/missing or malformed \(not an array\)/);
      expect(r.steps[1]!.onError).toBe("stop");
      expect(r.steps[2]).toMatchObject({ dependsOn: ["s1"], afterIfExecuted: ["s2"], onError: "partial_report" });
      expect(r.steps[1]).toMatchObject({ dependsOn: ["s1"], afterIfExecuted: [] });
      expect(r.steps[2]!.condition).toMatch(/always after a successful s1/);
      expect(r.skipped).toContainEqual({ capabilityId: "longtail.discover_tokens", reason: "valid mint supplied" });
      expect(r.budget.accountingSource).toMatch(/never report.evidence counts/);
      expect(r.requiredScopes).toEqual(["longtail.read", "longtail.routing_probe"]);
    }
  });

  it("discovery stops for user selection and never selects a token or probes", async () => {
    const r = (await resolve({ intentType: "A", requestedFacts: [] }, BOTH)) as Plan;
    expect(r.steps.map((s) => s.tool)).toEqual(["discover_tokens"]);
    expect(r.stopAfter).toBe("user_selection");
    expect(r.budget.totalRequests).toBeNull(); // not invented
    expect(JSON.stringify(r.steps)).not.toContain("run_router_loo");
  });

  it("evidence and composition lookups never start a probe", async () => {
    const c = (await resolve({ intentType: "C", requestedFacts: [], runId: "run_0123abcd" }, BOTH)) as Plan;
    expect(c.steps.map((s) => s.tool)).toEqual(["get_research_evidence"]);
    expect(c.budget.totalRequests).toBe(0);
    const d = (await resolve({ intentType: "D", requestedFacts: [], runId: "run_0123abcd" }, BOTH)) as Plan;
    expect(d.steps.map((s) => s.tool)).toEqual(["inspect_route_composition", "get_research_evidence"]);
    for (const p of [c, d]) expect(p.skipped).toContainEqual({ capabilityId: "longtail.run_router_loo", reason: "existing runId: no new probe" });
  });

  it("missing routing permission returns a gap, never a plan or a workaround", async () => {
    const r = await resolve({ ...B_INPUT, requestedFacts: [] }, READ);
    expect(r.kind).toBe("capability_gap");
    if (r.kind !== "capability_gap") return;
    expect(r.gaps[0]!.candidates_rejected[0]).toMatchObject({ capabilityId: "longtail.run_router_loo" });
    expect(r.gaps[0]!.why_unmet).toMatch(/scope longtail.routing_probe not held/);
    expect(r.gaps[0]!.component_that_would_change).toMatch(/Auth0 role grant of longtail.routing_probe/);
    expect(r.decisions.find((d) => d.capabilityId === "longtail.run_router_loo")!.accepted).toBe(false);
  });

  it("unknown facts are a CapabilityGap with the fields the design requires", async () => {
    const r = await resolve({ ...B_INPUT, requestedFacts: ["holder_concentration"] }, BOTH);
    expect(r.kind).toBe("capability_gap");
    if (r.kind !== "capability_gap") return;
    expect(Object.keys(r.gaps[0]!).sort()).toEqual(["candidates_rejected", "component_that_would_change", "fact", "nearest_existing", "why_unmet"]);
    expect(r.gaps[0]!.nearest_existing).toContain("longtail.run_router_loo");
    expect(r.gaps[0]!.nearest_existing.some((x) => x.startsWith("cordis."))).toBe(false);
  });

  it("clarifications: missing/invalid mint, symbol only, sizes, run id, ambiguous intent", async () => {
    const code = async (i: Record<string, unknown>) => {
      const r = await resolve({ requestedFacts: [], ...i } as never, BOTH);
      return r.kind === "clarification" ? r.code : r.kind;
    };
    expect(await code({ intentType: "B", sizesUsd: [100] })).toBe("missing_mint");
    expect(await code({ intentType: "B", symbol: "BONK", sizesUsd: [100] })).toBe("symbol_without_mint");
    expect(await code({ intentType: "B", mint: "0OIl-not-a-mint", sizesUsd: [100] })).toBe("invalid_mint");
    expect(await code({ intentType: "B", mint: BONK })).toBe("missing_sizes");
    expect(await code({ intentType: "B", mint: BONK, sizesUsd: [100, 100] })).toBe("invalid_sizes");
    expect(await code({ intentType: "B", mint: BONK, sizesUsd: [5] })).toBe("invalid_sizes");
    expect(await code({ intentType: "B", mint: BONK, sizesUsd: [10, 20, 30, 40] })).toBe("invalid_sizes");
    expect(await code({ intentType: "C" })).toBe("missing_run_id");
    expect(await code({ intentType: "C", runId: "abc" })).toBe("invalid_run_id");
    expect(await code({ intentType: "D", mint: BONK })).toBe("ambiguous_intent");
  });

  it("revoked or deprecated capabilities are not selectable", async () => {
    const idx = structuredClone(REGISTRY_INDEX) as RegistryIndex;
    idx.capabilities["longtail.run_router_loo"]!.manifest.status = "revoked";
    const r = await resolve({ ...B_INPUT, requestedFacts: [] }, BOTH, new Registry(idx));
    expect(r.kind).toBe("capability_gap");
    expect(JSON.stringify(r)).toMatch(/status revoked \(only active capabilities are selectable\)/);
  });

  it("through the provider: no upstream request, no journal write, no LLM, no escalation; schema is strict", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const journal = new MemoryJournal();
    const { p, quotes } = provider({ journal });
    const r = await p.call(ALICE_READ, "resolve_capabilities", { ...B_INPUT });
    expect(r.ok).toBe(true);
    expect(planOf(r).kind).toBe("capability_gap");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(quotes).toHaveLength(0);
    expect(journal.list(ALICE.id, 10)).toHaveLength(0);
    expect(await p.call(ALICE_READ, "run_router_loo", { mint: BONK, sizesUsd: [100] })).toMatchObject({ ok: false, code: "capability" });
    for (const bad of [{ intentType: "B", url: "https://x" }, { intentType: "B", headers: { a: 1 } }, { intentType: "E" }, { intentType: "B", requestedFacts: ["Bad Fact"] }])
      expect(await p.call(ALICE, "resolve_capabilities", bad)).toMatchObject({ ok: false, code: "invalid_args" });
    expect(await p.call({ ...ALICE, capabilities: [] }, "resolve_capabilities", B_INPUT)).toMatchObject({ ok: false, code: "capability" });
  });
});

/* ---------------- Stage 1: execution traces ---------------- */

/** runId -> callId of the run_router_loo call that returned it (server-issued receipt), for traceInput. */
const CALL = new Map<string, string>();
async function probeAndPlan(p: ResearchProvider, who: Principal = ALICE, traceId = "trace_0000aaaa-1111") {
  const res = planOf(await p.call(who, "resolve_capabilities", B_INPUT)) as Plan;
  const loo = await p.call(who, "run_router_loo", { ...res.steps[0]!.args, traceId }); // binds the receipt to the workflow
  const runId = loo.ok ? loo.runId! : "";
  const callId = loo.ok ? loo.callId! : "";
  CALL.set(runId, callId);
  await p.call(who, "get_research_evidence", { runId });
  return { res, runId, callId };
}
const B_REST_NOT_REACHED = [{ stepId: "s2", tool: "inspect_route_composition", status: "not_reached" }, { stepId: "s3", tool: "get_research_evidence", status: "not_reached" }];
const B_ALL_NOT_REACHED = [{ stepId: "s1", tool: "run_router_loo", status: "not_reached" }, ...B_REST_NOT_REACHED];
/** The complete intent-B step list for a successful probe whose report carries composition (s2 skipped). */
const bSteps = (runId: string, callId?: string) => [{ stepId: "s1", tool: "run_router_loo", status: "ok", runId, ...(callId ? { callId } : {}) }, { stepId: "s2", tool: "inspect_route_composition", status: "skipped" }, { stepId: "s3", tool: "get_research_evidence", status: "ok", runId }];
const cStep = (runId: string) => [{ stepId: "s1", tool: "get_research_evidence", status: "ok", runId }];
const dSteps = (runId: string) => [{ stepId: "s1", tool: "inspect_route_composition", status: "ok", runId }, { stepId: "s2", tool: "get_research_evidence", status: "ok", runId }];
const traceInput = (res: Resolution, runId: string, o: Record<string, unknown> = {}) => ({
  traceId: "trace_0000aaaa-1111",
  resolverInput: B_INPUT,
  resolutionId: res.resolutionId,
  runIds: [runId],
  steps: [{ stepId: "s1", tool: "run_router_loo", status: "ok", runId, ...(CALL.get(runId) ? { callId: CALL.get(runId) } : {}) }, { stepId: "s2", tool: "inspect_route_composition", status: "skipped", note: "composition present in run_router_loo report" }, { stepId: "s3", tool: "get_research_evidence", status: "ok", runId }],
  status: "completed",
  ...o,
});

describe("Stage 1: record_execution_trace", () => {
  it("1–2. creates a journal-verified trace; an identical retry returns the stored trace", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const traces = new MemoryTraceStore();
    const { p } = provider({ traces });
    const { res, runId } = await probeAndPlan(p);
    const r = await p.call(ALICE, "record_execution_trace", traceInput(res, runId));
    expect(r.ok).toBe(true);
    const t = (r as { data: ExecutionTrace }).data;
    expect(t).toMatchObject({ traceId: "trace_0000aaaa-1111", principalId: ALICE.id, resolution: { kind: "plan", resolutionId: res.resolutionId } });
    expect(t.verified.runs).toEqual([expect.objectContaining({ runId, tool: "run_router_loo", status: "completed", requestBudget: 7, requestsIssued: 7 })]);
    expect(t.verified.totals).toEqual({ requestsIssued: 7, requestBudget: 7 });
    expect(t.reported.label).toBe("agent-reported; not verified by the server");
    const again = await p.call(ALICE, "record_execution_trace", traceInput(res, runId));
    expect(again).toMatchObject({ ok: true, duplicateOf: "trace_0000aaaa-1111", data: { createdAt: t.createdAt } });
    expect(traces.list(ALICE.id)).toHaveLength(1);
    expect(fetchSpy).not.toHaveBeenCalled(); // tracing makes no request
  });

  it("3. same traceId with different content is a conflict", async () => {
    const { p } = provider();
    const { res, runId } = await probeAndPlan(p);
    await p.call(ALICE, "record_execution_trace", traceInput(res, runId));
    expect(await p.call(ALICE, "record_execution_trace", traceInput(res, runId, { status: "partial" }))).toMatchObject({ ok: false, code: "conflict" });
  });

  it("4–6. cross-principal runs and traces are not visible; unknown or invalid runIds are rejected", async () => {
    const traces = new MemoryTraceStore();
    const { p } = provider({ traces });
    const { res, runId } = await probeAndPlan(p, ALICE);
    expect(await p.call(BOB, "record_execution_trace", traceInput(res, runId))).toMatchObject({ ok: false, code: "not_found" });
    expect(await p.call(ALICE, "record_execution_trace", traceInput(res, "run_99999999"))).toMatchObject({ ok: false, code: "not_found" });
    expect(await p.call(ALICE, "record_execution_trace", traceInput(res, "not-a-run"))).toMatchObject({ ok: false, code: "invalid_args" });
    await p.call(ALICE, "record_execution_trace", traceInput(res, runId));
    expect(traces.get(BOB.id, "trace_0000aaaa-1111")).toBeNull();
    // Bob may use the same traceId for his own, completely separate record.
    const bobRun = await probeAndPlan(p, BOB);
    expect((await p.call(BOB, "record_execution_trace", traceInput(bobRun.res, bobRun.runId))).ok).toBe(true);
    expect(traces.get(BOB.id, "trace_0000aaaa-1111")!.verified.runs[0]!.runId).toBe(bobRun.runId);
    expect(traces.get(ALICE.id, "trace_0000aaaa-1111")!.verified.runs[0]!.runId).toBe(runId);
  });

  it("7–8. client principal and request accounting are rejected; totals come from the journal only", async () => {
    const { p } = provider();
    const { res, runId } = await probeAndPlan(p);
    for (const extra of [{ principalId: BOB.id }, { requestsIssued: 1 }, { requestBudget: 1 }, { totals: { requestsIssued: 1 } }])
      expect(await p.call(ALICE, "record_execution_trace", { ...traceInput(res, runId), ...extra })).toMatchObject({ ok: false, code: "invalid_args" });
    const withNote = traceInput(res, runId, { unresolved: ["agent says requestsIssued: 1"] });
    const t = (await p.call(ALICE, "record_execution_trace", withNote)) as { data: ExecutionTrace };
    expect(t.data.verified.totals.requestsIssued).toBe(7);
  });

  it("plan integrity: a resolutionId that the server does not reproduce is rejected; steps must match the plan", async () => {
    const { p } = provider();
    const { res, runId } = await probeAndPlan(p);
    expect(await p.call(ALICE, "record_execution_trace", traceInput(res, runId, { resolutionId: `res_${"0".repeat(32)}` }))).toMatchObject({ ok: false, code: "invalid_args" });
    expect(await p.call(ALICE, "record_execution_trace", traceInput(res, runId, { resolverInput: { ...B_INPUT, sizesUsd: [200] } }))).toMatchObject({ ok: false, code: "invalid_args" });
    expect(await p.call(ALICE, "record_execution_trace", traceInput(res, runId, { steps: [{ stepId: "s1", tool: "discover_tokens", status: "ok" }] }))).toMatchObject({ ok: false, code: "invalid_args" });
  });

  it("terminal clarification/gap traces need no runIds and may not carry any", async () => {
    const { p } = provider();
    const input = { intentType: "B" as const, symbol: "BONK", sizesUsd: [100] };
    const res = planOf(await p.call(ALICE, "resolve_capabilities", input));
    expect(res.kind).toBe("clarification");
    const ok = await p.call(ALICE, "record_execution_trace", { traceId: "trace_c1a2f1ca-0001", resolverInput: input, resolutionId: res.resolutionId, status: "clarification" });
    expect(ok.ok).toBe(true);
    const { runId } = await probeAndPlan(p);
    expect(await p.call(ALICE, "record_execution_trace", { traceId: "trace_c1a2f1ca-0002", resolverInput: input, resolutionId: res.resolutionId, runIds: [runId], status: "clarification" })).toMatchObject({ ok: false, code: "invalid_args" });
  });

  it("failed step without a run is kept as a bounded, labelled reported failure; never a fabricated verified record", async () => {
    const { p } = provider();
    const res = planOf(await p.call(ALICE, "resolve_capabilities", B_INPUT));
    const r = await p.call(ALICE, "record_execution_trace", { traceId: "trace_fa11ed00-0001", resolverInput: B_INPUT, resolutionId: res.resolutionId, steps: [{ stepId: "s1", tool: "run_router_loo", status: "error", errorCode: "upstream" }, ...B_REST_NOT_REACHED], status: "failed" });
    const t = (r as { data: ExecutionTrace }).data;
    expect(t.verified.runs).toEqual([]);
    expect(t.reported.steps[0]).toEqual({ stepId: "s1", tool: "run_router_loo", status: "error", errorCode: "upstream" });
    expect(await p.call(ALICE, "record_execution_trace", { traceId: "trace_fa11ed00-0002", resolverInput: B_INPUT, resolutionId: res.resolutionId, steps: [{ stepId: "s1", tool: "run_router_loo", status: "error", note: "x".repeat(201) }], status: "failed" })).toMatchObject({ ok: false, code: "invalid_args" });
  });

  it("9. secret-shaped text is redacted before storage", async () => {
    const traces = new MemoryTraceStore();
    const { p } = provider({ traces });
    const res = planOf(await p.call(ALICE, "resolve_capabilities", B_INPUT));
    await p.call(ALICE, "record_execution_trace", { traceId: "trace_5ec2e700-0001", resolverInput: B_INPUT, resolutionId: res.resolutionId, status: "stopped", steps: B_ALL_NOT_REACHED, unresolved: ["header was Bearer abc.def.ghi", "token eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln leaked", "key sk_live_ABCDEFGHIJKLMNOPQRST"] });
    const s = JSON.stringify(traces.get(ALICE.id, "trace_5ec2e700-0001"));
    expect(s).not.toMatch(/abc\.def\.ghi|eyJhbGci|sk_live_ABCDEFGHIJKLMNOPQRST/);
    expect(s).toContain("[redacted");
  });

  it("10. payload over 32 KB is rejected; arrays are bounded", async () => {
    const { p } = provider();
    const res = planOf(await p.call(ALICE, "resolve_capabilities", B_INPUT));
    const base = { traceId: "trace_b16b16b1-0001", resolverInput: B_INPUT, resolutionId: res.resolutionId, status: "stopped" };
    expect(await p.call(ALICE, "record_execution_trace", { ...base, unresolved: Array(33).fill("x") })).toMatchObject({ ok: false, code: "invalid_args" });
    expect(await p.call(ALICE, "record_execution_trace", { ...base, runIds: Array(17).fill("run_00000001") })).toMatchObject({ ok: false, code: "invalid_args" });
    // Within array bounds but over the byte cap: 32 × 200-char notes plus the plan snapshot.
    const big = await p.call(ALICE, "record_execution_trace", { ...base, unresolved: Array(32).fill("y".repeat(200)), steps: Array(3).fill(0).map((_, i) => ({ stepId: `s${i + 1}`, tool: ["run_router_loo", "inspect_route_composition", "get_research_evidence"][i], status: "not_reached", note: "z".repeat(200) })) });
    const size = big.ok ? JSON.stringify(big.data).length : 0;
    if (big.ok) expect(size).toBeLessThanOrEqual(32 * 1024);
    else expect(big).toMatchObject({ code: "invalid_args", error: expect.stringMatching(/exceeds 32768 bytes/) });
  });

  it("11. per-principal retention keeps the newest 200 traces", () => {
    for (const store of [new MemoryTraceStore(3), new KvTraceStore(new MemKv(), 3), new FileTraceStore(mkdtempSync(join(tmpdir(), "lt-tr-")), 3)]) {
      const mk = (i: number, who: string) => ({ traceId: `trace_0000000${i}`, principalId: who, createdAt: `2026-12-13T00:00:0${i}.000Z` }) as ExecutionTrace;
      for (let i = 1; i <= 5; i++) store.put(mk(i, "a"));
      store.put(mk(1, "b"));
      expect(store.list("a").map((t) => t.traceId)).toEqual(["trace_00000005", "trace_00000004", "trace_00000003"]);
      expect(store.get("a", "trace_00000001")).toBeNull();
      expect(store.get("b", "trace_00000001")).not.toBeNull();
      expect(store.get("b", "trace_00000005")).toBeNull();
    }
  });

  it("12. traces persist across Durable Object instances (restart) in the t: namespace, separate from the journal", async () => {
    const kv = new MemKv();
    const s1 = new McpResearchState({ storage: { kv } }, { COINGECKO_API_KEY: "test-key-not-real" });
    const call = (s: McpResearchState, tool: string, args: unknown) => s.fetch(new Request("https://mcp-state.internal/call", { method: "POST", body: JSON.stringify({ principal: { id: ALICE.id, capabilities: ["longtail.read"] }, tool, args }) })).then((r) => r.json() as Promise<any>);
    const input = { intentType: "C" as const, runId: "abc" };
    const res = await call(s1, "resolve_capabilities", input);
    expect(res.data.kind).toBe("clarification");
    const rec = { traceId: "trace_d0d0d0d0-0001", resolverInput: input, resolutionId: res.data.resolutionId, status: "clarification" };
    const first = await call(s1, "record_execution_trace", rec);
    expect(first.ok).toBe(true);
    expect([...kv.m.keys()].filter((k) => k.startsWith("t:"))).toHaveLength(1);
    expect([...kv.m.keys()].some((k) => k.startsWith("j:"))).toBe(false);
    const s2 = new McpResearchState({ storage: { kv } }, { COINGECKO_API_KEY: "test-key-not-real" });
    const again = await call(s2, "record_execution_trace", rec);
    expect(again).toMatchObject({ ok: true, duplicateOf: "trace_d0d0d0d0-0001", data: { createdAt: first.data.createdAt } });
  });

  it("13. local (file) and remote (DO KV) storage give the same trace", async () => {
    // runIds are random UUIDs, so the content hash (over input containing them) differs; everything else must match.
    const norm = (t: ExecutionTrace) => ({ ...JSON.parse(JSON.stringify(t).replaceAll(/run_[0-9a-f-]{36}/g, "run_X").replaceAll(/call_[0-9a-f-]{36}/g, "call_X")), contentHash: "X" });
    const out: unknown[] = [];
    for (const kind of ["file", "kv"] as const) {
      const kv = new MemKv();
      const dir = mkdtempSync(join(tmpdir(), "lt-par-"));
      const journal = kind === "kv" ? new KvJournal(kv) : new FileJournal(join(dir, "journal"));
      const traces = kind === "kv" ? new KvTraceStore(kv) : new FileTraceStore(join(dir, "traces"));
      const { p } = provider({ journal, traces });
      const { res, runId } = await probeAndPlan(p);
      const r = await p.call(ALICE, "record_execution_trace", traceInput(res, runId));
      expect(r.ok).toBe(true);
      out.push(norm(traces.get(ALICE.id, "trace_0000aaaa-1111")!));
      void KvLimitStore;
    }
    expect(out[0]).toEqual(out[1]);
  });
});

/* ---------------- PR #14 integrity corrections ---------------- */

const discoverCg = () => {
  return {
    discoverPools: async () => ({ value: { pools: [], pagesFetched: 1, truncated: false }, provenance: [] }),
    tokensMulti: async () => ({ value: [], provenance: [] }),
    tokenPools: async () => ({ value: { pools: [], pagesFetched: 1, truncated: false }, provenance: [] }),
    token: cgToken.token,
    };
};

function provider2(o: { traces?: ExecutionTraceStore; receipts?: CallReceiptStore; cg?: unknown } = {}) {
  let t = Date.parse("2026-12-13T00:00:00Z");
  return new ApprovingProvider({
    deps: { cg: (o.cg ?? cgToken) as never, quoteAdapter: () => fakeAdapter(market({ jupiterz: "990000" })) },
    journal: new MemoryJournal(),
    limiter: new ResourceLimiter({}, () => t),
    traces: o.traces ?? new MemoryTraceStore(),
    ...(o.receipts ? { receipts: o.receipts } : {}),
    now: () => (t += 1000),
  });
}
const resolveVia = async (p: ResearchProvider, who: Principal, input: Record<string, unknown>) => planOf(await p.call(who, "resolve_capabilities", input));
const rec = (p: ResearchProvider, who: Principal, args: Record<string, unknown>) => p.call(who, "record_execution_trace", args);

describe("integrity: intent-aware source runs", () => {
  it("A: persists with its discovery run; a probe run is rejected", async () => {
    const p = provider2({ cg: discoverCg() });
    const input = { intentType: "A" };
    const res = await resolveVia(p, ALICE, input);
    const d = await p.call(ALICE, "discover_tokens", { traceId: "trace_a0000000-0001" });
    expect(d.ok).toBe(true);
    const runId = d.ok ? d.runId! : "";
    const ok = await rec(p, ALICE, { traceId: "trace_a0000000-0001", resolverInput: input, resolutionId: res.resolutionId, runIds: [runId], steps: [{ stepId: "s1", tool: "discover_tokens", status: "ok", runId, callId: (d as { callId: string }).callId }], status: "awaiting_user" });
    expect(ok.ok).toBe(true);
    expect((ok as { data: ExecutionTrace }).data.verified.runs[0]).toMatchObject({ runId, role: "executed", tool: "discover_tokens" });
    const loo = await p.call(ALICE, "run_router_loo", { mint: BONK, sizesUsd: [100] });
    expect(await rec(p, ALICE, { traceId: "trace_a0000000-0002", resolverInput: input, resolutionId: res.resolutionId, runIds: [loo.ok ? loo.runId! : ""], steps: [{ stepId: "s1", tool: "discover_tokens", status: "ok", runId: loo.ok ? loo.runId! : "" }], status: "awaiting_user" })).toMatchObject({ ok: false, code: "invalid_args" });
  });

  it("B: only a run_router_loo record with the plan's effective parameters is accepted", async () => {
    const p = provider2();
    const res = await resolveVia(p, ALICE, B_INPUT);
    const good = await p.call(ALICE, "run_router_loo", { ...(res as Plan).steps[0]!.args, traceId: "trace_b0000000-0001" });
    const other = await p.call(ALICE, "run_router_loo", { mint: BONK, sizesUsd: [200] }); // same principal, same tool, different sizes
    const seed = await p.call(ALICE, "run_router_loo", { mint: BONK, sizesUsd: [100], seed: 7 }); // different execution parameter
    const keyed = await p.call(ALICE, "run_router_loo", { mint: BONK, sizesUsd: [100], idempotencyKey: "abcdefgh", traceId: "trace_b0000000-0020" }); // dedupe: same effective params
    const base = { resolverInput: B_INPUT, resolutionId: res.resolutionId, status: "completed" };
    const id = (r: { ok: boolean; runId?: string | null }) => (r as { runId: string }).runId;
    const cid = (r: unknown) => (r as { callId: string }).callId;
    expect((await rec(p, ALICE, { ...base, traceId: "trace_b0000000-0001", runIds: [id(good)], steps: bSteps(id(good), cid(good)) })).ok).toBe(true);
    for (const [i, bad] of [other, seed].entries()) expect(await rec(p, ALICE, { ...base, traceId: `trace_b0000000-001${i}`, runIds: [id(bad)], steps: bSteps(id(bad), cid(bad)) })).toMatchObject({ ok: false, code: "invalid_args", error: expect.stringMatching(/plan's parameters/) });
    expect((await rec(p, ALICE, { ...base, traceId: "trace_b0000000-0020", runIds: [id(keyed)], steps: bSteps(id(keyed), cid(keyed)) })).ok).toBe(true); // idempotencyKey is not an execution parameter
    expect(await rec(p, ALICE, { ...base, traceId: "trace_b0000000-0021", runIds: [id(good), id(keyed)], steps: bSteps(id(good), cid(good)) })).toMatchObject({ ok: false, code: "invalid_args" }); // additional run
    expect(await rec(p, ALICE, { ...base, traceId: "trace_b0000000-0022", runIds: [id(good), id(good)], steps: bSteps(id(good), cid(good)) })).toMatchObject({ ok: false, error: "duplicate runIds" });
    expect(await rec(p, BOB, { ...base, traceId: "trace_b0000000-0023", runIds: [id(good)], steps: bSteps(id(good), cid(good)) })).toMatchObject({ ok: false, code: "not_found" });
  });

  it("C: a historical lookup of a probe or a discovery record persists; a different source runId cannot be substituted", async () => {
    const p = provider2({ cg: discoverCg() });
    const loo = await p.call(ALICE, "run_router_loo", { mint: BONK, sizesUsd: [100] });
    const disc = await p.call(ALICE, "discover_tokens", {});
    for (const [n, src] of [loo, disc].entries()) {
      const runId = (src as { runId: string }).runId;
      const input = { intentType: "C", runId };
      const res = await resolveVia(p, ALICE, input);
      await p.call(ALICE, "get_research_evidence", { runId });
      const ok = await rec(p, ALICE, { traceId: `trace_c0000000-000${n}`, resolverInput: input, resolutionId: res.resolutionId, runIds: [runId], steps: [{ stepId: "s1", tool: "get_research_evidence", status: "ok", runId }], status: "completed" });
      expect(ok.ok).toBe(true);
      const t = (ok as { data: ExecutionTrace }).data;
      expect(t.verified.runs[0]).toMatchObject({ runId, role: "source" });
      expect(t.verified.totals.requestsIssued).toBe(0); // existing evidence is not this workflow's requests
    }
    const a = (loo as { runId: string }).runId;
    const b = (disc as { runId: string }).runId;
    const input = { intentType: "C", runId: a };
    const res = await resolveVia(p, ALICE, input);
    expect(await rec(p, ALICE, { traceId: "trace_c0000000-0010", resolverInput: input, resolutionId: res.resolutionId, runIds: [b], steps: cStep(b), status: "completed" })).toMatchObject({ ok: false, error: expect.stringMatching(/only admissible runId is the source run/) });
    expect(await rec(p, ALICE, { traceId: "trace_c0000000-0011", resolverInput: input, resolutionId: res.resolutionId, runIds: [a, b], steps: cStep(a), status: "completed" })).toMatchObject({ ok: false, code: "invalid_args" });
    expect(await rec(p, ALICE, { traceId: "trace_c0000000-0012", resolverInput: input, resolutionId: res.resolutionId, runIds: [], steps: [{ stepId: "s1", tool: "get_research_evidence", status: "ok" }], status: "completed" })).toMatchObject({ ok: false, error: expect.stringMatching(/references no verified runId/) });
    // A failed lookup is a trace without runs and without a claim of success.
    const failed = await rec(p, ALICE, { traceId: "trace_c0000000-0013", resolverInput: input, resolutionId: res.resolutionId, runIds: [], steps: [{ stepId: "s1", tool: "get_research_evidence", status: "error", errorCode: "not_found" }], status: "failed" });
    expect(failed.ok).toBe(true);
    expect((failed as { data: ExecutionTrace }).data.verified.runs).toEqual([]);
    // Bob cannot reference Alice's source run.
    const bobRes = await resolveVia(p, BOB, input);
    expect(await rec(p, BOB, { traceId: "trace_c0000000-0014", resolverInput: input, resolutionId: bobRes.resolutionId, runIds: [a], steps: cStep(a), status: "completed" })).toMatchObject({ ok: false, code: "not_found" });
  });

  it("D: requires the routing source run; a discovery record or another run is rejected", async () => {
    const p = provider2({ cg: discoverCg() });
    const loo = (await p.call(ALICE, "run_router_loo", { mint: BONK, sizesUsd: [100] })) as { runId: string };
    const loo2 = (await p.call(ALICE, "run_router_loo", { mint: BONK, sizesUsd: [300] })) as { runId: string };
    const disc = (await p.call(ALICE, "discover_tokens", {})) as { runId: string };
    const input = { intentType: "D", runId: loo.runId };
    const res = await resolveVia(p, ALICE, input);
    const steps = [{ stepId: "s1", tool: "inspect_route_composition", status: "ok", runId: loo.runId }, { stepId: "s2", tool: "get_research_evidence", status: "ok", runId: loo.runId }];
    const ok = await rec(p, ALICE, { traceId: "trace_d0000000-0001", resolverInput: input, resolutionId: res.resolutionId, runIds: [loo.runId], steps, status: "completed" });
    expect(ok.ok).toBe(true);
    expect((ok as { data: ExecutionTrace }).data.verified.runs[0]).toMatchObject({ role: "source", tool: "run_router_loo" });
    expect(await rec(p, ALICE, { traceId: "trace_d0000000-0002", resolverInput: input, resolutionId: res.resolutionId, runIds: [loo2.runId], steps: dSteps(loo2.runId), status: "completed" })).toMatchObject({ ok: false, code: "invalid_args" });
    const dInput = { intentType: "D", runId: disc.runId };
    const dRes = await resolveVia(p, ALICE, dInput);
    expect(await rec(p, ALICE, { traceId: "trace_d0000000-0003", resolverInput: dInput, resolutionId: dRes.resolutionId, runIds: [disc.runId], steps: dSteps(disc.runId), status: "completed" })).toMatchObject({ ok: false, error: expect.stringMatching(/requires a run_router_loo record/) });
    expect(await rec(p, BOB, { traceId: "trace_d0000000-0004", resolverInput: input, resolutionId: (await resolveVia(p, BOB, input)).resolutionId, runIds: [loo.runId], steps: dSteps(loo.runId), status: "completed" })).toMatchObject({ ok: false, code: "not_found" });
  });

  it("B: conditional composition skip followed by evidence retrieval is a valid completed trace", async () => {
    const p = provider2();
    const res = (await resolveVia(p, ALICE, B_INPUT)) as Plan;
    const loo = (await p.call(ALICE, "run_router_loo", { ...res.steps[0]!.args, traceId: "trace_b5000000-0001" })) as { runId: string; callId: string; data: { report: { composition: unknown[] } } };
    expect(Array.isArray(loo.data.report.composition)).toBe(true); // s2 condition false → skipped
    expect(res.steps[2]!.afterIfExecuted).toEqual(["s2"]);
    expect((await p.call(ALICE, "get_research_evidence", { runId: loo.runId })).ok).toBe(true);
    const r = await rec(p, ALICE, { traceId: "trace_b5000000-0001", resolverInput: B_INPUT, resolutionId: res.resolutionId, runIds: [loo.runId], steps: [{ stepId: "s1", tool: "run_router_loo", status: "ok", runId: loo.runId, callId: loo.callId }, { stepId: "s2", tool: "inspect_route_composition", status: "skipped", note: "composition present in run_router_loo report" }, { stepId: "s3", tool: "get_research_evidence", status: "ok", runId: loo.runId }], status: "completed" });
    expect(r.ok).toBe(true);
    expect((r as { data: ExecutionTrace }).data.verified.totals).toEqual({ requestsIssued: 7, requestBudget: 7 });
  });
});

describe("integrity: concurrent idempotency", () => {
  it("identical concurrent requests: one creation, one duplicate; different payloads: one creation, one conflict", async () => {
    for (const variant of ["same", "different"] as const) {
      const traces = new MemoryTraceStore();
      const p = provider2({ traces });
      const input = { intentType: "C", runId: "abc" };
      const res = await resolveVia(p, ALICE, input);
      const a = { traceId: "trace_cc000000-0001", resolverInput: input, resolutionId: res.resolutionId, status: "clarification" };
      const b = variant === "same" ? a : { ...a, unresolved: ["different"] };
      const [x, y] = await Promise.all([rec(p, ALICE, a), rec(p, ALICE, b)]);
      const created = [x, y].filter((r) => r.ok && !(r as { duplicateOf?: string }).duplicateOf);
      expect(created).toHaveLength(1);
      if (variant === "same") expect([x, y].filter((r) => (r as { duplicateOf?: string }).duplicateOf === "trace_cc000000-0001")).toHaveLength(1);
      else expect([x, y].filter((r) => !r.ok && (r as { code: string }).code === "conflict")).toHaveLength(1);
      expect(traces.list(ALICE.id)).toHaveLength(1);
      expect(traces.get(ALICE.id, "trace_cc000000-0001")).toEqual((created[0] as { data: ExecutionTrace }).data);
    }
  });
});

describe("integrity: resolver router validation", () => {
  it("unique routers give a plan the tool accepts; duplicates are rejected before any plan", async () => {
    const p = provider2();
    const r = await p.call(ALICE, "resolve_capabilities", { ...B_INPUT, routers: ["metis", "okx"] });
    const plan = planOf(r) as Plan;
    expect(plan.kind).toBe("plan");
    expect(plan.budget.totalRequests).toBe(1 * 1 * (2 + 2) + 1);
    expect(TOOL_SCHEMAS_CHECK(plan.steps[0]!.args)).toBe(true);
    expect(await p.call(ALICE, "resolve_capabilities", { ...B_INPUT, routers: ["metis", "metis"] })).toMatchObject({ ok: false, code: "invalid_args", error: expect.stringMatching(/duplicate router/) });
  });
});

describe("integrity: redaction of credential formats", () => {
  it("removes assignment-style and token-style secrets from stored traces; hash is over sanitized input", async () => {
    const traces = new MemoryTraceStore();
    const p = provider2({ traces });
    const input = { intentType: "C", runId: "abc" };
    const res = await resolveVia(p, ALICE, input);
    const secrets = ["password=hunter2pass", "secret=s3cr3tvalue", "client_secret=cs_ABCDEF123", "api_key=AK_9988776655", "x-api-key: XK-1234567890", "access_token=at.abcdef.123", "refresh_token=rt_ABCDEF999", "authorization: Bearer zzz.yyy.xxx", "Authorization: Basic dXNlcjpwYXNz", "Bearer qqq.www.eee", "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0", "sk_live_ABCDEFGHIJKLMNOPQRST", '{"apiKey": "JSONKEYVALUE123"}'];
    const values = ["hunter2pass", "s3cr3tvalue", "cs_ABCDEF123", "AK_9988776655", "XK-1234567890", "at.abcdef.123", "rt_ABCDEF999", "zzz.yyy.xxx", "dXNlcjpwYXNz", "qqq.www.eee", "eyJhbGciOiJSUzI1NiJ9", "sk_live_ABCDEFGHIJKLMNOPQRST", "JSONKEYVALUE123"];
    const args = { traceId: "trace_5ec00000-0001", resolverInput: input, resolutionId: res.resolutionId, status: "clarification" };
    const r1 = await rec(p, ALICE, { ...args, unresolved: secrets.slice(0, 12).concat(secrets[12]!) });
    expect(r1.ok).toBe(true);
    const stored = JSON.stringify(traces.get(ALICE.id, "trace_5ec00000-0001"));
    for (const v of values) expect(stored, v).not.toContain(v);
    // Deterministic idempotency after sanitization: the same request is a duplicate, not a conflict.
    const r2 = await rec(p, ALICE, { ...args, unresolved: secrets.slice(0, 12).concat(secrets[12]!) });
    expect(r2).toMatchObject({ ok: true, duplicateOf: "trace_5ec00000-0001" });
    const t = traces.get(ALICE.id, "trace_5ec00000-0001")!;
    const parsed = RecordTraceInputSchema.parse({ ...args, unresolved: secrets.slice(0, 12).concat(secrets[12]!) });
    expect(t.contentHash).toBe(`sha256:${await sha256Hex(canonical(sanitizeTraceInput(parsed)))}`);
    expect(t.contentHash).not.toBe(`sha256:${await sha256Hex(canonical(parsed))}`);
  });
});

import { TOOL_SCHEMAS } from "../src/mcp/provider.ts";
import { RecordTraceInputSchema, sanitizeTraceInput } from "../src/mcp/traces.ts";
import { canonical, sha256Hex } from "../src/mcp/journal.ts";
const TOOL_SCHEMAS_CHECK = (args: unknown) => TOOL_SCHEMAS.run_router_loo.safeParse(args).success;


describe("integrity: skill text matches the plan semantics", () => {
  const SKILL = readFileSync(new URL("../plugins/longtail-research/skills/longtail-exit-research/SKILL.md", import.meta.url), "utf8");
  it("documents conditional dependencies and source-run rules", () => {
    expect(SKILL).toMatch(/`afterIfExecuted` step must have succeeded if it ran/);
    expect(SKILL).toMatch(/If it failed, the workflow has already stopped/);
    expect(SKILL).toMatch(/existing source runId you looked up \(intents C and D\)/);
    expect(SKILL).toMatch(/A lookup that failed is recorded with no runId/);
  });
});

/* ---------------- PR #14 final trace integrity audit ---------------- */

describe("audit 1: intent A requires discovery evidence", () => {
  const A = { intentType: "A" };
  it("completed A, or awaiting_user A without a run, is rejected; a verified discovery is accepted; a failed discovery needs no run", async () => {
    const p = provider2({ cg: discoverCg() });
    const res = await resolveVia(p, ALICE, A);
    expect((res as Plan).stopAfter).toBe("user_selection");
    const base = { resolverInput: A, resolutionId: res.resolutionId };
    const d = (await p.call(ALICE, "discover_tokens", { traceId: "trace_a1000000-0005" })) as { runId: string; callId: string };
    const ok1 = [{ stepId: "s1", tool: "discover_tokens", status: "ok", runId: d.runId, callId: d.callId }];
    // completed without a run
    expect(await rec(p, ALICE, { ...base, traceId: "trace_a1000000-0001", steps: [{ stepId: "s1", tool: "discover_tokens", status: "ok" }], status: "completed" })).toMatchObject({ ok: false, code: "invalid_args" });
    // completed even with a verified run: A stops after user selection
    expect(await rec(p, ALICE, { ...base, traceId: "trace_a1000000-0005", runIds: [d.runId], steps: ok1, status: "completed" })).toMatchObject({ ok: false, error: expect.stringMatching(/imply awaiting_user/) });
    // awaiting_user without a run
    expect(await rec(p, ALICE, { ...base, traceId: "trace_a1000000-0003", steps: [{ stepId: "s1", tool: "discover_tokens", status: "ok" }], status: "awaiting_user" })).toMatchObject({ ok: false, error: expect.stringMatching(/no verified runId/) });
    expect(await rec(p, ALICE, { ...base, traceId: "trace_a1000000-0004", status: "awaiting_user" })).toMatchObject({ ok: false, error: expect.stringMatching(/exactly once/) });
    // successful A with its discovery run
    const ok = await rec(p, ALICE, { ...base, traceId: "trace_a1000000-0005", runIds: [d.runId], steps: ok1, status: "awaiting_user" });
    expect(ok.ok).toBe(true);
    expect((ok as { data: ExecutionTrace }).data.verified.runs).toHaveLength(1);
    // A second workflow cannot reuse the same discovery receipt or run.
    expect(await rec(p, ALICE, { ...base, traceId: "trace_a1000000-0008", runIds: [d.runId], steps: ok1, status: "awaiting_user" })).toMatchObject({ ok: false, code: "conflict", error: expect.stringMatching(/not bound to this workflow/) });
    expect(await rec(p, ALICE, { ...base, traceId: "trace_a1000000-0009", runIds: [d.runId], steps: [{ stepId: "s1", tool: "discover_tokens", status: "ok", runId: d.runId }], status: "awaiting_user" })).toMatchObject({ ok: false, error: expect.stringMatching(/must carry the callId/) });
    // A discovery call made without a workflow binding cannot back a trace.
    const unbound = (await p.call(ALICE, "discover_tokens", {})) as { runId: string; callId: string };
    expect(await rec(p, ALICE, { ...base, traceId: "trace_a1000000-0010", runIds: [unbound.runId], steps: [{ stepId: "s1", tool: "discover_tokens", status: "ok", runId: unbound.runId, callId: unbound.callId }], status: "awaiting_user" })).toMatchObject({ ok: false, code: "conflict" });
    // failed discovery: no run, s1 error, status failed (not awaiting_user)
    const failed = await rec(p, ALICE, { ...base, traceId: "trace_a1000000-0006", steps: [{ stepId: "s1", tool: "discover_tokens", status: "error", errorCode: "upstream" }], status: "failed" });
    expect(failed.ok).toBe(true);
    expect((failed as { data: ExecutionTrace }).data.verified.runs).toEqual([]);
    expect(await rec(p, ALICE, { ...base, traceId: "trace_a1000000-0007", steps: [{ stepId: "s1", tool: "discover_tokens", status: "error" }], status: "awaiting_user" })).toMatchObject({ ok: false, error: expect.stringMatching(/imply failed/) });
  });
});

describe("audit 2: complete, unique, ordered plan steps", () => {
  it("B: duplicate, missing, out of order and contradictory steps are rejected; valid sequences are accepted", async () => {
    const p = provider2();
    const res = (await resolveVia(p, ALICE, B_INPUT)) as Plan;
    const loo = (await p.call(ALICE, "run_router_loo", { ...res.steps[0]!.args, traceId: "trace_b2000000-0001" })) as { runId: string; callId: string };
    const [s1, s2, s3] = bSteps(loo.runId, loo.callId) as unknown as [Record<string, unknown>, Record<string, unknown>, Record<string, unknown>];
    // One workflow (one traceId); every rejected attempt stores nothing, the last valid one is stored.
    const t = (steps: unknown[], status: string, runIds = [loo.runId]) => rec(p, ALICE, { traceId: "trace_b2000000-0001", resolverInput: B_INPUT, resolutionId: res.resolutionId, runIds, steps, status });
    const order = /exactly once, in plan order/;
    expect(await t([s1, s1, s2, s3], "completed")).toMatchObject({ ok: false, error: expect.stringMatching(order) }); // duplicate s1
    expect(await t([s1], "completed")).toMatchObject({ ok: false, error: expect.stringMatching(order) }); // missing s2, s3
    expect(await t([s1, s3, s2], "completed")).toMatchObject({ ok: false, error: expect.stringMatching(order) }); // wrong order
    expect(await t([s1, s2, { ...s3, tool: "inspect_route_composition" }], "completed")).toMatchObject({ ok: false, error: expect.stringMatching(order) }); // wrong tool
    // contradictory: s3 ran after an s2 failure (onError stop); s2 skipped although its condition held; status disagreeing with steps
    expect(await t([s1, { ...s2, status: "error" }, { ...s3, status: "not_reached" }], "failed")).toMatchObject({ ok: false, error: expect.stringMatching(/must be skipped/) });
    expect(await t([s1, { ...s2, status: "ok", runId: loo.runId }, s3], "completed")).toMatchObject({ ok: false, error: expect.stringMatching(/must be skipped/) });
    expect(await t([{ stepId: "s1", tool: "run_router_loo", status: "skipped" }, ...B_REST_NOT_REACHED], "stopped", [])).toMatchObject({ ok: false, error: expect.stringMatching(/unconditional/) });
    expect(await t([s1, s2, { ...s3, status: "not_reached" }, ], "completed")).toMatchObject({ ok: false, error: expect.stringMatching(/not_reached although nothing stopped/) });
    expect(await t([s1, s2, s3], "partial")).toMatchObject({ ok: false, error: expect.stringMatching(/imply completed/) });
    // valid: s2 skipped, s3 ok
    expect((await t([s1, s2, s3], "completed")).ok).toBe(true);
  });

  it("B: s2 error stops the workflow and s3 is not_reached; s1 error leaves s2/s3 not_reached", async () => {
    // A report without composition makes s2 eligible.
    const p = provider2();
    const res = (await resolveVia(p, ALICE, B_INPUT)) as Plan;
    const loo = (await p.call(ALICE, "run_router_loo", { ...res.steps[0]!.args, traceId: "trace_b3000000-0002" })) as { runId: string; callId: string };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const j = (p as any).journal;
    const r = j.get(ALICE.id, loo.runId);
    j.put({ ...r, result: { ...r.result, composition: undefined } });
    const s1 = { stepId: "s1", tool: "run_router_loo", status: "ok", runId: loo.runId, callId: loo.callId };
    const base = { resolverInput: B_INPUT, resolutionId: res.resolutionId, runIds: [loo.runId] };
    expect(await rec(p, ALICE, { ...base, traceId: "trace_b3000000-0002", steps: [s1, { stepId: "s2", tool: "inspect_route_composition", status: "skipped" }, { stepId: "s3", tool: "get_research_evidence", status: "ok", runId: loo.runId }], status: "completed" })).toMatchObject({ ok: false, error: expect.stringMatching(/cannot be skipped/) });
    expect(await rec(p, ALICE, { ...base, traceId: "trace_b3000000-0002", steps: [s1, { stepId: "s2", tool: "inspect_route_composition", status: "error" }, { stepId: "s3", tool: "get_research_evidence", status: "ok", runId: loo.runId }], status: "failed" })).toMatchObject({ ok: false, error: expect.stringMatching(/must be not_reached/) });
    const ok = await rec(p, ALICE, { ...base, traceId: "trace_b3000000-0002", steps: [s1, { stepId: "s2", tool: "inspect_route_composition", status: "error", errorCode: "not_found" }, { stepId: "s3", tool: "get_research_evidence", status: "not_reached" }], status: "failed" });
    expect(ok.ok).toBe(true);
    const failed = await rec(p, ALICE, { resolverInput: B_INPUT, resolutionId: res.resolutionId, traceId: "trace_b3000000-0003", steps: [{ stepId: "s1", tool: "run_router_loo", status: "error", errorCode: "limit" }, ...B_REST_NOT_REACHED], status: "failed" });
    expect(failed.ok).toBe(true);
  });

  it("C and D: valid sequences; D evidence error is a partial report; clarification and gaps carry no steps", async () => {
    const p = provider2();
    const loo = (await p.call(ALICE, "run_router_loo", { mint: BONK, sizesUsd: [100] })) as { runId: string };
    const C = { intentType: "C", runId: loo.runId };
    const D = { intentType: "D", runId: loo.runId };
    const cRes = await resolveVia(p, ALICE, C);
    const dRes = await resolveVia(p, ALICE, D);
    expect((await rec(p, ALICE, { traceId: "trace_cd000000-0001", resolverInput: C, resolutionId: cRes.resolutionId, runIds: [loo.runId], steps: cStep(loo.runId), status: "completed" })).ok).toBe(true);
    expect((await rec(p, ALICE, { traceId: "trace_cd000000-0002", resolverInput: D, resolutionId: dRes.resolutionId, runIds: [loo.runId], steps: dSteps(loo.runId), status: "completed" })).ok).toBe(true);
    const partial = [{ stepId: "s1", tool: "inspect_route_composition", status: "ok", runId: loo.runId }, { stepId: "s2", tool: "get_research_evidence", status: "error", errorCode: "internal" }];
    expect((await rec(p, ALICE, { traceId: "trace_cd000000-0003", resolverInput: D, resolutionId: dRes.resolutionId, runIds: [loo.runId], steps: partial, status: "partial" })).ok).toBe(true);
    expect(await rec(p, ALICE, { traceId: "trace_cd000000-0004", resolverInput: D, resolutionId: dRes.resolutionId, runIds: [loo.runId], steps: partial, status: "completed" })).toMatchObject({ ok: false, error: expect.stringMatching(/imply partial/) });
    expect(await rec(p, ALICE, { traceId: "trace_cd000000-0005", resolverInput: D, resolutionId: dRes.resolutionId, runIds: [loo.runId], steps: [...dSteps(loo.runId), ...dSteps(loo.runId)], status: "completed" })).toMatchObject({ ok: false, error: expect.stringMatching(/exactly once/) });
    const clar = { intentType: "B", mint: BONK };
    const clarRes = await resolveVia(p, ALICE, clar);
    expect(clarRes.kind).toBe("clarification");
    expect(await rec(p, ALICE, { traceId: "trace_cd000000-0006", resolverInput: clar, resolutionId: clarRes.resolutionId, steps: [{ stepId: "s1", tool: "run_router_loo", status: "not_reached" }], status: "clarification" })).toMatchObject({ ok: false, error: expect.stringMatching(/steps must be empty/) });
    expect(await rec(p, ALICE, { traceId: "trace_cd000000-0007", resolverInput: clar, resolutionId: clarRes.resolutionId, status: "completed" })).toMatchObject({ ok: false, error: expect.stringMatching(/status clarification/) });
  });
});

describe("audit 3: reused (duplicateOf) probes are server-distinguished and add no new requests", () => {
  it("probe, identical probe within the dedupe window, record the second workflow: new usage 0, original history intact", async () => {
    const p = provider2();
    const res = (await resolveVia(p, ALICE, B_INPUT)) as Plan;
    const first = (await p.call(ALICE, "run_router_loo", { ...res.steps[0]!.args, traceId: "trace_d0b00000-0001" })) as { runId: string; callId: string; duplicateOf?: string };
    const second = (await p.call(ALICE, "run_router_loo", { ...res.steps[0]!.args, traceId: "trace_d0b00000-0002" })) as { runId: string; callId: string; duplicateOf?: string };
    expect(first.duplicateOf).toBeUndefined();
    expect(second.duplicateOf).toBe(first.runId);
    expect(second.runId).toBe(first.runId);
    expect(second.callId).not.toBe(first.callId);
    const base = { resolverInput: B_INPUT, resolutionId: res.resolutionId, runIds: [first.runId], status: "completed" };
    // Misattribution: workflow 2 presenting workflow 1's executing receipt (C1) is rejected before any write.
    expect(await rec(p, ALICE, { ...base, traceId: "trace_d0b00000-0002", steps: bSteps(first.runId, first.callId) })).toMatchObject({ ok: false, code: "conflict", error: expect.stringMatching(/not bound to this workflow/) });
    // Workflow 1: executed the probe.
    const t1 = await rec(p, ALICE, { ...base, traceId: "trace_d0b00000-0001", steps: bSteps(first.runId, first.callId) });
    expect((t1 as { data: ExecutionTrace }).data.verified.runs[0]).toMatchObject({ role: "executed", requestsIssued: 7 });
    expect((t1 as { data: ExecutionTrace }).data.verified.totals).toEqual({ requestsIssued: 7, requestBudget: 7 });
    // Workflow 2: reused it.
    const t2 = await rec(p, ALICE, { ...base, traceId: "trace_d0b00000-0002", steps: bSteps(second.runId, second.callId) });
    expect(t2.ok).toBe(true);
    const v2 = (t2 as { data: ExecutionTrace }).data.verified;
    expect(v2.totals).toEqual({ requestsIssued: 0, requestBudget: 0 });
    expect(v2.runs[0]).toMatchObject({ runId: first.runId, role: "reused", requestsIssued: 7, requestBudget: 7 }); // historical totals kept
    // Original evidence and composition stay retrievable.
    expect((await p.call(ALICE, "get_research_evidence", { runId: first.runId })).ok).toBe(true);
    expect((await p.call(ALICE, "inspect_route_composition", { runId: first.runId })).ok).toBe(true);
    // An agent cannot pass the executing call off as a reuse or vice versa, nor reuse a receipt, nor omit it, nor take another principal's.
    expect(await rec(p, ALICE, { ...base, traceId: "trace_d0b00000-0003", steps: bSteps(first.runId, first.callId) })).toMatchObject({ ok: false, code: "conflict", error: expect.stringMatching(/not bound to this workflow/) });
    expect(await rec(p, ALICE, { ...base, traceId: "trace_d0b00000-0004", steps: bSteps(first.runId) })).toMatchObject({ ok: false, error: expect.stringMatching(/must carry the callId/) });
    const bobRes = await resolveVia(p, BOB, B_INPUT);
    const bob = (await p.call(BOB, "run_router_loo", res.steps[0]!.args)) as { runId: string; callId: string };
    expect(await rec(p, ALICE, { ...base, traceId: "trace_d0b00000-0005", steps: bSteps(first.runId, bob.callId) })).toMatchObject({ ok: false, code: "not_found" });
    expect(await rec(p, BOB, { resolverInput: B_INPUT, resolutionId: bobRes.resolutionId, runIds: [bob.runId], status: "completed", traceId: "trace_d0b00000-0006", steps: bSteps(bob.runId, second.callId) })).toMatchObject({ ok: false, code: "not_found" });
    // An identical retry of trace 2 is still idempotent although its receipt is now consumed.
    expect(await rec(p, ALICE, { ...base, traceId: "trace_d0b00000-0002", steps: bSteps(second.runId, second.callId) })).toMatchObject({ ok: true, duplicateOf: "trace_d0b00000-0002" });
  });

  it("call receipts persist in the DO KV store under their own prefix, per principal", async () => {
    const kv = new MemKv();
    const s = new KvReceiptStore(kv);
    s.put({ callId: "call_00000000-0000-0000-0000-000000000001", principalId: ALICE.id, tool: "run_router_loo", runId: "run_x", kind: "reused", traceId: null, at: "2026-12-14T00:00:00Z", consumedBy: null });
    expect(s.get(ALICE.id, "call_00000000-0000-0000-0000-000000000001")?.kind).toBe("reused");
    expect(s.get(BOB.id, "call_00000000-0000-0000-0000-000000000001")).toBeNull();
    expect([...kv.list({ prefix: "c:" })]).toHaveLength(1);
  });
});

describe("audit round 2: contracts, write-ahead consumption, retention", () => {
  it("run_router_loo and discover_tokens results match their manifest output contracts, which require callId", async () => {
    const p = provider2({ cg: discoverCg() });
    const loo = await p.call(ALICE, "run_router_loo", { mint: BONK, sizesUsd: [100], traceId: "trace_c0c00000-0001" });
    const dup = await p.call(ALICE, "run_router_loo", { mint: BONK, sizesUsd: [100] });
    const disc = await p.call(ALICE, "discover_tokens", {});
    for (const [tool, r] of [["run_router_loo", loo], ["run_router_loo", dup], ["discover_tokens", disc]] as const) {
      expect(TOOL_OUTPUT_SCHEMAS[tool].safeParse(r).success).toBe(true);
      const { callId: _c, ...without } = r as Record<string, unknown>;
      expect(TOOL_OUTPUT_SCHEMAS[tool].safeParse(without).success).toBe(false);
      const m = JSON.parse(readFileSync(join("capabilities/manifests", `longtail.${tool}.json`), "utf8"));
      const okBranch = m.interface.outputSchema.anyOf.find((b: { properties: { ok: { const: boolean } } }) => b.properties.ok.const === true);
      expect(okBranch.required).toContain("callId");
      expect(okBranch.additionalProperties).toBe(false);
    }
    expect((dup as { duplicateOf?: string }).duplicateOf).toBe((loo as { runId: string }).runId);
  });

  it("write-ahead: a receipt consumed by this traceId with no stored trace (interrupted write) is completed by a retry; never by another trace", async () => {
    const p = provider2();
    const res = (await resolveVia(p, ALICE, B_INPUT)) as Plan;
    const loo = (await p.call(ALICE, "run_router_loo", { ...res.steps[0]!.args, traceId: "trace_7a1e0000-0001" })) as { runId: string; callId: string };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const receipts = (p as any).receipts as KvReceiptStore;
    const r = receipts.get(ALICE.id, loo.callId)!;
    receipts.put({ ...r, consumedBy: "trace_7a1e0000-0001" }); // crash after the receipt write, before the trace write
    const base = { resolverInput: B_INPUT, resolutionId: res.resolutionId, runIds: [loo.runId], status: "completed", steps: bSteps(loo.runId, loo.callId) };
    expect(await rec(p, ALICE, { ...base, traceId: "trace_7a1e0000-0002" })).toMatchObject({ ok: false, code: "conflict" });
    const ok = await rec(p, ALICE, { ...base, traceId: "trace_7a1e0000-0001" });
    expect(ok.ok).toBe(true);
    expect(receipts.get(ALICE.id, loo.callId)!.consumedBy).toBe("trace_7a1e0000-0001");
  });

  it("the trace write happens after the receipt is consumed: a failing trace store leaves the receipt bound to that traceId only", async () => {
    const traces = new MemoryTraceStore();
    const p = provider2({ traces });
    const res = (await resolveVia(p, ALICE, B_INPUT)) as Plan;
    const loo = (await p.call(ALICE, "run_router_loo", { ...res.steps[0]!.args, traceId: "trace_7a1e0000-0011" })) as { runId: string; callId: string };
    const put = traces.put.bind(traces);
    traces.put = () => {
      throw new Error("disk full");
    };
    const base = { resolverInput: B_INPUT, resolutionId: res.resolutionId, runIds: [loo.runId], status: "completed", steps: bSteps(loo.runId, loo.callId) };
    expect(await rec(p, ALICE, { ...base, traceId: "trace_7a1e0000-0011" })).toMatchObject({ ok: false, code: "internal" });
    traces.put = put;
    expect(await rec(p, ALICE, { ...base, traceId: "trace_7a1e0000-0012" })).toMatchObject({ ok: false, code: "conflict" });
    expect((await rec(p, ALICE, { ...base, traceId: "trace_7a1e0000-0011" })).ok).toBe(true);
  });

  it("FileReceiptStore keeps the newest 200 per principal, like the KV and memory stores", () => {
    const dir = mkdtempSync(join(tmpdir(), "lt-rcpt-"));
    for (const s of [new FileReceiptStore(dir, 3), new KvReceiptStore(new MemKv(), 3), new MemoryReceiptStore(3)]) {
      const id = (i: number) => `call_00000000-0000-0000-0000-00000000000${i}`;
      for (let i = 1; i <= 5; i++) s.put({ callId: id(i), principalId: ALICE.id, tool: "discover_tokens", runId: "run_x", kind: "executed", traceId: null, at: `2026-12-14T00:00:0${i}Z`, consumedBy: null });
      s.put({ callId: id(9), principalId: BOB.id, tool: "discover_tokens", runId: "run_y", kind: "executed", traceId: null, at: "2026-12-14T00:00:00Z", consumedBy: null });
      expect([1, 2, 3, 4, 5].map((i) => s.get(ALICE.id, id(i)) !== null)).toEqual([false, false, true, true, true]);
      expect(s.get(BOB.id, id(9))).not.toBeNull();
    }
    expect(new FileReceiptStore(dir).get(ALICE.id, "call_00000000-0000-0000-0000-000000000005")?.tool).toBe("discover_tokens");
  });
});

describe("audit round 3: crash-safe file stores (temp file + atomic rename)", () => {
  /** Real I/O that writes only the first half of the bytes to disk, then fails (disk full / crash mid-write). */
  const halfThenFail = (): AtomicFileIO => ({
    write(fd, data) {
      writeSync(fd, data, 0, Math.floor(data.length / 2));
      throw new Error("ENOSPC: simulated failure mid-write");
    },
  });
  const files = (d: string) => readdirSync(d).sort();

  it("a write that fails midway leaves the previous file byte-identical and no temporary file behind", () => {
    const d = mkdtempSync(join(tmpdir(), "lt-atomic-"));
    const f = join(d, "x.json");
    writeFileAtomic(f, JSON.stringify({ v: 1 }));
    const before = readFileSync(f, "utf8");
    expect(() => writeFileAtomic(f, JSON.stringify({ v: 2, pad: "p".repeat(5000) }), halfThenFail())).toThrow(/ENOSPC/);
    expect(readFileSync(f, "utf8")).toBe(before);
    expect(JSON.parse(readFileSync(f, "utf8"))).toEqual({ v: 1 });
    expect(files(d)).toEqual(["x.json"]);
    writeFileAtomic(f, JSON.stringify({ v: 3 }));
    expect(JSON.parse(readFileSync(f, "utf8"))).toEqual({ v: 3 });
    expect(files(d)).toEqual(["x.json"]);
  });

  it("FileReceiptStore and FileTraceStore keep the old valid record on a failed overwrite; a leftover temp file from a crash is ignored", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lt-fs-"));
    const io = { fail: false };
    const flaky: AtomicFileIO = { write: (fd, data) => (io.fail ? halfThenFail().write(fd, data) : writeSync(fd, data)) };
    const receipts = new FileReceiptStore(join(dir, "receipts"), 200, flaky);
    const rc = { callId: "call_00000000-0000-0000-0000-0000000000aa", principalId: ALICE.id, tool: "run_router_loo" as const, runId: "run_x", kind: "executed" as const, traceId: "trace_f5000000-0001", at: "2026-12-14T00:00:00Z", consumedBy: null };
    receipts.put(rc);
    io.fail = true;
    expect(() => receipts.put({ ...rc, consumedBy: "trace_f5000000-0001" })).toThrow(/ENOSPC/);
    expect(receipts.get(ALICE.id, rc.callId)).toEqual(rc); // old record intact and parseable
    io.fail = false;

    const traces = new FileTraceStore(join(dir, "traces"), 200, flaky);
    const p = provider2({ traces: new MemoryTraceStore() });
    const { res, runId } = await probeAndPlan(p);
    const t = (await p.call(ALICE, "record_execution_trace", traceInput(res, runId))) as { data: ExecutionTrace };
    traces.put(t.data);
    io.fail = true;
    expect(() => traces.put({ ...t.data, reported: { ...t.data.reported, unresolved: ["x".repeat(4000)] } })).toThrow(/ENOSPC/);
    io.fail = false;
    expect(traces.get(ALICE.id, t.data.traceId)).toEqual(t.data);
    // Simulated crash: a stray temp file in the principal directory is never read as a record.
    const pd = join(dir, "traces", readdirSync(join(dir, "traces"))[0]!);
    writeFileSync(join(pd, `.${t.data.traceId}.json.deadbeef.tmp`), "{ truncated");
    expect(traces.list(ALICE.id)).toEqual([t.data]);
  });

  it("end to end on file stores: a trace write that fails midway is recovered by retrying the same traceId; the receipt never backs another trace", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lt-fs-e2e-"));
    const io = { fail: false };
    const flaky: AtomicFileIO = { write: (fd, data) => (io.fail ? halfThenFail().write(fd, data) : writeSync(fd, data)) };
    const traces = new FileTraceStore(join(dir, "traces"), 200, flaky);
    const receipts = new FileReceiptStore(join(dir, "receipts"));
    const p = provider2({ traces, receipts });
    const res = (await resolveVia(p, ALICE, B_INPUT)) as Plan;
    const loo = (await p.call(ALICE, "run_router_loo", { ...res.steps[0]!.args, traceId: "trace_f5000000-0011" })) as { runId: string; callId: string };
    const base = { resolverInput: B_INPUT, resolutionId: res.resolutionId, runIds: [loo.runId], status: "completed", steps: bSteps(loo.runId, loo.callId) };
    io.fail = true;
    expect(await rec(p, ALICE, { ...base, traceId: "trace_f5000000-0011" })).toMatchObject({ ok: false, code: "internal" });
    io.fail = false;
    // On disk: receipt consumed write-ahead by this traceId; no trace file and no partial/temp file.
    expect(new FileReceiptStore(join(dir, "receipts")).get(ALICE.id, loo.callId)!.consumedBy).toBe("trace_f5000000-0011");
    const pd = join(dir, "traces", readdirSync(join(dir, "traces"))[0]!);
    expect(readdirSync(pd)).toEqual([]);
    expect(await rec(p, ALICE, { ...base, traceId: "trace_f5000000-0012" })).toMatchObject({ ok: false, code: "conflict" });
    const ok = await rec(p, ALICE, { ...base, traceId: "trace_f5000000-0011" });
    expect(ok.ok).toBe(true);
    // A fresh store instance on the same directory reads the complete trace.
    expect(new FileTraceStore(join(dir, "traces")).get(ALICE.id, "trace_f5000000-0011")).toEqual((ok as { data: ExecutionTrace }).data);
    expect(readdirSync(pd)).toEqual(["trace_f5000000-0011.json"]);
  });
});

describe("final review: a receipt write failure never fails a completed run", () => {
  it("run_router_loo: journal stays completed; the identical retry reuses the run with no new upstream requests", async () => {
    let sent = 0;
    let t = Date.parse("2026-12-13T00:00:00Z");
    const journal = new MemoryJournal();
    const receipts = new MemoryReceiptStore();
    const put = receipts.put.bind(receipts);
    let failReceipts = true;
    receipts.put = (r) => {
      if (failReceipts) throw new Error("receipt store unavailable");
      put(r);
    };
    const p = new ApprovingProvider({
      deps: {
        cg: cgToken as never,
        quoteAdapter: () => {
          const a = fakeAdapter(market({ jupiterz: "990000" }));
          return { ...a, quote: async (...args: Parameters<typeof a.quote>) => (sent++, a.quote(...args)) } as typeof a;
        },
      },
      journal,
      limiter: new ResourceLimiter({}, () => t),
      traces: new MemoryTraceStore(),
      receipts,
      now: () => (t += 1000),
    });
    const args = { mint: BONK, sizesUsd: [100], traceId: "trace_4ecf0000-0001" };
    const first = await p.call(ALICE, "run_router_loo", args);
    expect(first).toMatchObject({ ok: false, code: "internal", error: expect.stringMatching(/completed and is journaled/) });
    const runId = /run_[0-9a-f-]{36}/.exec((first as { error: string }).error)![0];
    const rec = journal.get(ALICE.id, runId)!;
    expect(rec).toMatchObject({ status: "completed", requestsIssued: 7 });
    const sentAfterFirst = sent;
    expect(sentAfterFirst).toBeGreaterThan(0);
    failReceipts = false;
    const retry = await p.call(ALICE, "run_router_loo", args);
    expect(retry).toMatchObject({ ok: true, runId, duplicateOf: runId, callId: expect.stringMatching(/^call_/) });
    expect(sent).toBe(sentAfterFirst); // no new quote requests
    expect(journal.get(ALICE.id, runId)).toMatchObject({ status: "completed", requestsIssued: 7 });
  });

  it("discover_tokens: journal stays completed and its evidence stays retrievable", async () => {
    const receipts = new MemoryReceiptStore();
    receipts.put = () => {
      throw new Error("receipt store unavailable");
    };
    const journal = new MemoryJournal();
    let t = Date.parse("2026-12-13T00:00:00Z");
    const p = new ApprovingProvider({ deps: { cg: discoverCg() as never, quoteAdapter: () => fakeAdapter(market({ jupiterz: "990000" })) }, journal, limiter: new ResourceLimiter({}, () => t), receipts, now: () => (t += 1000) });
    const r = await p.call(ALICE, "discover_tokens", {});
    expect(r).toMatchObject({ ok: false, code: "internal", error: expect.stringMatching(/completed and is journaled/) });
    const runId = /run_[0-9a-f-]{36}/.exec((r as { error: string }).error)![0];
    expect(journal.get(ALICE.id, runId)!.status).toBe("completed");
    expect((await p.call(ALICE, "get_research_evidence", { runId })).ok).toBe(true);
  });
});

describe("final review: skill handles a receipt failure after a completed run", () => {
  const SKILL = readFileSync(new URL("../plugins/longtail-research/skills/longtail-exit-research/SKILL.md", import.meta.url), "utf8");
  it("matches the provider's message, retries a probe once via dedupe, never retries discovery, and explains the 0-request trace", async () => {
    // The phrase the skill keys on is exactly what the provider returns.
    const receipts = new MemoryReceiptStore();
    receipts.put = () => {
      throw new Error("x");
    };
    let t = Date.parse("2026-12-13T00:00:00Z");
    const p = new ApprovingProvider({ deps: { cg: cgToken as never, quoteAdapter: () => fakeAdapter(market({ jupiterz: "990000" })) }, journal: new MemoryJournal(), limiter: new ResourceLimiter({}, () => t), receipts, now: () => (t += 1000) });
    const r = (await p.call(ALICE, "run_router_loo", { mint: BONK, sizesUsd: [100] })) as { error: string };
    const phrase = "completed and is journaled, but its call receipt could not be stored";
    expect(r.error).toContain(phrase);
    expect(SKILL).toContain(phrase);
    expect(SKILL).toMatch(/Retry the identical call \*\*once\*\*, with the same arguments and the same `traceId`/);
    expect(SKILL).toMatch(/If the retry also fails, stop and report the existing runId/);
    expect(SKILL).toMatch(/\*\*`discover_tokens`\.\*\*\n\s+- Do not retry/);
    expect(SKILL).toContain("Do not call `record_execution_trace` for this workflow");
    expect(SKILL).toMatch(/counts \*\*0 new requests\*\* for this workflow/);
    expect(SKILL).toMatch(/Do not report this 0 as "no requests were made"/);
    // PR #12 fail-closed wording is preserved.
    expect(SKILL).toMatch(/Every other `internal` error keeps the fail-closed behaviour/);
  });
});
