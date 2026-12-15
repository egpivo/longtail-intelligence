// @vitest-environment jsdom
/**
 * Exit routing report renderer: renders server evidence without recomputing it, shows missing
 * cells as "not measured" (never 0), escapes all input text, and the web pages built on it.
 */
import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { FLAT_LOO_BPS, buildModel, evidenceJson, extractRoutingReport, looChartSvg, parseRoutingReport, renderHtml, renderMarkdown, type RoutingReport } from "../web/lib/exitReport.ts";
import { ReportViewer, ReportsPage } from "../web/pages/ReportsPage.tsx";
import { AgentPage } from "../web/pages/AgentPage.tsx";

/** Real quote-only probe (BONK, $100 and $1,000, 2026-12-15): the $100 set was rejected for drift. */
const REAL: RoutingReport = JSON.parse(readFileSync("test/fixtures/routing_report_bonk_20261215.json", "utf8"));
const clone = (): RoutingReport => JSON.parse(JSON.stringify(REAL));

afterEach(cleanup);

describe("input extraction", () => {
  it("accepts a RoutingReport, a run_router_loo result and a journal record", () => {
    expect(extractRoutingReport(REAL)).toBe(REAL);
    expect(extractRoutingReport({ ok: true, data: { status: "completed", report: REAL } })).toBe(REAL);
    expect(extractRoutingReport({ runId: "run_x", result: REAL })).toBe(REAL);
    expect(extractRoutingReport({ foo: 1 })).toBeNull();
    expect(extractRoutingReport(null)).toBeNull();
  });
});

describe("rendering from real evidence", () => {
  const m = buildModel(REAL);
  it("shows the unmeasured $100 size as not measured, never as a value", () => {
    const at100 = m.cells.filter((c) => c.sizeUsd === 100);
    expect(at100.every((c) => c.n === 0 && c.medianLooBps === null)).toBe(true);
    const md = renderMarkdown(REAL);
    for (const line of md.split("\n").filter((l) => l.startsWith("| $100 |"))) expect(line).toContain("not measured");
    expect(md).toMatch(/Not measured at \$100/);
    expect(renderHtml(REAL)).toContain("not measured");
  });
  it("every LOO value shown is the server's medianLooBps, only formatted", () => {
    const jz = REAL.dependency.find((d) => d.router === "jupiterz" && d.sizeUsd === 1000)!;
    expect(jz.medianLooBps!.toFixed(2)).toBe("6.67");
    expect(renderMarkdown(REAL)).toContain("+6.67 bps");
    expect(m.conclusion.text).toContain("jupiterz");
    expect(m.conclusion.text).toMatch(/Quote stage only/);
  });
  it("flags small n instead of presenting point observations as estimates", () => {
    expect(m.findings.some((f) => /n=1 observation/.test(f.text))).toBe(true);
  });
  it("findings carry references into the evidence", () => {
    for (const f of m.findings) expect(f.refs.length).toBeGreaterThan(0);
  });
  it("evidence JSON embeds the unmodified report", () => {
    const j = JSON.parse(evidenceJson(REAL));
    expect(j.schema).toBe("longtail.exit-report/v1");
    expect(j.report).toEqual(REAL);
  });
  it("HTML is standalone: no scripts, no external resources, CSP set", () => {
    const html = renderHtml(REAL);
    expect(html).not.toMatch(/<script|<link\b|src="http|href="http/i);
    expect(html).toContain("Content-Security-Policy");
    expect(html).toContain("<svg");
  });
});

describe("hostile or partial input", () => {
  it("escapes every input string", () => {
    const r = clone();
    r.composition[0]!.venues = ['<script>alert(1)</script>', '"><img src=x onerror=alert(1)>'];
    r.evidence.limitations = ["<b>x</b>"];
    const html = renderHtml(r);
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;script&gt;");
  });
  it("draws no conclusion when no set is stable", () => {
    const r = clone();
    r.sets = { attempted: 2, stable: 0, unstable: [{ setId: "s1", reasons: ["drift"] }, { setId: "s2", reasons: ["drift"] }] };
    r.dependency = r.dependency.map((d) => ({ ...d, n: 0, medianLooBps: null, values: [] }));
    r.fallback = r.fallback.map((f) => ({ ...f, n: 0, medianFallbackRatio: null, fallbackRouters: [] }));
    const mm = buildModel(r);
    expect(mm.conclusion.tone).toBe("unknown");
    expect(mm.conclusion.text).toMatch(/not measured/);
    expect(renderMarkdown(r)).not.toMatch(/\d+\.\d+ bps/);
  });
});

describe("web pages", () => {
  it("Reports viewer renders the standalone report in a sandboxed frame with downloads", () => {
    render(<ReportViewer report={REAL} name="report.json" />);
    const frame = screen.getByTitle("Exit routing report") as HTMLIFrameElement;
    expect(frame.getAttribute("sandbox")).toBe("");
    expect(frame.getAttribute("srcdoc")).toContain("Executive conclusion");
    for (const b of ["Download HTML", "Markdown", "Evidence JSON"]) expect(screen.getByText(b)).toBeTruthy();
  });
  it("Reports page rejects a file without a RoutingReport", async () => {
    render(<ReportsPage />);
    const input = screen.getByLabelText("Evidence JSON file") as HTMLInputElement;
    const file = new File([JSON.stringify({ hello: 1 })], "x.json", { type: "application/json" });
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => expect(screen.getByText(/No RoutingReport found/)).toBeTruthy());
  });
  it("Agent workspace labels proposed functionality as planned", () => {
    render(<AgentPage />);
    expect(screen.getAllByText("planned").length).toBe(4);
    expect(screen.getAllByText("live").length).toBe(7);
    expect(screen.getByText(/Web-hosted loop/)).toBeTruthy();
  });
});

