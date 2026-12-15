/**
 * MCP Apps Phase 1: get_research_report tool, ui:// resource and protocol behaviour.
 * Fixture: a real quote-only BONK run (2026-12-15) in the shape run_router_loo journals it.
 */
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { describe, expect, it, vi } from "vitest";
import { buildModel } from "../web/lib/exitReport.ts";
import type { Principal } from "../src/mcp/capability.ts";
import { handleMcp } from "../src/mcp/http.ts";
import { MemoryJournal, type JournalRecord } from "../src/mcp/journal.ts";
import { ResourceLimiter } from "../src/mcp/limits.ts";
import { ResearchProvider, TOOL_ANNOTATIONS, type ToolResult } from "../src/mcp/provider.ts";
import type { PrincipalVerifier } from "../src/mcp/remote.ts";
import type { StateCall } from "../src/mcp/state.ts";
import { REPORT_UI_URI, reportText, reportToolResult } from "../src/mcpApps/register.ts";
import { buildReportPayload, isReportPayload, MAX_OBSERVATIONS, REPORT_SCHEMA } from "../src/mcpApps/reportPayload.ts";
import { REPORT_UI_HTML, REPORT_UI_SHA256 } from "../src/mcpApps/reportUi.generated.ts";
import { buildReportUi } from "../scripts/build-mcp-app.ts";

export const FIXTURE: JournalRecord = JSON.parse(readFileSync("test/fixtures/journal_record_bonk_20261215.json", "utf8"));
const ALICE = FIXTURE.principalId; // "remote:auth0|fixture-alice"
const RUN = FIXTURE.runId;
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));

function world(records: JournalRecord[] = [FIXTURE]) {
  const journal = new MemoryJournal();
  for (const r of records) journal.put(clone(r));
  const limiter = new ResourceLimiter({}, () => Date.parse("2026-12-15T09:00:00Z"));
  const upstream = { cg: 0, quotes: 0 };
  const cg = new Proxy({}, { get: () => () => { upstream.cg++; throw new Error("no upstream allowed"); } });
  const provider = new ResearchProvider({ deps: { cg: cg as never, quoteAdapter: () => { upstream.quotes++; throw new Error("no upstream allowed"); } }, journal, limiter });
  const reserve = vi.spyOn(limiter, "reserveProbe");
  return { provider, journal, limiter, upstream, reserve };
}
const who = (id: string, caps: Principal["capabilities"] = ["longtail.read"]): Principal => ({ id, capabilities: caps, transport: "http" });

describe("get_research_report: provider", () => {
  it("is a longtail.read, read-only, idempotent, closed-world tool", () => {
    const { provider } = world();
    expect(provider.listTools(who(ALICE)).map((t) => t.name)).toContain("get_research_report");
    expect(provider.listTools(who(ALICE, ["longtail.routing_probe"])).map((t) => t.name)).not.toContain("get_research_report");
    expect(TOOL_ANNOTATIONS.get_research_report).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  });

  it("returns the validated payload for the caller's own run, without upstream requests, budget or approval", async () => {
    const { provider, upstream, reserve, journal } = world();
    const before = JSON.stringify(journal.get(ALICE, RUN));
    const r = await provider.call(who(ALICE), "get_research_report", { runId: RUN });
    expect(r.ok).toBe(true);
    const p = (r as Extract<ToolResult, { ok: true }>).data;
    expect(isReportPayload(p)).toBe(true);
    expect(upstream).toEqual({ cg: 0, quotes: 0 });
    expect(reserve).not.toHaveBeenCalled();
    expect(JSON.stringify(journal.get(ALICE, RUN))).toBe(before); // nothing written
    const again = await provider.call(who(ALICE), "get_research_report", { runId: RUN });
    expect(again).toEqual(r); // idempotent
  });

  it("isolates users: another principal's run is not_found", async () => {
    const { provider } = world();
    expect(await provider.call(who("remote:auth0|bob"), "get_research_report", { runId: RUN })).toMatchObject({ ok: false, code: "not_found" });
  });

  it("requires longtail.read", async () => {
    const { provider } = world();
    expect(await provider.call(who(ALICE, ["longtail.routing_probe"]), "get_research_report", { runId: RUN })).toMatchObject({ ok: false, code: "capability" });
  });

  it("rejects invalid args, unknown runs, non-routing, unfinished and malformed records", async () => {
    const discovery = { ...clone(FIXTURE), runId: "run_aaaaaaaa-0001", tool: "discover_tokens" };
    const running = { ...clone(FIXTURE), runId: "run_aaaaaaaa-0002", status: "running" as const, result: null };
    const bad = clone(FIXTURE);
    bad.runId = "run_aaaaaaaa-0003";
    (bad.result as Record<string, unknown>).dependency = [{ router: "metis" }];
    const { provider } = world([FIXTURE, discovery, running, bad]);
    const call = (args: unknown) => provider.call(who(ALICE), "get_research_report", args);
    for (const args of [{}, { runId: "nope" }, { runId: "run_../../x" }, { runId: RUN, metrics: { loo: 1 } }, { runId: RUN, url: "https://evil" }]) expect(await call(args)).toMatchObject({ ok: false, code: "invalid_args" });
    expect(await call({ runId: "run_ffffffff-9999" })).toMatchObject({ ok: false, code: "not_found" });
    expect(await call({ runId: discovery.runId })).toMatchObject({ ok: false, code: "invalid_args", error: expect.stringMatching(/run_router_loo runs only/) });
    expect(await call({ runId: running.runId })).toMatchObject({ ok: false, code: "not_found", error: expect.stringMatching(/no report \(status running\)/) });
    expect(await call({ runId: bad.runId })).toMatchObject({ ok: false, code: "internal", error: expect.stringMatching(/dependency\/0 is malformed/) });
  });
});

