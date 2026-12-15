// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "../web/App.tsx";
import { setFetcher } from "../web/api.ts";
import { usd } from "../web/format.ts";
import { ResearchView } from "../web/pages/ResearchPage.tsx";
import { TokenView } from "../web/pages/TokenPage.tsx";
import { BONK } from "./helpers/fixtures.ts";
import { radarReport, researchReport, tokenReport, tokenReportMissing, tokenReportScreening } from "./helpers/uiFixtures.ts";

type Reply = { status?: number; body: unknown } | Error;
let calls: string[] = [];
function mockApi(route: (path: string) => Reply | Promise<Reply>) {
  calls = [];
  setFetcher(async (input) => {
    calls.push(input);
    const r = await route(input);
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
  });
}
const go = (path: string) => window.history.pushState({}, "", path);

beforeEach(() => go("/"));
afterEach(() => cleanup());

describe("Radar page", () => {
  it("renders candidates from GET /api/radar (1)", async () => {
    const radar = await radarReport();
    mockApi(() => ({ body: radar }));
    render(<App />);
    const rows = await screen.findAllByRole("row", { name: /.+/ }).then(() => document.querySelectorAll("tr[data-mint]"));
    expect(rows.length).toBe(radar.candidates.length);
    expect(calls).toEqual(["/api/radar"]);
    const first = radar.candidates[0]!;
    const row = document.querySelector(`tr[data-mint="${first.mint}"]`) as HTMLElement;
    if (first.symbol) expect(within(row).getByText(first.symbol)).toBeTruthy();
    if (first.totalReserveUsd.value !== null) expect(row.textContent).toContain(usd(first.totalReserveUsd.value));
  });

  it("sorts only through the backend's sort/order parameters (2)", async () => {
    const radar = await radarReport();
    mockApi(() => ({ body: radar }));
    render(<App />);
    await waitFor(() => expect(document.querySelectorAll("tr[data-mint]").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByText("Reported TVL"));
    await waitFor(() => expect(calls.at(-1)).toBe("/api/radar?sort=tvl&order=desc"));
    fireEvent.click(screen.getByText("Reported TVL"));
    await waitFor(() => expect(calls.at(-1)).toBe("/api/radar?sort=tvl&order=asc"));
    fireEvent.click(screen.getByText("Top-1 TVL share"));
    await waitFor(() => expect(calls.at(-1)).toBe("/api/radar?sort=top1TvlShare&order=desc"));
    // Every request used a field the backend advertises; no filter params exist.
    for (const c of calls) {
      const u = new URL(c, "http://x");
      expect([...u.searchParams.keys()].every((k) => k === "sort" || k === "order")).toBe(true);
      const s = u.searchParams.get("sort");
      if (s) expect(radar.sortableFields).toContain(s);
    }
    // Price and pool count are not backend sort fields, so clicking them requests nothing.
    const n = calls.length;
    fireEvent.click(screen.getByText("Price"));
    expect(calls.length).toBe(n);
  });

  it("navigates to the token page when a row is clicked (3)", async () => {
    const radar = await radarReport();
    const token = await tokenReport();
    mockApi((p) => (p.startsWith("/api/radar") ? { body: radar } : { body: token }));
    render(<App />);
    await waitFor(() => expect(document.querySelectorAll("tr[data-mint]").length).toBeGreaterThan(0));
    const mint = radar.candidates[0]!.mint;
    fireEvent.click(document.querySelector(`tr[data-mint="${mint}"]`)!);
    expect(window.location.pathname).toBe(`/token/${mint}`);
    await screen.findByText("Token overview");
    expect(calls.at(-1)).toBe(`/api/token/${mint}`);
  });

  it("shows an error state with retry when the radar API fails", async () => {
    mockApi(() => ({ status: 502, body: { error: "upstream unavailable" } }));
    render(<App />);
    expect(await screen.findByText(/upstream unavailable/)).toBeTruthy();
  });
});

describe("Token page", () => {
  it("shows unavailable values as missing, never as zero (4)", async () => {
    const r = await tokenReportMissing();
    render(<TokenView r={r} />);
    expect(r.token).toBeNull();
    const overview = screen.getByText("Token overview").closest("section")!;
    expect(within(overview).queryByText("$0")).toBeNull();
    expect(within(overview).queryByText("$0.00")).toBeNull();
    expect(overview.querySelectorAll(".missing").length).toBeGreaterThanOrEqual(3);
    // Upstream failures are listed under Data quality.
    const dq = screen.getByText("Data quality").closest("section")!;
    expect(dq.textContent).toMatch(/429/);
  });

  it("labels a screening-only ladder as not measured, with no ladder table (5)", async () => {
    const r = await tokenReportScreening();
    expect(r.exitLadder?.mode).toBe("screening_only");
    render(<TokenView r={r} />);
    const exit = screen.getByText("Exit liquidity").closest("section")!;
    expect(within(exit).getByText("screening only")).toBeTruthy();
    expect(exit.textContent).toMatch(/not measured/);
    expect(exit.querySelector(".tbl-ladder")).toBeNull();
  });

  it("renders a quoted ladder with router classification", async () => {
    const r = await tokenReport();
    expect(r.exitLadder?.mode).toBe("quoted");
    render(<TokenView r={r} />);
    const exit = screen.getByText("Exit liquidity").closest("section")!;
    expect(exit.querySelectorAll(".tbl-ladder tbody tr").length).toBe(r.exitLadder!.rungs.length);
  });
});

describe("Research page", () => {
  it("never calls the research API on load or navigation; only on the button (6)", async () => {
    const token = await tokenReport();
    const rep = await researchReport("complete");
    mockApi((p) => (p.startsWith("/api/research") ? { body: rep } : { body: token }));
    go(`/token/${BONK}/research`);
    render(<App />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(calls.filter((c) => c.startsWith("/api/research"))).toEqual([]);
    // Navigating away and back still does not trigger it.
    fireEvent.click(screen.getByText("Analysis"));
    await screen.findByText("Token overview");
    fireEvent.click(screen.getAllByText(/Research/).find((e) => e.tagName === "A" && e.closest("nav"))!);
    await screen.findByText("Generate research report");
    expect(calls.filter((c) => c.startsWith("/api/research"))).toEqual([]);
    fireEvent.click(screen.getByText("Generate research report"));
    await screen.findByText("1. Executive Summary");
    expect(calls.filter((c) => c.startsWith("/api/research"))).toEqual([`/api/research?mint=${BONK}`]);
  });

  it("renders every section, fact references and metadata for a complete report (7)", async () => {
    const r = await researchReport("complete");
    render(<ResearchView r={r} />);
    for (const t of ["1. Executive Summary", "2. Liquidity Structure", "3. Trading Activity", "4. Risk & Data Quality", "5. Research Conclusion", "Uncertainties", "Further data needed", "Fact sheet", "Data quality", "Sources", "Limitations"])
      expect(screen.getByText(t)).toBeTruthy();
    expect(screen.getByText("MiniMax-M2.7")).toBeTruthy();
    expect(screen.getByText(r.disclaimer)).toBeTruthy();
    const ref = r.interpretation!.liquidityStructure[0]!.factIds[0]!;
    const chip = screen.getAllByText(ref).find((e) => e.classList.contains("fact-ref"))!;
    fireEvent.click(chip);
    expect(document.getElementById(`fact-${ref}`)!.className).toContain("hl");
    expect(document.querySelectorAll("tr[data-fact]").length).toBe(r.facts.length);
  });

  it("renders deterministic facts and the reason when status is facts_only (8)", async () => {
    const r = await researchReport("facts_only");
    render(<ResearchView r={r} />);
    expect(document.querySelector('[data-status="facts_only"]')).toBeTruthy();
    expect(screen.queryByText("1. Executive Summary")).toBeNull();
    expect(screen.getAllByText(/number 123 is not supported/).length).toBeGreaterThan(0);
    expect(document.querySelectorAll("tr[data-fact]").length).toBe(r.facts.length);
    for (const f of r.facts) if (f.value !== null) expect(document.getElementById(`fact-${f.id}`)!.textContent).toContain(f.display);
  });

  it("shows a research API failure without retrying (9)", async () => {
    mockApi(() => ({ status: 502, body: { error: "MiniMax unavailable" } }));
    go(`/token/${BONK}/research`);
    render(<App />);
    fireEvent.click(await screen.findByText("Generate research report"));
    expect(await screen.findByText(/MiniMax unavailable/)).toBeTruthy();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(calls.filter((c) => c.startsWith("/api/research")).length).toBe(1);
  });

  it("handles no_candidate", async () => {
    const r = await researchReport("no_candidate");
    render(<ResearchView r={r} />);
    expect(screen.getByText(/nothing to analyse/)).toBeTruthy();
  });
});

describe("Research page wording (PR #6 review)", () => {
  it("shows no Cancel button while loading, states cancellation limits and the LLM call budget", async () => {
    let release!: () => void;
    const rep = await researchReport("complete");
    mockApi((p) => (p.startsWith("/api/research") ? new Promise((res) => (release = () => res({ body: rep }))) : { body: {} }));
    go(`/token/${BONK}/research`);
    render(<App />);
    expect(await screen.findByText(/One research run, with up to two LLM calls if the initial output fails validation/)).toBeTruthy();
    expect(screen.queryByText(/one LLM request/i)).toBeNull();
    expect(calls).toEqual([]);
    fireEvent.click(screen.getByText("Generate research report"));
    await screen.findByText(/Generating/);
    expect(screen.queryByRole("button", { name: /cancel/i })).toBeNull();
    expect(screen.getByText(/does not guarantee that server-side processing or provider charges stop/)).toBeTruthy();
    await act(async () => release());
    await screen.findByText("1. Executive Summary");
  });

  it("facts_only message does not claim the facts are verified", async () => {
    render(<ResearchView r={await researchReport("facts_only")} />);
    const banner = document.querySelector('[data-status="facts_only"]')!;
    expect(banner.textContent).toContain("The source-reported facts and derived values remain available below. Review their evidence levels, provenance and caveats.");
    expect(banner.textContent).not.toMatch(/still valid/);
  });
});

describe("No invented values (10)", () => {
  /** Every dollar figure the UI shows must be the display of a number present in the API payload. */
  function numbersIn(obj: unknown, out: number[] = []): number[] {
    if (typeof obj === "number" && Number.isFinite(obj)) out.push(obj);
    else if (typeof obj === "string" && /^-?\d+(\.\d+)?$/.test(obj)) out.push(Number(obj));
    else if (obj && typeof obj === "object") for (const v of Object.values(obj)) numbersIn(v, out);
    return out;
  }
  it("every USD amount on the token page formats a value from the payload", async () => {
    const r = await tokenReport();
    const { container } = render(<TokenView r={r} />);
    const allowed = new Set(numbersIn(r).map((n) => usd(n)));
    const leaves = [...container.querySelectorAll("*")].filter((e) => e.children.length === 0).map((e) => e.textContent ?? "");
    const shown = leaves.flatMap((t) => t.match(/\$[\d.,]*\d[KMB]?/g) ?? []);
    expect(shown.length).toBeGreaterThan(0);
    for (const s of shown) expect(allowed.has(s), s).toBe(true);
  });
  it("radar never renders zero for unavailable metrics", async () => {
    const radar = await radarReport();
    const c = radar.candidates[0]!;
    radar.candidates = [{ ...c, totalReserveUsd: { ...c.totalReserveUsd, value: null, level: "unresolved" }, volumeUsdH24: { ...c.volumeUsdH24, value: null, level: "unresolved" }, concentration: null, turnoverH24: null }];
    mockApi(() => ({ body: radar }));
    render(<App />);
    await waitFor(() => expect(document.querySelector("tr[data-mint]")).toBeTruthy());
    const row = document.querySelector("tr[data-mint]")!;
    expect(row.textContent).not.toMatch(/\$0(\.0+)?(?![\d.])|(?<![\d.])0(\.0+)?%/);
    expect(row.querySelectorAll(".missing").length).toBeGreaterThanOrEqual(5);
  });
});
