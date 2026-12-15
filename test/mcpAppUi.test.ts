// @vitest-environment jsdom
/**
 * MCP Apps report view: rendering from the real fixture, interactions, missing data, n=1,
 * malformed input, host-bridge fallback, and initialization through the standard ui/* bridge
 * (ext-apps App ↔ AppBridge over an in-memory transport, AppBridge backed by the real /mcp).
 */
import { readFileSync } from "node:fs";
import { App } from "@modelcontextprotocol/ext-apps";
import { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Principal } from "../src/mcp/capability.ts";
import { handleMcp } from "../src/mcp/http.ts";
import { MemoryJournal, type JournalRecord } from "../src/mcp/journal.ts";
import { reportText } from "../src/mcpApps/register.ts";
import { ResourceLimiter } from "../src/mcp/limits.ts";
import { ResearchProvider } from "../src/mcp/provider.ts";
import type { StateCall } from "../src/mcp/state.ts";
import { buildReportPayload, type ResearchReportPayload } from "../src/mcpApps/reportPayload.ts";
import { wireApp } from "../web/mcp-app/connect.ts";
import { fmtRawAmount, mountReport, NO_BRIDGE, selectionContext, type HostBridge } from "../web/mcp-app/reportApp.ts";

const FIXTURE: JournalRecord = JSON.parse(readFileSync("test/fixtures/journal_record_bonk_20261215.json", "utf8"));
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));
function payloadOf(rec: JournalRecord = FIXTURE): ResearchReportPayload {
  const r = buildReportPayload(clone(rec));
  if (!r.ok) throw new Error(r.error);
  return r.payload;
}

let root: HTMLElement;
beforeEach(() => {
  root = document.createElement("div");
  document.body.appendChild(root);
});
afterEach(() => root.remove());

const click = (sel: string) => {
  const el = root.querySelector<HTMLElement>(sel);
  if (!el) throw new Error(`no element ${sel}`);
  el.click();
};
const tab = (id: string) => click(`[data-action="section"][data-section="${id}"]`);
const text = () => root.textContent ?? "";

function fakeBridge(over: Partial<HostBridge> = {}) {
  const calls = { message: [] as string[], context: [] as string[], tools: [] as { name: string; args: unknown }[] };
  const b: HostBridge = {
    canSendMessage: true,
    canUpdateContext: true,
    canCallServerTools: true,
    sendMessage: async (t) => void calls.message.push(t),
    updateContext: async (t) => void calls.context.push(t),
    callServerTool: async (name, args) => {
      calls.tools.push({ name, args });
      return { structuredContent: { ok: true, tool: name } };
    },
    ...over,
  };
  return { b, calls };
}

