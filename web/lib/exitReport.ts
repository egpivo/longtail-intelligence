/**
 * Host-independent exit-routing report renderer.
 *
 * Input: a RoutingReport exactly as the server produced it (run_router_loo `data.report`,
 * get_research_evidence `result`, or `probe:routing` report.json). Output: a terminal
 * Markdown summary, a standalone HTML report with inline SVG charts, and an evidence JSON.
 *
 * Rules:
 * - Never computes a new metric. Every number shown is a field of the input, only formatted.
 *   (Sorting, counting rows and picking the largest |LOO| for a headline are selection, not metrics.)
 * - Missing values render as "n/a", never 0; sizes are never interpolated.
 * - All input text is HTML-escaped; the HTML has no scripts and no external resources.
 *
 * Pure TypeScript (no DOM, no JSX): used by the web app and by scripts/render-report.ts.
 */
import type { RoutingReport } from "../../src/routing/report.ts";

export type { RoutingReport };

/* ---------------- input ---------------- */

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const isNum = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const isNumOrNull = (x: unknown) => x === null || isNum(x);
const isStr = (x: unknown): x is string => typeof x === "string";
const isStrArr = (x: unknown) => Array.isArray(x) && x.every(isStr);
const looksLikeReport = (x: unknown) => isObj(x) && "dependency" in x && "fallback" in x && "sets" in x && "evidence" in x && "config" in x && "pair" in x;

/**
 * Runtime shape check of a RoutingReport (only the fields the renderer reads). Returns a list of
 * problems; empty means the report can be rendered. Values are checked for type, never re-derived.
 */
export function validateRoutingReport(x: unknown): string[] {
  const e: string[] = [];
  if (!isObj(x)) return ["report is not an object"];
  if (!isStr(x.harness)) e.push("harness must be a string");
  if (!isStr(x.generatedAt)) e.push("generatedAt must be a string");
  const pair = x.pair;
  if (!isObj(pair) || !isStr(pair.inputMint) || !isStr(pair.outputMint) || !pair.inputMint || !pair.outputMint) e.push("pair.inputMint and pair.outputMint must be non-empty strings");
  const c = x.config;
  if (!isObj(c)) e.push("config must be an object");
  else {
    if (!isStrArr(c.routers)) e.push("config.routers must be a string array");
    if (!Array.isArray(c.sizesUsd) || !c.sizesUsd.every((v) => isNum(v) && v > 0)) e.push("config.sizesUsd must be an array of positive numbers");
    for (const k of ["seed", "maxDriftBps", "maxBracketSpanMs"]) if (!isNum(c[k])) e.push(`config.${k} must be a number`);
  }
  const sets = x.sets;
  if (!isObj(sets) || !isNum(sets.attempted) || !isNum(sets.stable) || !Array.isArray(sets.unstable)) e.push("sets must have numeric attempted/stable and an unstable array");
  else if (!sets.unstable.every((u) => isObj(u) && isStr(u.setId) && isStrArr(u.reasons))) e.push("sets.unstable entries need setId and reasons[]");
  if (!Array.isArray(x.dependency)) e.push("dependency must be an array");
  else x.dependency.forEach((d, i) => {
    if (!isObj(d) || !isStr(d.router) || !isNum(d.sizeUsd) || !isNum(d.n) || !isNumOrNull(d.medianLooBps) || !Array.isArray(d.values)) e.push(`dependency/${i} is malformed`);
  });
  if (!Array.isArray(x.fallback)) e.push("fallback must be an array");
  else x.fallback.forEach((f, i) => {
    if (!isObj(f) || !isStr(f.router) || !isNum(f.sizeUsd) || !isNum(f.n) || !isNumOrNull(f.medianFallbackRatio) || !isStrArr(f.fallbackRouters)) e.push(`fallback/${i} is malformed`);
  });
  if (!Array.isArray(x.composition)) e.push("composition must be an array");
  else x.composition.forEach((q, i) => {
    if (!isObj(q) || !isStr(q.setId) || !isStr(q.arm) || !(q.selectedRouter === null || isStr(q.selectedRouter)) || !isStr(q.routerClass) || !isStrArr(q.venues) || !isStrArr(q.intermediateMints)) e.push(`composition/${i} is malformed`);
  });
  const ev = x.evidence;
  if (!isObj(ev)) e.push("evidence must be an object");
  else {
    if (!isStrArr(ev.apiModes)) e.push("evidence.apiModes must be a string array");
    if (!isStrArr(ev.issues)) e.push("evidence.issues must be a string array");
    if (!isStrArr(ev.limitations)) e.push("evidence.limitations must be a string array");
    for (const k of ["seed", "requestsIssued", "requestBudget"]) if (!isNum(ev[k])) e.push(`evidence.${k} must be a number`);
    const rp = ev.referencePrice;
    if (!isObj(rp) || !isNumOrNull(rp.priceUsd) || !isStr(rp.observedAt)) e.push("evidence.referencePrice needs priceUsd and observedAt");
  }
  return e.slice(0, 8);
}