describe("report payload contract", () => {
  const r = buildReportPayload(clone(FIXTURE));
  if (!r.ok) throw new Error(r.error);
  const p = r.payload;

  it("carries the server report unmodified and the shared renderer's findings", () => {
    expect(p.schema).toBe(REPORT_SCHEMA);
    expect(p.report).toEqual(FIXTURE.result);
    // the fixture's multi-leg routes do not reconcile, so the shared wording carries the caveat
    expect(p.routeReconciliation!.some((x) => x.status === "unreconciled")).toBe(true);
    const m = buildModel(p.report, { unreconciled: true });
    expect(p.analysis.conclusion.text).toContain("but the underlying route comparison remains unreconciled");
    expect(p.analysis.findings).toEqual(m.findings);
    expect(p.analysis.conclusion).toEqual(m.conclusion);
    expect(p.analysis.flatThresholdBps).toBe(0.005);
    expect(p.analysis.looDefinition).toContain("10^4 × (q_all / q_−r − 1)");
  });

  it("keeps output-mint labelling, decimals, accounting and sample sizes from the record", () => {
    expect(p.pair).toEqual({ inputMint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", outputMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", inputLabel: "BONK", outputLabel: "USDC", inputDecimals: 5, outputDecimals: 6, inputSymbol: "BONK", outputSymbol: "USDC" });
    expect(p.requests).toEqual({ issued: FIXTURE.requestsIssued, budget: FIXTURE.requestBudget });
    expect(p.analysis.cells.filter((c) => c.sizeUsd === 1000).every((c) => c.n === 1)).toBe(true);
    expect(p.analysis.cells.filter((c) => c.sizeUsd === 100).every((c) => c.n === 0 && c.medianLooBps === null)).toBe(true);
  });

  it("lists every raw observation with a pointer into the journal raw field, failed ones included", () => {
    const raw = FIXTURE.raw as { sets: { quotes: { outAmountRaw: string | null; ok: boolean }[] }[] };
    expect(p.observations).toHaveLength(raw.sets.reduce((a, s) => a + s.quotes.length, 0));
    expect(p.observationsTruncated).toBe(false);
    for (const o of p.observations) {
      const [, , , si, , qi] = o.ref.split("/");
      const q = raw.sets[Number(si)]!.quotes[Number(qi)]!;
      expect(o.outAmountRaw).toBe(q.outAmountRaw);
      expect(o.ok).toBe(q.ok);
    }
  });

  it("names what this run does not measure instead of estimating it", () => {
    expect(p.notMeasured.map((n) => n.field)).toEqual(["exit_ladder", "value_retention", "pool_liquidity", "execution"]);
  });

  it("bounds observations", () => {
    const big = clone(FIXTURE);
    const raw = big.raw as { sets: { quotes: unknown[] }[] };
    raw.sets[0]!.quotes = Array.from({ length: 200 }, () => raw.sets[0]!.quotes[0]);
    const b = buildReportPayload(big);
    expect(b.ok && b.payload.observations.length).toBe(MAX_OBSERVATIONS);
    expect(b.ok && b.payload.observationsTruncated).toBe(true);
  });

  it("text fallback is complete without the UI", () => {
    const t = reportText(p);
    expect(t).toContain(RUN);
    expect(t).toContain("BONK → USDC");
    // the fallback's conclusion and findings match the view's, caveat included (fixture routes do not reconcile)
    expect(t).toContain(`**Conclusion:** ${p.analysis.conclusion.text}`);
    expect(t).toContain("but the underlying route comparison remains unreconciled");
    for (const f of p.analysis.findings) expect(t).toContain(f.text);
    expect(t).toContain("jupiterz @ $1,000: median LOO +6.67 bps (n=1)");
    expect(t).toMatch(/exit_ladder: /);
    expect(t).toContain("USDC (EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v)"); // verified label beside the full mint
    const res = reportToolResult({ ok: true, tool: "get_research_report", runId: RUN, data: p });
    expect(res.structuredContent).toBe(p);
    expect(res.content).toEqual([{ type: "text", text: t }]);
    expect(reportToolResult({ ok: false, tool: "get_research_report", code: "not_found", error: "run not found" })).toMatchObject({ isError: true });
  });
});