describe("report view: real fixture", () => {
  it("summary: identity, chain, as-of, measured sizes, conclusion, n=1, limitations", () => {
    expect(mountReport(root, payloadOf())).toBe(true);
    const t = text();
    expect(root.querySelector("h1")!.textContent).toBe("BONK → USDC"); // verified symbols (exact mint + decimals)
    expect(t).toContain("DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263 → EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
    expect(t).toContain("Solana");
    expect(t).toContain("Report as of 2026-12-15 08:04:22 UTC");
    expect(t).toMatch(/Sizes requested\$100 · \$1,000/);
    expect(t).toMatch(/Sizes measured \(stable\)\$1,000/);
    expect(t).toMatch(/n=1 observation: a point observation with no dispersion or confidence interval/);
    expect(root.querySelector(".concl.t-dep")!.textContent).toContain("jupiterz exclusion produces the largest observed quote change (LOO +6.67 bps, n=1), but the underlying route comparison remains unreconciled");
    expect(t).toMatch(/Not measured: exit ladder\./);
    // USDC appears only as the verified label of the exact USDC mint, never as a hardcoded title
    expect(t).toContain("(symbols: verified mint list)");
  });

  it("findings expand to the evidence they cite", () => {
    mountReport(root, payloadOf());
    const d = [...root.querySelectorAll<HTMLDetailsElement>("details.finding")];
    expect(d.length).toBeGreaterThan(1);
    expect(d[0]!.open).toBe(true);
    expect(d[1]!.open).toBe(false);
    expect(d[0]!.querySelector("code")!.textContent).toBe("/report/dependency/3");
    expect(JSON.parse(d[0]!.querySelector("pre")!.textContent!)).toMatchObject({ router: "jupiterz", sizeUsd: 1000, n: 1 });
  });

  it("exit analytics: no ladder is invented; failed/unstable data stays visible", () => {
    mountReport(root, payloadOf());
    tab("exit");
    expect(text()).toContain("Exit ladder and value retention: Not measured in this run.");
    click('[data-action="size"][data-size="100"]');
    expect(root.querySelector('[data-size="100"]')!.getAttribute("aria-checked")).toBe("true");
    expect(text()).toContain("rejected");
    expect(text()).toContain("A1/A2 drift 6.81 bps ≥ 5 bps");
  });

  it("routers: $100 not measured (never zero), $1,000 LOO with its sign meaning and n", () => {
    mountReport(root, payloadOf());
    tab("routers");
    click('[data-action="size"][data-size="100"]');
    expect(root.querySelectorAll("tbody .tag.warn").length).toBeGreaterThanOrEqual(4);
    // LOO cells at $100 (the route-leg check column has its own bps tag and is excluded)
    const looRows = [...root.querySelectorAll("tr")].filter((r) => r.querySelector('[data-action="select"]'));
    expect(looRows).toHaveLength(4);
    for (const r of looRows) expect(r.textContent).not.toMatch(/0\.00 bps/);
    click('[data-action="size"][data-size="1000"]');
    const row = [...root.querySelectorAll("tr")].find((r) => r.textContent!.startsWith("jupiterz"))!;
    expect(row.querySelector(".t-dep")!.textContent).toBe("+6.67 bps");
    expect(row.textContent).toContain("n=1");
    expect(row.textContent).toContain("lower quoted output when excluded");
    const flat = [...root.querySelectorAll("tr")].find((r) => r.textContent!.startsWith("metis"))!;
    expect(flat.textContent).toContain("no measurable change");
  });

  it("negative LOO is shown as adverse, distinct from dependence", () => {
    const rec = clone(FIXTURE);
    const rep = rec.result as { dependency: { router: string; sizeUsd: number; medianLooBps: number | null; values: number[] }[] };
    const d = rep.dependency.find((x) => x.router === "jupiterz" && x.sizeUsd === 1000)!;
    d.medianLooBps = -4.2;
    d.values = [-4.2];
    mountReport(root, payloadOf(rec));
    expect(root.querySelector(".concl.t-neg")).not.toBeNull();
    tab("routers");
    const row = [...root.querySelectorAll("tr")].find((r) => r.textContent!.startsWith("jupiterz"))!;
    expect(row.querySelector(".t-neg")!.textContent).toBe("-4.20 bps");
    expect(row.textContent).toContain("higher quoted output when excluded");
    expect(row.querySelector(".t-dep")).toBeNull();
  });

  it("chart source data and router drill-down show the exact server values and observations", () => {
    mountReport(root, payloadOf());
    tab("routers");
    click('[data-action="chartdata"]');
    expect(text()).toContain("/report/dependency/3");
    expect(text()).toContain("6.666853709913"); // exact stored value, unrounded
    click('[data-action="select"][data-router="jupiterz"]');
    const drill = root.querySelector(".drill")!;
    expect(drill.textContent).toContain("/report/fallback/3");
    expect(drill.textContent).toContain("exclude jupiterz");
    expect(drill.textContent).toMatch(/\/raw\/sets\/1\/quotes\/\d/);
  });

  it("evidence explorer: observations with refs, provenance and freshness", () => {
    mountReport(root, payloadOf());
    tab("evidence");
    expect(root.querySelectorAll("tbody tr").length).toBe(6); // one stable $1,000 set: A1, 4 exclusions, A2
    expect(text()).toContain("Reference price $0.000001767");
    expect(text()).toContain("not current market data");
  });
});

describe("report view: host bridge", () => {
  it("without host features the report stays usable and offers copyable context instead", () => {
    mountReport(root, payloadOf(), NO_BRIDGE);
    tab("routers");
    click('[data-action="size"][data-size="1000"]');
    click('[data-action="select"][data-router="jupiterz"]');
    for (const a of ["ask", "context", "composition"]) expect(root.querySelector<HTMLButtonElement>(`[data-action="${a}"]`)!.disabled).toBe(true);
    expect(root.querySelector("pre.copy")!.textContent).toContain("Median LOO +6.67 bps (n=1; lower quoted output when excluded)");
    tab("evidence");
    expect(root.querySelector<HTMLButtonElement>('[data-action="evidence"]')!.disabled).toBe(true);
  });

  it("selection context carries the drill-down's source quote refs and the UNRECONCILED route status", () => {
    const p = payloadOf();
    const recIdx = (p.routeReconciliation ?? []).findIndex((r) => r.arm === "exclude:jupiterz" && r.status === "unreconciled");
    expect(recIdx).toBeGreaterThanOrEqual(0);
    const rec = p.routeReconciliation![recIdx]!;
    const size = p.observations.find((o) => o.ref === rec.ref)!.sizeUsd!;
    const ctx = selectionContext(p, "jupiterz", size);
    const drillRefs = p.observations.filter((o) => o.sizeUsd === size && (o.excludedRouter === "jupiterz" || o.arm !== "exclude")).map((o) => o.ref);
    expect(drillRefs.length).toBeGreaterThanOrEqual(3);
    for (const r of drillRefs) expect(ctx).toContain(`- ${r}: `);
    expect(ctx).toContain(`Unresolved: route breakdown UNRECONCILED for ${rec.setId} exclude:jupiterz (${rec.ref})`);
    expect(ctx).toContain(`(${(rec.diffBpsOfLegs ?? 0).toFixed(2)} bps)`);
    expect(ctx).toContain(`Reference /routeReconciliation/${recIdx}.`);
    // This fixture has no stable matched set for jupiterz at this size: the not-measured branch.
    expect(ctx).toMatch(/^Not measured: Router LOO at this size \(no stable matched set\)\. Reference \/report\/dependency\/\d+\.$/m);
    expect(ctx).not.toMatch(/^Measured: /m);
    expect(ctx).toContain("The cause is not identified");
    // No causal or capacity claims, and other routers' exclusion arms stay out.
    expect(ctx).not.toMatch(/caused by|because of|executable|liquidity depth/i);
    for (const o of p.observations.filter((o) => o.sizeUsd === size && o.arm === "exclude" && o.excludedRouter !== "jupiterz")) expect(ctx).not.toContain(`- ${o.ref}: `);
    // A reconciled or unrelated router gets no UNRECONCILED line.
    const other = p.analysis.cells.find((c) => c.sizeUsd === size && c.router !== "jupiterz")!.router;
    expect(selectionContext(p, other, size)).not.toContain("exclude:jupiterz");
  });

  it("selection context labels a measured LOO as Measured and never as Not measured", () => {
    const p = payloadOf();
    const cell = p.analysis.cells.find((c) => c.router === "jupiterz" && c.sizeUsd === 1000)!;
    expect(cell.n).toBeGreaterThan(0);
    const ctx = selectionContext(p, "jupiterz", 1000);
    expect(ctx).toMatch(/^Measured: Median LOO \+6\.67 bps \(n=1; lower quoted output when excluded\)\. Fallback ratio /m);
    expect(ctx).not.toContain("Not measured:");
    expect(ctx).toContain("Source quotes (journal raw):");
  });

  it("sends selected evidence to the conversation and model context; drill-downs use existing read-only tools", async () => {
    const { b, calls } = fakeBridge();
    const p = payloadOf();
    mountReport(root, p, b);
    tab("routers");
    click('[data-action="select"][data-router="jupiterz"]');
    expect(calls.context[0]).toBe(selectionContext(p, "jupiterz", 1000));
    click('[data-action="ask"]');
    await vi.waitFor(() => expect(calls.message).toHaveLength(1));
    expect(calls.message[0]).toContain("Median LOO +6.67 bps (n=1");
    expect(calls.message[0]).toContain("/report/dependency/3");
    await vi.waitFor(() => expect(text()).toContain("Sent to the conversation."));
    click('[data-action="composition"]');
    await vi.waitFor(() => expect(calls.tools).toHaveLength(1));
    expect(calls.tools[0]).toEqual({ name: "inspect_route_composition", args: { runId: p.runId, setId: "s1000-1" } });
    tab("evidence");
    click('[data-action="evidence"]');
    await vi.waitFor(() => expect(calls.tools[1]).toEqual({ name: "get_research_evidence", args: { runId: p.runId } }));
  });

  it("route composition shows loading, then success, right under its button", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { b } = fakeBridge({ callServerTool: async (name) => (await gate, { structuredContent: { ok: true, tool: name } }) });
    mountReport(root, payloadOf(), b);
    tab("routers");
    click('[data-action="select"][data-router="jupiterz"]');
    click('[data-action="composition"]');
    const btn = () => root.querySelector<HTMLButtonElement>('[data-action="composition"]')!;
    const status = () => root.querySelector(".drill .drill-status");
    expect(status()!.textContent).toContain("Loading route composition…");
    expect(btn().disabled).toBe(true);
    expect(btn().getAttribute("aria-busy")).toBe("true");
    release();
    await vi.waitFor(() => expect(status()!.textContent).toContain("Loaded route composition. Result below."));
    expect(btn().disabled).toBe(false);
    // the result sits inside the drill panel, right after the status line (not at the end of the page)
    expect(status()!.nextElementSibling!.id).toBe("drill-result-composition");
    expect(root.querySelector(".drill #drill-result-composition")!.textContent).toContain('"tool": "inspect_route_composition"');
  });

  it("route composition errors are reported next to the button", async () => {
    const { b } = fakeBridge({ callServerTool: () => Promise.reject(new Error("host refused")) });
    mountReport(root, payloadOf(), b);
    tab("routers");
    click('[data-action="select"][data-router="jupiterz"]');
    click('[data-action="composition"]');
    await vi.waitFor(() => expect(root.querySelector(".drill .drill-status.st-error")!.textContent).toContain("Could not load route composition"));
    expect(root.querySelector(".drill #drill-result-composition")!.textContent).toContain("host refused");
  });

  it("reports a declined message without breaking the view", async () => {
    const { b } = fakeBridge({ sendMessage: () => Promise.reject(new Error("user declined")) });
    mountReport(root, payloadOf(), b);
    tab("routers");
    click('[data-action="select"][data-router="jupiterz"]');
    click('[data-action="ask"]');
    await vi.waitFor(() => expect(text()).toContain("Could not send: user declined"));
    expect(root.querySelector("h1")).not.toBeNull();
  });
});