/** Finds a report in a RoutingReport, an MCP run result ({ report }/{ data }) or a journal record ({ result }), and validates it. */
export function parseRoutingReport(input: unknown): { report: RoutingReport } | { error: string } {
  const find = (x: unknown, depth: number): unknown => {
    if (looksLikeReport(x)) return x;
    if (!isObj(x) || depth > 3) return null;
    for (const k of ["report", "result", "data"]) {
      const f = find(x[k], depth + 1);
      if (f) return f;
    }
    return null;
  };
  const cand = find(input, 0);
  if (!cand) return { error: "No RoutingReport found. Expected run_router_loo output, a get_research_evidence record or a probe report.json." };
  const problems = validateRoutingReport(cand);
  return problems.length ? { error: `The RoutingReport is malformed: ${problems.join("; ")}.` } : { report: cand as RoutingReport };
}

/** Returns a validated RoutingReport, or null if none is found or it is malformed. */
export function extractRoutingReport(input: unknown): RoutingReport | null {
  const r = parseRoutingReport(input);
  return "report" in r ? r.report : null;
}

/* ---------------- formatting (display only) ---------------- */

const fin = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
export const NA = "n/a";
/**
 * One threshold for "no measurable change", used by formatting, findings, conclusion and chart colour.
 * Values with |LOO| below it print as 0.00 bps at two decimals, so the displayed text matches it.
 */
export const FLAT_LOO_BPS = 0.005;
export const isFlatLoo = (v: number) => Math.abs(v) < FLAT_LOO_BPS;
export const fmtBps = (v: number | null | undefined) => (fin(v) ? (isFlatLoo(v) ? "0.00 bps" : `${v > 0 ? "+" : ""}${v.toFixed(2)} bps`) : NA);
/** Display label for the output asset: a caller-supplied symbol, else the abbreviated mint. Never assumed. */
export const assetLabel = (mint: string, symbol?: string | null) => (symbol && symbol.trim() ? symbol.trim() : shortMint(mint));
export const fmtRatio = (v: number | null | undefined) => (fin(v) ? v.toFixed(4) : NA);
export const fmtUsd = (v: number | null | undefined) => (fin(v) ? `$${v.toLocaleString("en-US", { maximumFractionDigits: v >= 1 ? 0 : 10 })}` : NA);
export const fmtPrice = (v: number | null | undefined) => (fin(v) ? `$${Number(v.toPrecision(4))}` : NA);
export const shortMint = (m: string) => (m.length > 12 ? `${m.slice(0, 4)}…${m.slice(-4)}` : m);

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ESC[c]!);

/* ---------------- view model ---------------- */

export interface LooCell {
  router: string;
  sizeUsd: number;
  n: number;
  medianLooBps: number | null;
  medianFallbackRatio: number | null;
  fallbackRouters: string[];
}