describe("token workbench", () => {
  it("summary and chart never invent a value for a rung without a quote", async () => {
    const { tokenReport } = await import("./helpers/uiFixtures.ts");
    const { TokenView } = await import("../web/pages/TokenPage.tsx");
    const r = await tokenReport();
    const failed = JSON.parse(JSON.stringify(r)) as typeof r;
    const last = failed.exitLadder!.rungs.at(-1)!;
    last.level = "unresolved";
    last.value = { ...last.value, valueRetention: null, failureReason: "no route" } as typeof last.value;
    render(<TokenView r={failed} />);
    const summary = screen.getByText("Executive summary").closest("section")!;
    expect(summary.textContent).toMatch(/returned no quote/);
    expect(summary.textContent).toMatch(/not estimated/);
    const chart = screen.getByRole("img", { name: /Exit ladder/ });
    expect(chart.textContent).toContain("no quote");
    const router = screen.getByText("Router dependence").closest("section")!;
    expect(router.textContent).toMatch(/Not measured on this page/);
  });
});

describe("report corrections (PR #25 review)", () => {
  const clone = (): RoutingReport => JSON.parse(JSON.stringify(REAL));
  const OTHER = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";

  it("derives the output asset from outputMint, never hardcoded USDC", () => {
    const r = clone();
    r.pair.outputMint = OTHER;
    const md = renderMarkdown(r);
    const html = renderHtml(r);
    expect(md).toContain("→ Es9v…wNYB");
    expect(html).toContain("→ Es9v…wNYB</h1>");
    expect(html).toContain("<title>Exit routing report · DezX…B263 → Es9v…wNYB</title>");
    expect(md + html).not.toContain("USDC");
    expect(renderMarkdown(r, { outputSymbol: "USDT" })).toContain("→ USDT");
  });

  const withLoo = (v: number) => {
    const r = clone();
    for (const d of r.dependency) if (d.n > 0) d.medianLooBps = 0;
    const d = r.dependency.find((x) => x.n > 0)!;
    d.medianLooBps = v;
    d.values = [v];
    return { r, router: d.router };
  };

  it("positive LOO: largest observed quote change, lower output when excluded (dep tone, no causal claim)", () => {
    const { r, router } = withLoo(6.67);
    const m = buildModel(r);
    expect(m.conclusion.tone).toBe("dep");
    expect(m.conclusion.text).toContain(`${router} exclusion produces the largest observed quote change`);
    expect(m.conclusion.text).not.toMatch(/depend|liquidity|fee/i);
    expect(looChartSvg(m)).toContain('fill="#e0a83a"');
  });

  it("negative LOO: higher output when excluded (adverse tone, distinct from positive)", () => {
    const { r, router } = withLoo(-4.2);
    const m = buildModel(r);
    expect(m.conclusion.tone).toBe("neg");
    expect(m.conclusion.text).toContain(`${router} exclusion produces the largest observed quote change, with a higher quoted output when excluded`);
    expect(m.conclusion.text).toContain("-4.20 bps");
    expect(m.findings[0]!.tone).toBe("neg");
    expect(looChartSvg(m)).toContain('fill="#ef6b5e"');
    expect(looChartSvg(m)).not.toContain('fill="#e0a83a"');
  });

  it("uses one flat threshold everywhere and states it", () => {
    const below = FLAT_LOO_BPS * 0.9;
    const { r } = withLoo(below);
    const m = buildModel(r);
    expect(m.conclusion.tone).toBe("pos");
    expect(m.conclusion.text).toContain(`|LOO| < ${FLAT_LOO_BPS} bps`);
    expect(renderHtml(r)).toContain(`|LOO| &lt; ${FLAT_LOO_BPS} bps`);
    expect(renderHtml(r)).not.toContain("0.01 bps");
    const above = withLoo(FLAT_LOO_BPS * 1.5);
    expect(buildModel(above.r).conclusion.tone).toBe("dep");
  });

  it("rejects malformed reports with specific messages", () => {
    const bad = clone() as unknown as Record<string, any>;
    bad.pair = { inputMint: "x" };
    bad.dependency = [{ router: "metis" }];
    bad.evidence.limitations = "none";
    const res = parseRoutingReport(bad);
    expect("error" in res && res.error).toMatch(/pair\.inputMint.*dependency\/0 is malformed.*evidence\.limitations/);
    expect(extractRoutingReport(bad)).toBeNull();
    expect(extractRoutingReport({ result: REAL })).not.toBeNull();
  });

  it("Reports page shows a friendly error for a malformed report instead of crashing", async () => {
    const bad = clone() as unknown as Record<string, any>;
    bad.composition = [{ setId: 1 }];
    render(<ReportsPage />);
    const input = screen.getByLabelText("Evidence JSON file") as HTMLInputElement;
    const file = new File([JSON.stringify({ report: bad })], "bad.json", { type: "application/json" });
    Object.defineProperty(file, "text", { value: () => Promise.resolve(JSON.stringify({ report: bad })) });
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => expect(screen.getByText(/RoutingReport is malformed: composition\/0 is malformed/)).toBeTruthy());
    expect(document.querySelector("iframe")).toBeNull();
  });
});
