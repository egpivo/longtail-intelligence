/**
 * End-to-end V1 acceptance matrix (docs/END_TO_END_V1.md).
 *
 * The orchestrator is Claude Code following plugins/longtail-research/skills/longtail-exit-research/SKILL.md,
 * which cannot be unit tested. This file therefore checks three things:
 *  1. The SKILL.md states every orchestration rule in the matrix (static contract).
 *  2. A test-only reference orchestrator (`orchestrate`) that encodes the same rules, run
 *     against the real ResearchProvider with mocked CoinGecko/Jupiter: dependency order,
 *     runId chaining, budget gating and the eight scenarios.
 *  3. The provider behaviour the skill relies on (codes, dedupe, capability gating).
 * The reference orchestrator is an executable specification only; it is not shipped.
 * No live requests: CoinGecko is a fixture fetch, Jupiter is a fake adapter.
 */
import { ApprovingProvider } from "./helpers/approval.ts";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Principal, ToolName } from "../src/mcp/capability.ts";
import { MemoryJournal } from "../src/mcp/journal.ts";
import { ResourceLimiter } from "../src/mcp/limits.ts";
import { ResearchProvider, type ToolResult } from "../src/mcp/provider.ts";
import { requestBudget } from "../src/routing/experiment.ts";
import { DEFAULT_CONFIG, DOCUMENTED_ROUTERS } from "../src/routing/types.ts";
import { CoinGeckoClient } from "../src/sources/coingecko.ts";
import { fx } from "./helpers/fixtures.ts";
import { BONK, fakeAdapter, market, type Reply } from "./helpers/routingFixtures.ts";

const SKILL = readFileSync(new URL("../plugins/longtail-research/skills/longtail-exit-research/SKILL.md", import.meta.url), "utf8");
const PROBE: Principal = { id: "alice", capabilities: ["longtail.read", "longtail.routing_probe"], transport: "http" };
const READ: Principal = { id: "alice", capabilities: ["longtail.read"], transport: "http" };

function fixtureCg() {
  const calls: string[] = [];
  const fetchImpl = async (raw: string) => {
    const u = new URL(raw);
    calls.push(u.pathname);
    const page = Number(u.searchParams.get("page") ?? "1");
    let body: unknown = { data: [] };
    if (u.pathname.endsWith("/trending_pools")) body = page === 1 ? fx("cg_discover_trending_pools") : { data: [] };
    else if (u.pathname.endsWith("/new_pools")) body = page === 1 ? fx("cg_discover_new_pools") : { data: [] };
    else if (u.pathname.includes("/tokens/multi/")) body = fx("cg_tokens_multi");
    else if (/\/tokens\/[^/]+\/pools$/.test(u.pathname)) body = fx("cg_token_pools");
    else if (/\/tokens\/[^/]+$/.test(u.pathname)) body = fx("cg_token");
    return new Response(JSON.stringify(body), { status: 200 });
  };
  return { cg: new CoinGeckoClient({ apiKey: "test-key-not-real", fetchImpl, sleep: async () => {} }), calls };
}

const cgToken = { token: async () => ({ value: { priceUsd: 0.00002, decimals: 5 }, provenance: [{ source: "coingecko", fetchedAt: "2026-12-13T00:00:00.000Z" }] }) };

function setup(o: { reply?: (k: string, i: number) => Reply; cg?: unknown } = {}) {
  let t = Date.parse("2026-12-13T00:00:00Z");
  const now = () => t;
  const quotes: string[] = [];
  const provider = new ApprovingProvider({
    deps: {
      cg: (o.cg ?? cgToken) as never,
      quoteAdapter: () => {
        const a = fakeAdapter(o.reply ?? market({ jupiterz: "990000", metis: "999000", dflow: "998000", okx: "997000" }));
        return { ...a, quote: async (arm, req) => (quotes.push(arm.kind), a.quote(arm, req)) };
      },
    },
    journal: new MemoryJournal(),
    limiter: new ResourceLimiter({}, now),
    now,
  });
  return { provider, quotes, advance: (ms: number) => (t += ms) };
}

/* ---------------- reference orchestrator (executable spec of SKILL.md) ---------------- */