export interface Finding {
  /** pos: no measurable dependence · dep: removing the router worsens the quote (LOO > 0) · neg: removing it improves the quote (LOO < 0) · warn: evidence gap · unknown: not measured. */
  tone: "pos" | "dep" | "neg" | "warn" | "unknown";
  text: string;
  /** JSON-pointer-like references into the input report. */
  refs: string[];
}

export interface ExitReportModel {
  inputMint: string;
  outputMint: string;
  /** Output asset label: supplied symbol or abbreviated outputMint. */
  outputLabel: string;
  generatedAt: string;
  harness: string;
  sizes: number[];
  routers: string[];
  cells: LooCell[];
  stableSets: number;
  attemptedSets: number;
  unstable: { setId: string; reasons: string[] }[];
  requestsIssued: number;
  requestBudget: number;
  referencePriceUsd: number | null;
  referenceObservedAt: string | null;
  apiModes: string[];
  composition: RoutingReport["composition"];
  issues: string[];
  limitations: string[];
  conclusion: { tone: Finding["tone"]; text: string };
  findings: Finding[];
}

/** Tone of a measured LOO value; adverse (negative) and dependent (positive) never share a tone. */
export const looTone = (v: number): Finding["tone"] => (isFlatLoo(v) ? "pos" : v > 0 ? "dep" : "neg");