describe("report view: malformed and hostile input", () => {
  it("rejects non-payloads and malformed reports with a message, not a crash", () => {
    expect(mountReport(root, { hello: 1 })).toBe(false);
    expect(root.querySelector('[role="alert"]')!.textContent).toContain("not a longtail.research-report/v1 payload");
    const p = payloadOf() as unknown as { report: { pair: unknown } };
    p.report.pair = null;
    expect(mountReport(root, p)).toBe(false);
    expect(root.querySelector('[role="alert"]')!.textContent).toContain("pair.inputMint");
  });

  it("escapes report text", () => {
    const p = payloadOf();
    p.report.evidence.limitations = ['<img src=x onerror="alert(1)"><script>alert(2)</script>'];
    p.unresolved = ["<b>x</b>"];
    mountReport(root, p);
    expect(root.querySelector("img, script, b.x")).toBeNull();
    expect(text()).toContain('<img src=x onerror="alert(1)">');
  });

  it("formats raw amounts by placing the decimal point only", () => {
    expect(fmtRawAmount("4815000", 6)).toBe("4.815");
    expect(fmtRawAmount("1000000", 6)).toBe("1");
    expect(fmtRawAmount("12", 6)).toBe("0.000012");
    expect(fmtRawAmount(null, 6)).toBe("—");
    expect(fmtRawAmount("123", null)).toBe("123");
  });
});