const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const RUN_RE = /^run_[0-9a-f-]{8,64}$/;
type Intent = "A" | "B" | "C" | "D";
interface Request { text: string; mint?: string; symbol?: string; runId?: string; sizesUsd?: number[]; wantsComposition?: boolean; wantsDiscovery?: boolean; confirm?: (budget: number) => boolean; pick?: (mints: string[]) => string | null }
interface Trace { intent: Intent | null; selected: ToolName[]; skipped: { tool: ToolName; reason: string }[]; sequence: string[]; runIds: string[]; budget: number | null; confirmed: boolean | null; outcome: string; composition: unknown[] | null; requests: string | null; partial: boolean; evidenceError: string | null; unresolved: string[]; ask: string | null }

const budgetFor = (sizes: number) => requestBudget({ ...DEFAULT_CONFIG, sizesUsd: Array(sizes).fill(0), routers: [...DOCUMENTED_ROUTERS], observationsPerSize: 1 }) + 1;

async function orchestrate(provider: ResearchProvider, p: Principal, r: Request): Promise<Trace> {
  const tools = new Set(provider.listTools(p).map((t) => t.name));
  const tr: Trace = { intent: null, selected: [], skipped: [], sequence: [], runIds: [], budget: null, confirmed: null, outcome: "", composition: null, requests: null, partial: false, evidenceError: null, unresolved: [], ask: null };
  const call = async (tool: ToolName, args: Record<string, unknown>): Promise<ToolResult> => {
    tr.selected.push(tool);
    const res = await provider.call(p, tool, args);
    tr.sequence.push(`${tool}(${JSON.stringify(args)}) → ${res.ok ? (res.runId ?? "-") : `error:${res.code}`}`);
    if (res.ok && res.runId && !tr.runIds.includes(res.runId)) tr.runIds.push(res.runId);
    return res;
  };
  const finish = (outcome: string, ask: string | null = null) => ((tr.outcome = outcome), (tr.ask = ask), tr);

  // Step 1: classify. Evidence/composition need a runId; a mint means B; otherwise discovery.
  if (r.runId !== undefined) tr.intent = r.wantsComposition ? "D" : "C";
  else if (r.mint !== undefined && !r.wantsDiscovery) tr.intent = "B";
  else if (r.symbol !== undefined && !r.wantsDiscovery) return finish("needs_mint", "Which mint address? Symbols are not unique; I can run discovery instead.");
  else tr.intent = "A";

  if (tr.intent === "C" || tr.intent === "D") {
    if (!RUN_RE.test(r.runId!)) return finish("invalid_run_id", "That is not a LongTail runId; the journal cannot be searched without one.");
    if (tr.intent === "D") {
      const c = await call("inspect_route_composition", { runId: r.runId });
      if (!c.ok) return finish(`error:${c.code}`);
    } else tr.skipped.push({ tool: "run_router_loo", reason: "existing runId: no new probe" });
    const e = await call("get_research_evidence", { runId: r.runId });
    if (!e.ok) return finish(`error:${e.code}`);
    const rec = e.data as { outcome: string; unresolved: string[] };
    tr.unresolved = rec.unresolved;
    return finish(rec.outcome);
  }

  let mint = r.mint;
  if (tr.intent === "A") {
    const d = await call("discover_tokens", { limit: 5 });
    if (!d.ok) return finish(`error:${d.code}`);
    const mints = (d.data as { candidates: { mint: string }[] }).candidates.map((c) => c.mint);
    const picked = r.pick?.(mints) ?? null;
    if (!picked) return finish("awaiting_selection", "Which candidate should I probe?");
    mint = picked;
  } else tr.skipped.push({ tool: "discover_tokens", reason: "valid mint supplied" });

  if (!mint || !MINT_RE.test(mint)) return finish("invalid_mint", "That is not a valid base58 mint; please re-check it.");
  if (!tools.has("run_router_loo")) {
    tr.skipped.push({ tool: "run_router_loo", reason: "longtail.routing_probe not granted" });
    return finish("probe_unavailable");
  }
  if (!r.sizesUsd?.length) return finish("needs_sizes", "Which exit sizes in USD (1 to 3)?");
  tr.budget = budgetFor(r.sizesUsd.length);
  tr.confirmed = r.confirm?.(tr.budget) ?? false;
  if (!tr.confirmed) return finish("not_confirmed", `This probe uses up to ${tr.budget} requests. Proceed?`);

  const loo = await call("run_router_loo", { mint, sizesUsd: r.sizesUsd, observationsPerSize: 1 });
  if (!loo.ok) return finish(`error:${loo.code}`); // no automatic retry
  const runId = loo.runId!;
  if (loo.duplicateOf) tr.unresolved.push(`reused run ${loo.duplicateOf}: no new requests`);
  // Composition: use report.composition when it is an array; inspect only as fallback.
  const embedded = (loo.data as { report?: { composition?: unknown } } | null)?.report?.composition;
  if (Array.isArray(embedded)) {
    tr.composition = embedded;
    tr.skipped.push({ tool: "inspect_route_composition", reason: "composition present in run_router_loo report" });
  } else {
    const c = await call("inspect_route_composition", { runId });
    if (!c.ok) return finish(`error:${c.code}`); // fail closed: no evidence call, no retry
    tr.composition = (c.data as { composition: unknown[] }).composition;
  }
  // Evidence is always retrieved: provenance and total request accounting (top-level journal fields only).
  const e = await call("get_research_evidence", { runId });
  if (e.ok) {
    const rec = e.data as { unresolved: string[]; requestsIssued: unknown; requestBudget: unknown };
    tr.unresolved.push(...rec.unresolved);
    tr.requests = typeof rec.requestsIssued === "number" && typeof rec.requestBudget === "number" ? `${rec.requestsIssued}/${rec.requestBudget}` : "total request accounting unavailable";
  } else {
    // Exception to fail-closed: keep the probe results as an explicitly partial report.
    tr.partial = true;
    tr.evidenceError = e.code;
    tr.requests = "total request accounting unavailable";
    tr.unresolved.push(`get_research_evidence failed (${e.code}): journal provenance and verification unavailable`);
  }
  return finish((loo.data as { outcome: string }).outcome);
}