export function buildModel(r: RoutingReport, opts: { outputSymbol?: string | null; unreconciled?: boolean } = {}): ExitReportModel {
  const sizes = [...r.config.sizesUsd].sort((a, b) => a - b);
  const routers = [...r.config.routers];
  const cells: LooCell[] = routers.flatMap((router) =>
    sizes.map((sizeUsd) => {
      const d = r.dependency.find((x) => x.router === router && x.sizeUsd === sizeUsd);
      const f = r.fallback.find((x) => x.router === router && x.sizeUsd === sizeUsd);
      return { router, sizeUsd, n: d?.n ?? 0, medianLooBps: d?.medianLooBps ?? null, medianFallbackRatio: f?.medianFallbackRatio ?? null, fallbackRouters: f?.fallbackRouters ?? [] };
    }),
  );
  const measured = cells.filter((c) => c.n > 0 && fin(c.medianLooBps));
  const findings: Finding[] = [];

  // Headline: the largest observed quote change (selection, not a new metric). Wording states the
  // observed change only; it does not attribute it to liquidity, fees or execution quality.
  const caveat = opts.unreconciled ? ", but the underlying route comparison remains unreconciled" : "";
  const top = [...measured].sort((a, b) => Math.abs(b.medianLooBps!) - Math.abs(a.medianLooBps!))[0];
  if (top) {
    const i = r.dependency.findIndex((x) => x.router === top.router && x.sizeUsd === top.sizeUsd);
    const v = top.medianLooBps!;
    const effect = isFlatLoo(v)
      ? "left the best quote unchanged"
      : v > 0
        ? `lowered the quoted output (LOO ${fmtBps(v)})`
        : `raised the quoted output (LOO ${fmtBps(v)})`;
    findings.push({
      tone: looTone(v),
      text: `Largest observed quote change: ${top.router} exclusion at ${fmtUsd(top.sizeUsd)} ${effect}${caveat}; median of n=${top.n}; fallback ratio ${fmtRatio(top.medianFallbackRatio)} via ${top.fallbackRouters.join(", ") || NA}.`,
      refs: [`/dependency/${i}`, `/fallback/${r.fallback.findIndex((x) => x.router === top.router && x.sizeUsd === top.sizeUsd)}`],
    });
  }
  const adverse = measured.filter((c) => c !== top && !isFlatLoo(c.medianLooBps!) && c.medianLooBps! < 0);
  if (adverse.length) {
    findings.push({
      tone: "neg",
      text: `Negative LOO (quoted output higher with the router excluded): ${adverse.map((c) => `${c.router} @ ${fmtUsd(c.sizeUsd)} ${fmtBps(c.medianLooBps)}`).join(", ")}.`,
      refs: adverse.map((c) => `/dependency/${r.dependency.findIndex((x) => x.router === c.router && x.sizeUsd === c.sizeUsd)}`),
    });
  }
  const flat = measured.filter((c) => isFlatLoo(c.medianLooBps!));
  if (flat.length) {
    findings.push({
      tone: "pos",
      text: `No measurable quote change (|LOO| < ${FLAT_LOO_BPS} bps) when excluding: ${flat.map((c) => `${c.router} @ ${fmtUsd(c.sizeUsd)}`).join(", ")}.`,
      refs: flat.map((c) => `/dependency/${r.dependency.findIndex((x) => x.router === c.router && x.sizeUsd === c.sizeUsd)}`),
    });
  }
  const unmeasuredSizes = sizes.filter((s) => !measured.some((c) => c.sizeUsd === s));
  if (unmeasuredSizes.length) {
    findings.push({
      tone: "warn",
      text: `Not measured at ${unmeasuredSizes.map(fmtUsd).join(", ")}: no stable matched set at that size (see Evidence quality). No value is shown or interpolated.`,
      refs: ["/sets/unstable"],
    });
  }
  if (measured.length && measured.every((c) => c.n < 3)) {
    findings.push({ tone: "warn", text: `Every measured cell rests on n=${Math.max(...measured.map((c) => c.n))} observation(s) or fewer: medians are point observations without dispersion or intervals.`, refs: ["/dependency"] });
  }

  let conclusion: ExitReportModel["conclusion"];
  if (!measured.length) conclusion = { tone: "unknown", text: "Router leave-one-out was not measured: no matched set passed the stability checks. No conclusion is drawn." };
  else if (isFlatLoo(top!.medianLooBps!)) conclusion = { tone: "pos", text: `At the measured size(s), no router exclusion produced a measurable quote change (|LOO| < ${FLAT_LOO_BPS} bps)${caveat}. Quote stage only.` };
  else if (top!.medianLooBps! > 0) conclusion = { tone: "dep", text: `At ${fmtUsd(top!.sizeUsd)}, ${top!.router} exclusion produces the largest observed quote change (LOO ${fmtBps(top!.medianLooBps)}, n=${top!.n})${caveat}. Quote stage only; not executed.` };
  else conclusion = { tone: "neg", text: `At ${fmtUsd(top!.sizeUsd)}, ${top!.router} exclusion produces the largest observed quote change, with a higher quoted output when excluded (LOO ${fmtBps(top!.medianLooBps)}, n=${top!.n})${caveat}. Quote stage only; not executed.` };
  return {
    inputMint: r.pair.inputMint,
    outputLabel: assetLabel(r.pair.outputMint, opts.outputSymbol),
    outputMint: r.pair.outputMint,
    generatedAt: r.generatedAt,
    harness: r.harness,
    sizes,
    routers,
    cells,
    stableSets: r.sets.stable,
    attemptedSets: r.sets.attempted,
    unstable: r.sets.unstable,
    requestsIssued: r.evidence.requestsIssued,
    requestBudget: r.evidence.requestBudget,
    referencePriceUsd: r.evidence.referencePrice?.priceUsd ?? null,
    referenceObservedAt: r.evidence.referencePrice?.observedAt ?? null,
    apiModes: r.evidence.apiModes,
    composition: r.composition,
    issues: r.evidence.issues,
    limitations: r.evidence.limitations,
    conclusion,
    findings,
  };
}

/* ---------------- charts (inline SVG strings) ---------------- */

const PALETTE = { dep: "#e0a83a", pos: "#3fb68b", neg: "#ef6b5e", warn: "#d9b25c", unknown: "#7d8796", axis: "#3a4352", grid: "#252c38", text: "#aab3c2", bar: "#5b8def" };

/**
 * Diverging bar chart of median LOO bps per router, grouped by size. Cells without a stable
 * measurement are drawn as an outlined "not measured" slot, never as a zero bar.
 */