describe("MCP Apps bridge: App ↔ AppBridge (standard ui/* protocol) with the real /mcp server", () => {
  it("initializes, receives the tool result, renders, and proxies read-only drill-down to the server", async () => {
    // Server side: the real handler + provider with the fixture in alice's journal.
    const journal = new MemoryJournal();
    journal.put(clone(FIXTURE));
    const provider = new ResearchProvider({ deps: { cg: {} as never, quoteAdapter: () => { throw new Error("no upstream"); } }, journal, limiter: new ResourceLimiter({}) });
    const execute = async (c: StateCall) => provider.call({ id: c.principal.id, capabilities: c.principal.capabilities as Principal["capabilities"], transport: "http" }, c.tool, c.args);
    const mcp = new Client({ name: "reference-host", version: "1.0.0" });
    await mcp.connect(
      new StreamableHTTPClientTransport(new URL("https://radar.example/mcp"), {
        requestInit: { headers: { authorization: "Bearer test" } },
        fetch: (async (u: string | URL, init?: RequestInit) => handleMcp(new Request(u, init), { AUTH0_DOMAIN: "x", AUTH0_AUDIENCE: "y" }, { verifier: { verify: async () => ({ subject: "auth0|fixture-alice", capabilities: "longtail.read" }) }, execute })) as typeof fetch,
      }),
    );
    const result = await mcp.callTool({ name: "get_research_report", arguments: { runId: FIXTURE.runId } });

    // Host side: AppBridge declares capabilities; the view decides from them.
    const messages: unknown[] = [];
    const bridge = new AppBridge(mcp, { name: "reference-host", version: "1.0.0" }, { serverTools: {}, message: { text: {} }, updateModelContext: { text: {} } });
    bridge.onmessage = async (params) => {
      messages.push(params);
      return {};
    };
    bridge.onupdatemodelcontext = async () => ({});
    const [hostT, appT] = InMemoryTransport.createLinkedPair();
    const initialized = new Promise<void>((r) => (bridge.oninitialized = () => r()));
    await bridge.connect(hostT);
    // jsdom has no ResizeObserver; the App uses it only for size-change notifications.
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    const app = new App({ name: "LongTail research report", version: "1.0.0" }, {});
    wireApp(app, root);
    await app.connect(appT);
    await initialized;
    expect(app.getHostCapabilities()).toMatchObject({ serverTools: {}, message: {} });

    await bridge.sendToolResult(result as never);
    await vi.waitFor(() => expect(root.querySelector("h1")?.textContent).toBe("BONK → USDC"));

    tab("routers");
    click('[data-action="select"][data-router="jupiterz"]');
    click('[data-action="ask"]');
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    expect(JSON.stringify(messages[0])).toContain("+6.67 bps (n=1");

    click('[data-action="composition"]');
    await vi.waitFor(() => expect(text()).toContain('"tool": "inspect_route_composition"'));
    expect(text()).toContain('"selectedRouter"');
    await hostT.close();
    await mcp.close();
  });
});

describe("verified asset symbols", () => {
  it("labels only exact verified mints with matching decimals; unknown mints stay abbreviated", async () => {
    const { verifiedSymbol } = await import("../web/lib/verifiedAssets.ts");
    expect(verifiedSymbol("DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", 5)).toBe("BONK");
    expect(verifiedSymbol("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", 6)).toBe("USDC");
    expect(verifiedSymbol("DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", 9)).toBeNull(); // decimals mismatch
    expect(verifiedSymbol("So11111111111111111111111111111111111111113")).toBeNull();
    expect(verifiedSymbol("toString")).toBeNull(); // no prototype lookups
  });

  it("the text fallback names the pair by symbol and keeps the full mints", () => {
    const t = reportText(payloadOf());
    expect(t).toContain("## Exit routing report · BONK → USDC");
    expect(t).toContain("BONK (DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263) → USDC (EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v)");
  });
});