describe("ui:// resource", () => {
  it("is one self-contained document: inline script, no external script, style, frame or network URL", () => {
    expect(REPORT_UI_HTML.startsWith("<!doctype html>")).toBe(true);
    expect(REPORT_UI_HTML).toMatch(/<script>/);
    expect(REPORT_UI_HTML).not.toMatch(/<script[^>]+src=/i);
    expect(REPORT_UI_HTML).not.toMatch(/<link[^>]+href=/i);
    expect(REPORT_UI_HTML).not.toMatch(/<iframe/i);
    expect(REPORT_UI_HTML).not.toMatch(/window\.openai/);
    expect(REPORT_UI_HTML.match(/<\/script>/g)).toHaveLength(1);
  });

  it("generated module is up to date with web/mcp-app (app:check)", async () => {
    const built = await buildReportUi();
    expect(built.sha256).toBe(REPORT_UI_SHA256);
    expect(built.html).toBe(REPORT_UI_HTML);
  });
});

/* ---------------- protocol: official SDK client against the real /mcp handler ---------------- */

function verifierFor(subject: string, capabilities = "longtail.read"): PrincipalVerifier {
  return { verify: async (req) => (req.headers.get("authorization") === "Bearer test" ? { subject, capabilities } : null) };
}

async function connect(subject: string, capabilities?: string, records: JournalRecord[] = [FIXTURE]) {
  const w = world(records);
  const execute = async (c: StateCall) => w.provider.call({ id: c.principal.id, capabilities: c.principal.capabilities as Principal["capabilities"], transport: "http" }, c.tool, c.args);
  const env = { AUTH0_DOMAIN: "https://tenant.example/", AUTH0_AUDIENCE: "https://radar.example/mcp" };
  const transport = new StreamableHTTPClientTransport(new URL("https://radar.example/mcp"), {
    requestInit: { headers: { authorization: "Bearer test" } },
    fetch: (async (url: string | URL, init?: RequestInit) => handleMcp(new Request(url, init), env, { verifier: verifierFor(subject, capabilities), execute })) as typeof fetch,
  });
  const client = new Client({ name: "longtail-test-host", version: "1.0.0" }, { capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: [RESOURCE_MIME_TYPE] } } } as never });
  await client.connect(transport);
  return { client, w };
}

describe("MCP protocol (SDK client → /mcp)", () => {
  it("tools/list exposes the report tool with its ui:// resource; resources/read returns the actual UI", async () => {
    const { client } = await connect("auth0|fixture-alice");
    const tools = await client.listTools();
    const t = tools.tools.find((x) => x.name === "get_research_report")!;
    expect(t).toBeTruthy();
    expect(t._meta).toMatchObject({ ui: { resourceUri: REPORT_UI_URI } });
    expect(t.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false });
    const list = await client.listResources();
    expect(list.resources.map((r) => r.uri)).toEqual([REPORT_UI_URI]);
    const res = await client.readResource({ uri: REPORT_UI_URI });
    expect(res.contents).toHaveLength(1);
    expect(res.contents[0]).toMatchObject({ uri: REPORT_UI_URI, mimeType: "text/html;profile=mcp-app", text: REPORT_UI_HTML });
    expect(res.contents[0]!._meta).toEqual({ ui: { csp: { connectDomains: [], resourceDomains: [], frameDomains: [] }, prefersBorder: true } });
    await client.close();
  });

  it("tools/call returns structuredContent and a text fallback for the caller's run", async () => {
    const { client, w } = await connect("auth0|fixture-alice");
    const r = await client.callTool({ name: "get_research_report", arguments: { runId: RUN } });
    expect(r.isError).toBeFalsy();
    expect(isReportPayload(r.structuredContent)).toBe(true);
    expect((r.content as { type: string; text: string }[])[0]!.text).toContain(`run ${RUN}`);
    expect(w.upstream).toEqual({ cg: 0, quotes: 0 });
    expect(w.reserve).not.toHaveBeenCalled();
    // read-only drill-down through the existing tools
    const comp = await client.callTool({ name: "inspect_route_composition", arguments: { runId: RUN, setId: "s1000-1" } });
    expect(JSON.parse((comp.content as { text: string }[])[0]!.text)).toMatchObject({ ok: true, data: { composition: expect.any(Array) } });
    await client.close();
  });

  it("another user cannot read the report; a user without longtail.read is refused", async () => {
    const { client } = await connect("auth0|bob");
    const r = await client.callTool({ name: "get_research_report", arguments: { runId: RUN } });
    expect(r.isError).toBe(true);
    expect(JSON.parse((r.content as { text: string }[])[0]!.text)).toMatchObject({ ok: false, code: "not_found" });
    expect(r.structuredContent).toBeUndefined();
    await client.close();
    const res = await handleMcp(new Request("https://radar.example/mcp", { method: "POST", headers: { authorization: "Bearer test", "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }), { AUTH0_DOMAIN: "x", AUTH0_AUDIENCE: "y" }, { verifier: verifierFor("auth0|carol", "longtail.routing_probe"), execute: async () => ({ ok: false, tool: "x", code: "internal", error: "unreachable" }) });
    const body = JSON.parse(await res.text());
    expect(body.result.tools.map((t: { name: string }) => t.name)).not.toContain("get_research_report");
  });
});