export function looChartSvg(m: ExitReportModel, opts: { width?: number } = {}): string {
  const W = opts.width ?? 720;
  const rowH = 26;
  const groupGap = 14;
  const labelW = 150;
  const valueW = 120;
  const plotW = W - labelW - valueW - 20;
  const rows = m.sizes.flatMap((s) => m.routers.map((r) => m.cells.find((c) => c.router === r && c.sizeUsd === s)!));
  const H = 34 + m.sizes.length * (m.routers.length * rowH + groupGap) + 10;
  const vals = rows.filter((c) => c.n > 0 && fin(c.medianLooBps)).map((c) => Math.abs(c.medianLooBps!));
  const max = Math.max(1, ...vals); // ≥1 bp so tiny values are not blown up to full width
  const x0 = labelW + plotW / 2;
  const sx = (v: number) => (v / max) * (plotW / 2);
  const out: string[] = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Router leave-one-out: median quote change by router and size" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="11">`);
  // Two short captions, one per half, so they never overlap (each half is plotW / 2 wide).
  out.push(`<text x="${x0 - 6}" y="14" fill="${PALETTE.text}" text-anchor="end">← worse without (LOO &gt; 0)</text><text x="${x0 + 6}" y="14" fill="${PALETTE.text}">better without (LOO &lt; 0) →</text>`);
  let y = 30;
  for (const s of m.sizes) {
    out.push(`<text x="0" y="${y + 12}" fill="#e6e9ef" font-weight="600">${esc(fmtUsd(s))}</text>`);
    for (const router of m.routers) {
      const c = m.cells.find((x) => x.router === router && x.sizeUsd === s)!;
      const cy = y + rowH / 2;
      out.push(`<text x="${labelW - 8}" y="${cy + 4}" fill="${PALETTE.text}" text-anchor="end">${esc(router)}</text>`);
      out.push(`<line x1="${labelW}" x2="${labelW + plotW}" y1="${cy}" y2="${cy}" stroke="${PALETTE.grid}"/>`);
      if (c.n > 0 && fin(c.medianLooBps)) {
        // LOO > 0: the quote with all routers was better, so removing the router made it worse.
        const v = c.medianLooBps;
        const w = Math.max(1.5, sx(Math.abs(v)));
        const x = v > 0 ? x0 - w : x0;
        const color = isFlatLoo(v) ? PALETTE.unknown : v > 0 ? PALETTE.dep : PALETTE.neg;
        out.push(`<rect x="${x.toFixed(1)}" y="${cy - 7}" width="${w.toFixed(1)}" height="14" rx="2" fill="${color}"><title>${esc(`${router} @ ${fmtUsd(s)}: ${fmtBps(v)} (n=${c.n})`)}</title></rect>`);
        out.push(`<text x="${labelW + plotW + 10}" y="${cy + 4}" fill="#e6e9ef">${esc(fmtBps(v))} <tspan fill="${PALETTE.text}">n=${c.n}</tspan></text>`);
      } else {
        out.push(`<rect x="${x0 - 40}" y="${cy - 7}" width="80" height="14" rx="2" fill="none" stroke="${PALETTE.warn}" stroke-dasharray="3 2"/>`);
        out.push(`<text x="${x0}" y="${cy + 4}" fill="${PALETTE.warn}" text-anchor="middle" font-size="10">not measured</text>`);
        out.push(`<text x="${labelW + plotW + 10}" y="${cy + 4}" fill="${PALETTE.warn}">n/a</text>`);
      }
      y += rowH;
    }
    y += groupGap;
  }
  out.push(`<line x1="${x0}" x2="${x0}" y1="22" y2="${H - 6}" stroke="${PALETTE.axis}"/>`);
  out.push(`</svg>`);
  return out.join("");
}