const yes = () => true;

/* ---------------- 1. static skill contract ---------------- */

describe("SKILL.md contract", () => {
  it("has plugin skill frontmatter that triggers on the research topics", () => {
    const fm = /^---\nname: (.+)\ndescription: (.+)\n---\n/.exec(SKILL);
    expect(fm?.[1]).toBe("longtail-exit-research");
    for (const k of ["exitability", "liquidity", "router dependency", "exit quote quality", "discover", "evidence", "runId"]) expect(fm![2]!.toLowerCase()).toContain(k.toLowerCase());
  });

  it("names exactly the four existing tools and no others", () => {
    for (const t of ["discover_tokens", "run_router_loo", "inspect_route_composition", "get_research_evidence"]) expect(SKILL).toContain(`\`${t}\``);
    expect(SKILL).not.toMatch(/\b(sign_|send_|submit_|swap_|execute_)\w+/);
  });

  it("states the budget table that matches the engine's formula and probe cap", () => {
    for (const [n, b] of [[1, 7], [2, 13], [3, 19]] as const) {
      expect(budgetFor(n)).toBe(b);
      expect(SKILL).toContain(`| ${n} | ${b} |`);
    }
    expect(SKILL).toMatch(/caps a probe at 30 requests/);
    expect(SKILL).toMatch(/top-level fields of the journal record returned by `get_research_evidence`/);
    expect(SKILL).toMatch(/Never present them as the total/);
    expect(SKILL).toMatch(/total request accounting unavailable/);
    expect(SKILL).toMatch(/skip `inspect_route_composition`/);
    expect(SKILL).toMatch(/standalone composition request, always call `inspect_route_composition/);
    expect(SKILL).toMatch(/Never invent composition/);
    expect(SKILL).toMatch(/missing or malformed \(not an array\)/);
    expect(SKILL).toMatch(/Evidence retrieval failure after a successful probe \(the one exception to fail-closed\)/);
    expect(SKILL).toMatch(/Every other `internal` error keeps the fail-closed behaviour/);
    expect(SKILL).toMatch(/If that fallback call fails, stop the workflow\. Report the error code, do not call `get_research_evidence` and do not retry/);
  });

  it("states the gating and interpretation rules", () => {
    for (const s of [/explicit "yes"/, /Never guess or recall a mint/, /do not call `discover_tokens`/, /Do not run a new probe just to retrieve/, /Never start probes in parallel/, /Never retry a failed/, /`internal` \| Unexpected server error \| Report it, stop this workflow and do not retry/, /never dropped|never drop them/, /No risk score/, /Quotes are not executions/, /not an outage/, /not pool or liquidity shares/, /cannot search or list the journal/, /Execution trace/, /No wallet, signing/]) expect(SKILL).toMatch(s);
  });
});

/* ---------------- 2./3. acceptance matrix ---------------- */

describe("acceptance matrix (mocked tool outputs)", () => {
  it("1. known mint + sizes: skips discovery, confirms 13-request budget, chains runId", async () => {
    const { provider, quotes } = setup();
    let shown = 0;
    const tr = await orchestrate(provider, PROBE, { text: "How exitable is this at $100 and $1000?", mint: BONK, sizesUsd: [100, 1000], confirm: (b) => ((shown = b), true) });
    expect(tr.intent).toBe("B");
    expect(shown).toBe(13);
    expect(tr.selected).toEqual(["run_router_loo", "get_research_evidence"]);
    expect(tr.skipped).toContainEqual({ tool: "discover_tokens", reason: "valid mint supplied" });
    expect(tr.skipped).toContainEqual({ tool: "inspect_route_composition", reason: "composition present in run_router_loo report" });
    expect(tr.composition!.length).toBeGreaterThan(0);
    expect(tr.runIds).toHaveLength(1);
    expect(tr.sequence[1]).toContain(tr.runIds[0]);
    expect(tr.outcome).toBe("2/2 stable matched sets");
    expect(quotes.length).toBeLessThanOrEqual(12); // 13 − 1 CoinGecko
  });

  it("1b. no confirmation → no probe; missing sizes → ask", async () => {
    const { provider, quotes } = setup();
    expect((await orchestrate(provider, PROBE, { text: "", mint: BONK, sizesUsd: [100] })).outcome).toBe("not_confirmed");
    const t = await orchestrate(provider, PROBE, { text: "", mint: BONK, confirm: yes });
    expect(t.outcome).toBe("needs_sizes");
    expect(quotes).toHaveLength(0);
  });

  it("2. discovery without mint: stops for user selection before any probe", async () => {
    const f = fixtureCg();
    const { provider, quotes } = setup({ cg: f.cg });
    const tr = await orchestrate(provider, PROBE, { text: "Find long-tail tokens to research", sizesUsd: [100], confirm: yes });
    expect(tr.intent).toBe("A");
    expect(tr.selected).toEqual(["discover_tokens"]);
    expect(tr.outcome).toBe("awaiting_selection");
    expect(quotes).toHaveLength(0);
    const r = await provider.call(PROBE, "get_research_evidence", { runId: tr.runIds[0] });
    const cand = ((r as { data: { result: { candidates: Record<string, unknown>[] } } }).data.result.candidates)[0]!;
    expect(Object.keys(cand)).not.toContain("score");
    expect(Object.keys(cand).some((k) => /score|rank|risk/i.test(k))).toBe(false);
  });

  it("2b. discovery → selection → probe, in the documented order", async () => {
    const { provider } = setup({ cg: (() => { const c = fixtureCg().cg; return { discoverPools: c.discoverPools.bind(c), tokensMulti: c.tokensMulti.bind(c), tokenPools: c.tokenPools.bind(c), token: cgToken.token }; })() });
    const tr = await orchestrate(provider, PROBE, { text: "", sizesUsd: [100], confirm: yes, pick: (m) => m[0] ?? null });
    expect(tr.selected).toEqual(["discover_tokens", "run_router_loo", "get_research_evidence"]);
    expect(tr.runIds).toHaveLength(2);
  });

  it("3. symbol only: asks for the mint, calls no tool", async () => {
    const { provider } = setup();
    const tr = await orchestrate(provider, PROBE, { text: "Is BONK exitable?", symbol: "BONK", sizesUsd: [100], confirm: yes });
    expect(tr.selected).toEqual([]);
    expect(tr.outcome).toBe("needs_mint");
  });

  it("4. user without routing_probe: probe tool absent, server refuses, read paths still work", async () => {
    const { provider, quotes } = setup();
    expect(provider.listTools(READ).map((t) => t.name)).not.toContain("run_router_loo");
    const tr = await orchestrate(provider, READ, { text: "", mint: BONK, sizesUsd: [100], confirm: yes });
    expect(tr.outcome).toBe("probe_unavailable");
    expect(tr.skipped.map((s) => s.tool)).toContain("run_router_loo");
    expect(await provider.call(READ, "run_router_loo", { mint: BONK, sizesUsd: [100] })).toMatchObject({ ok: false, code: "capability" });
    expect(quotes).toHaveLength(0);
  });

  it("5. failed/unstable LOO: reported with reasons, no automatic retry", async () => {
    const { provider } = setup({ reply: (k) => (k === "metis" ? null : k === "A2" ? { ...market({})(k), outAmountRaw: "1010000" } : market({})(k)) });
    const tr = await orchestrate(provider, PROBE, { text: "", mint: BONK, sizesUsd: [100], confirm: yes });
    expect(tr.outcome).toBe("0/1 stable matched sets");
    expect(tr.selected.filter((t) => t === "run_router_loo")).toHaveLength(1);
    expect(tr.unresolved.join()).toMatch(/exclude:metis: failed/);
    const ev = await provider.call(PROBE, "get_research_evidence", { runId: tr.runIds[0] });
    expect((ev as { data: { validation: { ok: boolean; issues: string[] } } }).data.validation).toMatchObject({ ok: false });
  });

  it("5b. upstream failure: one call, error code surfaced, no retry", async () => {
    const { provider, quotes } = setup({ cg: { token: async () => ({ value: { priceUsd: null, decimals: 5 }, provenance: [] }) } });
    const tr = await orchestrate(provider, PROBE, { text: "", mint: BONK, sizesUsd: [100], confirm: yes });
    expect(tr.outcome).toBe("error:upstream");
    expect(tr.selected).toEqual(["run_router_loo"]);
    expect(quotes).toHaveLength(0);
  });

  it("6. existing runId: evidence lookup without a new probe; composition needs a routing run", async () => {
    const { provider, quotes } = setup();
    const first = await orchestrate(provider, PROBE, { text: "", mint: BONK, sizesUsd: [100], confirm: yes });
    const rid = first.runIds[0]!;
    const sent = quotes.length;
    const c = await orchestrate(provider, PROBE, { text: "show me run", runId: rid });
    expect(c).toMatchObject({ intent: "C", selected: ["get_research_evidence"], outcome: "1/1 stable matched sets" });
    const d = await orchestrate(provider, PROBE, { text: "", runId: rid, wantsComposition: true });
    expect(d.selected).toEqual(["inspect_route_composition", "get_research_evidence"]);
    expect(quotes.length).toBe(sent);
    expect((await orchestrate(provider, { ...PROBE, id: "bob" }, { text: "", runId: rid })).outcome).toBe("error:not_found");
  });

  it("7. repeated identical request: deduplicated, reused runId, no new quotes", async () => {
    const { provider, quotes, advance } = setup();
    const a = await orchestrate(provider, PROBE, { text: "", mint: BONK, sizesUsd: [100], confirm: yes });
    const sent = quotes.length;
    advance(60_000);
    const b = await orchestrate(provider, PROBE, { text: "", mint: BONK, sizesUsd: [100], confirm: yes });
    expect(b.runIds).toEqual(a.runIds);
    expect(b.unresolved[0]).toMatch(/^reused run run_/);
    expect(quotes.length).toBe(sent);
  });

  it("8. missing or invalid arguments: rejected before any request", async () => {
    const { provider, quotes } = setup();
    expect((await orchestrate(provider, PROBE, { text: "", mint: "0OIl-not-a-mint", sizesUsd: [100], confirm: yes })).outcome).toBe("invalid_mint");
    expect((await orchestrate(provider, PROBE, { text: "", runId: "abc" })).outcome).toBe("invalid_run_id");
    for (const args of [{ mint: BONK }, { mint: BONK, sizesUsd: [100, 200, 300, 400] }, { mint: BONK, sizesUsd: [5] }, { mint: BONK, sizesUsd: [100], observationsPerSize: 3 }, { mint: BONK, sizesUsd: [100], url: "https://x" }])
      expect(await provider.call(PROBE, "run_router_loo", args)).toMatchObject({ ok: false, code: "invalid_args" });
    expect(await provider.call(PROBE, "inspect_route_composition", {})).toMatchObject({ ok: false, code: "invalid_args" });
    expect(quotes).toHaveLength(0);
  });

  it("9. composition missing from the probe result: inspect_route_composition is the fallback", async () => {
    const { provider } = setup();
    const stripped = new Proxy(provider, {
      get(target, k) {
        if (k !== "call") return Reflect.get(target, k);
        return async (p: Principal, tool: string, args: unknown) => {
          const r = await target.call(p, tool, args);
          if (tool === "run_router_loo" && r.ok) { const d = structuredClone(r.data) as { report: { composition?: unknown } }; delete d.report.composition; return { ...r, data: d }; }
          return r;
        };
      },
    });
    const tr = await orchestrate(stripped, PROBE, { text: "", mint: BONK, sizesUsd: [100], confirm: yes });
    expect(tr.selected).toEqual(["run_router_loo", "inspect_route_composition", "get_research_evidence"]);
    expect(tr.skipped.map((s) => s.tool)).not.toContain("inspect_route_composition");
    expect(tr.sequence[1]).toContain(tr.runIds[0]);
    expect(tr.composition!.length).toBeGreaterThan(0);
  });

  it("9b. fallback inspect_route_composition fails with internal: workflow stops, no evidence call, no retry", async () => {
    const { provider } = setup();
    const broken = new Proxy(provider, {
      get(target, k) {
        if (k !== "call") return Reflect.get(target, k);
        return async (p: Principal, tool: string, args: unknown) => {
          if (tool === "inspect_route_composition") return { ok: false, tool, code: "internal", error: "internal error" };
          const r = await target.call(p, tool, args);
          if (tool === "run_router_loo" && r.ok) { const d = structuredClone(r.data) as { report: { composition?: unknown } }; d.report.composition = "not-an-array"; return { ...r, data: d }; }
          return r;
        };
      },
    });
    const tr = await orchestrate(broken, PROBE, { text: "", mint: BONK, sizesUsd: [100], confirm: yes });
    expect(tr.outcome).toBe("error:internal");
    expect(tr.selected).toEqual(["run_router_loo", "inspect_route_composition"]);
    expect(tr.selected).not.toContain("get_research_evidence");
    expect(tr.selected.filter((t) => t === "inspect_route_composition")).toHaveLength(1);
    expect(tr.sequence[1]).toContain("error:internal");
    expect(tr.composition).toBeNull();
    expect(tr.partial).toBe(false);
  });

  it("10. standalone composition intent always calls inspect_route_composition, even after a probe", async () => {
    const { provider } = setup();
    const first = await orchestrate(provider, PROBE, { text: "", mint: BONK, sizesUsd: [100], confirm: yes });
    const d = await orchestrate(provider, PROBE, { text: "which venues?", runId: first.runIds[0]!, wantsComposition: true });
    expect(d.intent).toBe("D");
    expect(d.selected[0]).toBe("inspect_route_composition");
  });

  it("11. request accounting: total from journal top-level fields, never the nested quote-only counts", async () => {
    const { provider } = setup();
    const tr = await orchestrate(provider, PROBE, { text: "", mint: BONK, sizesUsd: [100], confirm: yes });
    const ev = await provider.call(PROBE, "get_research_evidence", { runId: tr.runIds[0] });
    const rec = (ev as { data: { requestsIssued: number; requestBudget: number; result: { evidence: { requestsIssued: number; requestBudget: number } } } }).data;
    expect(tr.requests).toBe(`${rec.requestsIssued}/${rec.requestBudget}`);
    expect(rec.requestBudget).toBe(7);
    expect(rec.result.evidence.requestBudget).toBe(6); // quote experiment only
    expect(tr.requests).not.toBe(`${rec.result.evidence.requestsIssued}/${rec.result.evidence.requestBudget}`);
    // Reused run: evidence still retrieved, totals are the original run's, no new quotes.
    const again = await orchestrate(provider, PROBE, { text: "", mint: BONK, sizesUsd: [100], confirm: yes });
    expect(again.selected).toEqual(["run_router_loo", "get_research_evidence"]);
    expect(again.requests).toBe(tr.requests);
  });

  it("11b. evidence unavailable: accounting is reported as unavailable, not substituted", async () => {
    const { provider } = setup();
    const noEvidence = new Proxy(provider, {
      get(target, k) {
        if (k !== "call") return Reflect.get(target, k);
        return async (p: Principal, tool: string, args: unknown) => (tool === "get_research_evidence" ? { ok: false, tool, code: "internal", error: "internal error" } : target.call(p, tool, args));
      },
    });
    const tr = await orchestrate(noEvidence, PROBE, { text: "", mint: BONK, sizesUsd: [100], confirm: yes });
    expect(tr.requests).toBe("total request accounting unavailable");
    // Failure is surfaced, not ignored; probe results are kept; no retry; nested counts not substituted.
    expect(tr.partial).toBe(true);
    expect(tr.evidenceError).toBe("internal");
    expect(tr.unresolved).toContain("get_research_evidence failed (internal): journal provenance and verification unavailable");
    expect(tr.outcome).toBe("1/1 stable matched sets");
    expect(tr.composition!.length).toBeGreaterThan(0);
    expect(tr.selected.filter((t) => t === "get_research_evidence")).toHaveLength(1);
    expect(tr.requests).not.toMatch(/\d+\/\d+/);
  });
});