/** Matched-set stability strip: one cell per set, stable vs rejected. */
export function stabilitySvg(m: ExitReportModel): string {
  const all = [...m.unstable.map((u) => ({ id: u.setId, ok: false, why: u.reasons.join("; ") }))];
  const stableCount = m.stableSets;
  const W = 720;
  const cells = [...Array.from({ length: stableCount }, (_, i) => ({ id: `stable ${i + 1}`, ok: true, why: "passed drift/span checks" })), ...all];
  const cw = Math.min(160, (W - 10) / Math.max(1, cells.length));
  const parts = cells.map((c, i) => `<g><rect x="${i * cw}" y="0" width="${cw - 6}" height="26" rx="3" fill="${c.ok ? PALETTE.pos : "none"}" fill-opacity="${c.ok ? 0.25 : 1}" stroke="${c.ok ? PALETTE.pos : PALETTE.warn}"/><text x="${i * cw + 8}" y="17" fill="${c.ok ? "#e6e9ef" : PALETTE.warn}">${esc(c.ok ? "stable" : `${c.id} rejected`)}</text><title>${esc(c.why)}</title></g>`);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} 30" width="100%" role="img" aria-label="Matched set stability" font-family="ui-monospace, Menlo, monospace" font-size="11">${parts.join("")}</svg>`;
}

/* ---------------- outputs ---------------- */

export function renderMarkdown(r: RoutingReport, opts: { outputSymbol?: string | null; inputSymbol?: string | null; unreconciled?: boolean } = {}): string {
  const m = buildModel(r, opts);
  const L: string[] = [];
  L.push(`## Exit routing report · ${assetLabel(m.inputMint, opts.inputSymbol)} → ${m.outputLabel}`, "");
  L.push(`**Conclusion:** ${m.conclusion.text}`, "");
  L.push(`Sizes ${m.sizes.map(fmtUsd).join(", ")} · matched sets ${m.stableSets}/${m.attemptedSets} stable · requests ${m.requestsIssued}/${m.requestBudget} · reference price ${fmtPrice(m.referencePriceUsd)} (CoinGecko, sizing only)`, "");
  L.push("**Findings**", ...m.findings.map((f) => `- ${f.text} _[${f.refs.join(", ")}]_`), "");
  L.push("| Size | Router | Median LOO | Fallback ratio | Fallback via | n |", "|---|---|---|---|---|---|");
  for (const c of m.cells) L.push(`| ${fmtUsd(c.sizeUsd)} | ${c.router} | ${c.n ? fmtBps(c.medianLooBps) : "not measured"} | ${c.n ? fmtRatio(c.medianFallbackRatio) : NA} | ${c.fallbackRouters.join(", ") || NA} | ${c.n} |`);
  L.push("");
  if (m.unstable.length) L.push(`Rejected sets: ${m.unstable.map((u) => `${u.setId} (${u.reasons.join("; ")})`).join("; ")}`, "");
  L.push("Quote stage only: no transaction was built, signed or sent. See the HTML report for methodology and limitations.");
  return L.join("\n");
}

export function evidenceJson(r: RoutingReport, meta: { source?: string } = {}): string {
  const m = buildModel(r);
  return JSON.stringify(
    {
      schema: "longtail.exit-report/v1",
      renderedAt: null, // deterministic output: the report's own generatedAt is authoritative
      source: meta.source ?? null,
      pair: r.pair,
      generatedAt: r.generatedAt,
      conclusion: m.conclusion,
      findings: m.findings,
      cells: m.cells,
      sets: r.sets,
      requests: { issued: r.evidence.requestsIssued, budget: r.evidence.requestBudget },
      referencePrice: r.evidence.referencePrice,
      limitations: r.evidence.limitations,
      report: r,
    },
    null,
    2,
  );
}

export function renderHtml(r: RoutingReport, opts: { title?: string; outputSymbol?: string | null } = {}): string {
  const m = buildModel(r, opts);
  const title = opts.title ?? `Exit routing report · ${shortMint(m.inputMint)} → ${m.outputLabel}`;
  const toneClass = (t: Finding["tone"]) => `t-${t}`;
  const compRows = m.composition
    .map((c) => `<tr><td>${esc(c.setId)}</td><td>${esc(c.arm)}</td><td>${esc(c.selectedRouter ?? NA)}</td><td>${esc(c.routerClass)}</td><td>${esc(c.venues.join(", ") || NA)}</td><td>${c.intermediateMints.map((x) => `<code title="${esc(x)}">${esc(shortMint(x))}</code>`).join(" ") || NA}</td></tr>`)
    .join("");
  const cellRows = m.cells
    .map((c) => `<tr><td>${esc(fmtUsd(c.sizeUsd))}</td><td>${esc(c.router)}</td><td class="num ${c.n ? "" : "t-warn"}">${esc(c.n ? fmtBps(c.medianLooBps) : "not measured")}</td><td class="num">${esc(c.n ? fmtRatio(c.medianFallbackRatio) : NA)}</td><td>${esc(c.fallbackRouters.join(", ") || NA)}</td><td class="num">${c.n}</td></tr>`)
    .join("");
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
<title>${esc(title)}</title>
<style>
:root{--bg:#0b0e13;--panel:#121722;--line:#232b38;--text:#e6e9ef;--muted:#8b95a7;--pos:#3fb68b;--dep:#e0a83a;--neg:#ef6b5e;--warn:#d9b25c;--unknown:#7d8796;--accent:#5b8def}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,sans-serif}
.wrap{max-width:1040px;margin:0 auto;padding:28px 24px 48px}
.eyebrow{font:600 11px/1 ui-monospace,Menlo,monospace;letter-spacing:.12em;text-transform:uppercase;color:var(--accent)}
h1{font-size:26px;margin:8px 0 4px;letter-spacing:-.01em}h2{font-size:13px;text-transform:uppercase;letter-spacing:.08em;color:var(--muted);margin:0 0 12px}
code,.mono,.num{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px}.num{text-align:right;font-variant-numeric:tabular-nums}
.meta{display:flex;flex-wrap:wrap;gap:6px 18px;color:var(--muted);font-size:12.5px;margin:10px 0 20px}.meta b{color:var(--text);font-weight:500}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:18px 20px;margin:14px 0}
.concl{border-left:3px solid var(--unknown);font-size:16px}.concl.t-pos{border-color:var(--pos)}.concl.t-neg{border-color:var(--neg)}.concl.t-warn{border-color:var(--warn)}.concl.t-dep{border-color:var(--dep)}
.find{list-style:none;padding:0;margin:0}.find li{padding:8px 0 8px 14px;border-left:2px solid var(--unknown);margin:6px 0}
.find li.t-pos{border-color:var(--pos)}.find li.t-neg{border-color:var(--neg)}.find li.t-warn{border-color:var(--warn)}.find li.t-dep{border-color:var(--dep)}.find .ref{color:var(--muted);font-size:11px;font-family:ui-monospace,Menlo,monospace}
table{width:100%;border-collapse:collapse;font-size:13px}th{text-align:left;color:var(--muted);font-weight:500;font-size:12px;border-bottom:1px solid var(--line);padding:6px 8px}td{padding:6px 8px;border-bottom:1px solid #1a2130;vertical-align:top}
.t-warn{color:var(--warn)}.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px}
.kpi{border:1px solid var(--line);border-radius:6px;padding:10px 12px}.kpi .l{font-size:11.5px;color:var(--muted)}.kpi .v{font:500 20px ui-monospace,Menlo,monospace}
.tx{overflow-x:auto;-webkit-overflow-scrolling:touch}ul.lim{margin:0;padding-left:18px;color:#c4cad6}ul.lim li{margin:3px 0}
footer{color:var(--muted);font-size:12px;margin-top:24px}
@media print{body{background:#fff;color:#111}.panel{border-color:#ccc;background:#fff}}
</style></head><body><div class="wrap">
<div class="eyebrow">LongTail · Exit routing report · quote stage</div>
<h1>${esc(shortMint(m.inputMint))} → ${esc(m.outputLabel)}</h1>
<div class="mono" style="color:var(--muted);word-break:break-all">${esc(m.inputMint)} → ${esc(m.outputMint)}</div>
<div class="meta"><span>Generated <b>${esc(m.generatedAt)}</b></span><span>Harness <b>${esc(m.harness)}</b></span><span>Requests <b>${m.requestsIssued}/${m.requestBudget}</b></span><span>API mode <b>${esc(m.apiModes.join(", ") || NA)}</b></span></div>

<div class="panel concl ${toneClass(m.conclusion.tone)}"><h2>Executive conclusion</h2>${esc(m.conclusion.text)}</div>

<div class="kpis">
<div class="kpi"><div class="l">Sizes probed</div><div class="v">${esc(m.sizes.map(fmtUsd).join(" · "))}</div></div>
<div class="kpi"><div class="l">Stable matched sets</div><div class="v">${m.stableSets} / ${m.attemptedSets}</div></div>
<div class="kpi"><div class="l">Routers excluded</div><div class="v">${m.routers.length}</div></div>
<div class="kpi"><div class="l">Reference price (sizing only)</div><div class="v">${esc(fmtPrice(m.referencePriceUsd))}</div></div>
</div>

<div class="panel"><h2>Key findings</h2><ul class="find">${m.findings.map((f) => `<li class="${toneClass(f.tone)}">${esc(f.text)} <span class="ref">${esc(f.refs.join(" "))}</span></li>`).join("") || "<li>No findings: nothing was measured.</li>"}</ul></div>

<div class="panel"><h2>Router leave-one-out · median observed quote change</h2>${looChartSvg(m)}
<p style="color:var(--muted);font-size:12px">LOO bps = 10⁴·(q_all / q_−r − 1) on stable matched sets. Positive (amber): the quoted output was lower with the router excluded. Negative (red): the quoted output was higher with it excluded. The sign describes an observed quote change, not its cause. Grey: |LOO| &lt; ${FLAT_LOO_BPS} bps, no measurable change. Dashed slots were not measured; no value is shown or interpolated.</p></div>

<div class="panel"><h2>Fallback quality</h2><div class="tx"><table><thead><tr><th>Size</th><th>Excluded router</th><th class="num">Median LOO</th><th class="num">Fallback ratio</th><th>Fallback via</th><th class="num">n</th></tr></thead><tbody>${cellRows}</tbody></table></div></div>

<div class="panel"><h2>Evidence quality</h2>${stabilitySvg(m)}
${m.unstable.length ? `<ul class="lim">${m.unstable.map((u) => `<li>${esc(u.setId)}: ${esc(u.reasons.join("; "))}</li>`).join("")}</ul>` : ""}
${m.issues.length ? `<p>Issues</p><ul class="lim">${m.issues.map((i) => `<li>${esc(i)}</li>`).join("")}</ul>` : ""}</div>

<div class="panel"><h2>Route composition (every quote)</h2><div class="tx"><table><thead><tr><th>Set</th><th>Arm</th><th>Selected router</th><th>Class</th><th>Venues</th><th>Intermediate mints</th></tr></thead><tbody>${compRows || `<tr><td colspan="6">No quotes.</td></tr>`}</tbody></table></div>
<p style="color:var(--muted);font-size:12px">Venue labels are route steps, not pools; route allocation is not pool liquidity share.</p></div>

<div class="panel"><h2>Methodology</h2><ul class="lim">
<li>Matched set per size: A1 (all routers) → each router excluded via the Jupiter V2 <code>excludeRouters</code> parameter, in seeded random order (seed ${esc(r.config.seed)}) → A2 (all routers).</li>
<li>A set is stable when |A1 − A2| drift &lt; ${esc(r.config.maxDriftBps)} bps and the bracket spans ≤ ${esc(r.config.maxBracketSpanMs)} ms; only stable sets contribute to LOO and fallback values.</li>
<li>Sizes are converted to token amounts with the CoinGecko reference price; that price is not an execution price.</li>
</ul></div>

<div class="panel"><h2>Limitations</h2><ul class="lim">${m.limitations.map((l) => `<li>${esc(l)}</li>`).join("")}</ul></div>
<footer>Rendered from the server's RoutingReport without recomputation. Not investment advice. No wallet, no signing, no transaction.</footer>
</div></body></html>`;
}
