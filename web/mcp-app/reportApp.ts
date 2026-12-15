/**
 * LongTail interactive research report: the MCP Apps view (Phase 1).
 *
 * Renders a `longtail.research-report/v1` payload (structuredContent of get_research_report).
 * Host-independent: every host interaction goes through `HostBridge`, built from the host's
 * declared MCP Apps capabilities (main.ts). Without a bridge the report is fully readable;
 * only "ask in chat", "add to context" and server drill-downs are disabled.
 *
 * Integrity rules: values are copied from the payload and only formatted (shared helpers from
 * web/lib/exitReport.ts). Nothing is recomputed, interpolated or estimated; n is always shown;
 * missing, failed, unmeasured and zero values are labelled differently. All text is escaped.
 */
import type { ReportObservation, ResearchReportPayload } from "../../src/mcpApps/reportPayload.ts";
import { esc, fmtBps, fmtPrice, fmtRatio, fmtUsd, isFlatLoo, looChartSvg, looTone, parseRoutingReport, shortMint, stabilitySvg, buildModel, type LooCell } from "../lib/exitReport.ts";

export interface ToolCallOutcome {
  isError?: boolean;
  structuredContent?: unknown;
  content?: { type: string; text?: string }[];
}

/** What the host allows, from its MCP Apps capabilities. Absent features are disabled, never emulated. */
export interface HostBridge {
  canSendMessage: boolean;
  canUpdateContext: boolean;
  canCallServerTools: boolean;
  sendMessage(text: string): Promise<void>;
  updateContext(text: string): Promise<void>;
  callServerTool(name: "get_research_evidence" | "inspect_route_composition", args: Record<string, unknown>): Promise<ToolCallOutcome>;
}

export const NO_BRIDGE: HostBridge = {
  canSendMessage: false,
  canUpdateContext: false,
  canCallServerTools: false,
  sendMessage: () => Promise.reject(new Error("host does not support messages")),
  updateContext: () => Promise.reject(new Error("host does not support model context")),
  callServerTool: () => Promise.reject(new Error("host does not support server tool calls")),
};

export type Section = "summary" | "exit" | "routers" | "evidence";
const SECTIONS: { id: Section; label: string }[] = [
  { id: "summary", label: "Summary" },
  { id: "exit", label: "Exit analytics" },
  { id: "routers", label: "Routers & venues" },
  { id: "evidence", label: "Evidence" },
];

/** Read-only server drill-downs; their results are shown as returned. */
type Drill = { kind: "evidence" | "composition"; status: "loading" | "done" | "error"; text: string };

interface State {
  section: Section;
  size: number;
  selected: { router: string; sizeUsd: number } | null;
  showChartData: boolean;
  drill: Drill | null;
  notice: string | null;
}

const MAX_DRILL_CHARS = 60_000;

/* ---------------- formatting (display only) ---------------- */

/** Places the decimal point of a raw integer amount; formatting only, no arithmetic on the value. */
export function fmtRawAmount(raw: string | null, decimals: number | null): string {
  if (raw === null) return "—";
  if (!/^\d+$/.test(raw) || decimals === null || decimals < 0 || decimals > 30) return raw;
  const s = raw.padStart(decimals + 1, "0");
  const int = s.slice(0, s.length - decimals);
  const frac = decimals ? s.slice(s.length - decimals).replace(/0+$/, "") : "";
  return `${int.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${frac ? `.${frac}` : ""}`;
}

const time = (iso: string | null) => (iso ? `${iso.replace("T", " ").replace(/\.\d+Z$/, "Z").replace(/Z$/, " UTC")}` : "—");
const nTag = (n: number) => `<span class="n ${n < 3 ? "n-low" : ""}" title="number of stable observations">n=${n}</span>`;
const toneWord = (v: number) => (isFlatLoo(v) ? "no measurable change" : v > 0 ? "lower quoted output when excluded" : "higher quoted output when excluded");

/** Resolve a finding ref ("/dependency/3", "/sets/unstable") against the RoutingReport. */
export function resolveRef(p: ResearchReportPayload, ref: string): unknown {
  let cur: unknown = p.report;
  for (const part of ref.split("/").slice(1)) {
    if (cur && typeof cur === "object" && part in (cur as Record<string, unknown>)) cur = (cur as Record<string, unknown>)[part];
    else return undefined;
  }
  return cur;
}

function sizeOfSet(p: ResearchReportPayload, setId: string): number | null {
  return p.observations.find((o) => o.setId === setId)?.sizeUsd ?? null;
}

function cellFor(p: ResearchReportPayload, router: string, sizeUsd: number): LooCell | undefined {
  return p.analysis.cells.find((c) => c.router === router && c.sizeUsd === sizeUsd);
}

function depIndex(p: ResearchReportPayload, router: string, sizeUsd: number) {
  return p.report.dependency.findIndex((d) => d.router === router && d.sizeUsd === sizeUsd);
}

/** Observations behind one router cell: the baseline arms and that router's exclusion arm. */
function drillObservations(p: ResearchReportPayload, router: string, sizeUsd: number) {
  return p.observations.filter((o) => o.sizeUsd === sizeUsd && (o.excludedRouter === router || o.arm !== "exclude"));
}

/** Text for the host conversation: values copied from the payload, with references. */
export function selectionContext(p: ResearchReportPayload, router: string, sizeUsd: number): string {
  const c = cellFor(p, router, sizeUsd);
  const i = depIndex(p, router, sizeUsd);
  const obs = drillObservations(p, router, sizeUsd);
  const lines = [`LongTail report ${p.runId} (${p.pair.inputLabel} → ${p.pair.outputLabel}, quote stage only).`, `Selected: router ${router} excluded at ${fmtUsd(sizeUsd)}.`];
  if (!c || c.n === 0 || c.medianLooBps === null) lines.push(`Not measured: Router LOO at this size (no stable matched set). Reference /report/dependency/${i}.`);
  else
    lines.push(
      `Measured: Median LOO ${fmtBps(c.medianLooBps)} (n=${c.n}; ${toneWord(c.medianLooBps)}). Fallback ratio ${fmtRatio(c.medianFallbackRatio)} via ${c.fallbackRouters.join(", ") || "n/a"}.`,
      `Definition: ${p.analysis.looDefinition} Flat below ${p.analysis.flatThresholdBps} bps.`,
      `Evidence: /report/dependency/${i}, /report/fallback/${p.report.fallback.findIndex((f) => f.router === router && f.sizeUsd === sizeUsd)}.`,
    );
  if (obs.length) {
    lines.push("Source quotes (journal raw):");
    for (const o of obs)
      lines.push(`- ${o.ref}: set ${o.setId}, arm ${o.arm === "exclude" ? `exclude ${o.excludedRouter}` : o.arm}, ${o.ok ? "quoted" : `failed${o.failureReason ? ` (${o.failureReason})` : ""}`}, output ${fmtRawAmount(o.outAmountRaw, p.pair.outputDecimals)}${o.selectedRouter ? `, router ${o.selectedRouter}` : ""}.`);
  }
  const recon = (p.routeReconciliation ?? [])
    .map((r, k) => ({ r, k }))
    .filter(({ r }) => obs.some((o) => o.setId === r.setId && o.ref === r.ref) && r.status === "unreconciled");
  for (const { r, k } of recon)
    lines.push(
      `Unresolved: route breakdown UNRECONCILED for ${r.setId} ${r.arm} (${r.ref}): the route steps ending in the output token sum to ${fmtRawAmount(r.terminalLegSumRaw, p.pair.outputDecimals)}, the quote reports ${fmtRawAmount(r.reportedOutRaw, p.pair.outputDecimals)} (${(r.diffBpsOfLegs ?? 0).toFixed(2)} bps). The cause is not identified; LOO uses the reported total. Reference /routeReconciliation/${k}.`,
    );
  if (c && c.n > 0 && c.n < 3) lines.push(`Caution: n=${c.n}, a point observation without dispersion or intervals.`);
  return lines.join("\n");
}

/* ---------------- section renderers ---------------- */

function header(p: ResearchReportPayload): string {
  return `<header class="hdr">
<div class="eyebrow">LongTail · research report · Solana · quote stage</div>
<h1>${esc(p.pair.inputLabel)} → ${esc(p.pair.outputLabel)}</h1>
<div class="mono muted wrap">${esc(p.pair.inputMint)} → ${esc(p.pair.outputMint)}${p.pair.inputSymbol || p.pair.outputSymbol ? ' <span class="small">(symbols: verified mint list)</span>' : ""}</div>
<div class="meta"><span>Run <b class="mono">${esc(p.runId)}</b></span><span>Report as of <b>${esc(time(p.report.generatedAt))}</b></span><span>Status <b>${esc(p.status)}</b></span><span>Requests <b>${p.requests.issued}/${p.requests.budget ?? "n/a"}</b></span></div>
</header>`;
}

function tabs(s: State): string {
  return `<nav class="tabs" role="tablist" aria-label="Report sections">${SECTIONS.map((x) => `<button role="tab" type="button" data-action="section" data-section="${x.id}" aria-selected="${s.section === x.id}" class="tab ${s.section === x.id ? "on" : ""}">${esc(x.label)}</button>`).join("")}</nav>`;
}

function sizePicker(p: ResearchReportPayload, s: State): string {
  const sizes = [...p.report.config.sizesUsd].sort((a, b) => a - b);
  return `<div class="sizes" role="radiogroup" aria-label="Trade size">${sizes
    .map((z) => {
      const measured = p.analysis.cells.some((c) => c.sizeUsd === z && c.n > 0);
      return `<button type="button" role="radio" aria-checked="${s.size === z}" data-action="size" data-size="${z}" class="chip ${s.size === z ? "on" : ""}">${esc(fmtUsd(z))}${measured ? "" : ' <span class="tag warn">not measured</span>'}</button>`;
    })
    .join("")}</div>`;
}

/** Resolve a caveat ref: /routeReconciliation/k inside this payload; /raw/... lives in the journal record. */
function caveatRef(p: ResearchReportPayload, ref: string): unknown {
  const m = /^\/routeReconciliation\/(\d+)$/.exec(ref);
  if (m) return p.routeReconciliation?.[Number(m[1])] ?? undefined;
  return ref.startsWith("/raw/") ? `journal record (get_research_evidence with includeRaw): ${ref}` : undefined;
}

function caveatsBlock(p: ResearchReportPayload): string {
  const cs = p.evidenceCaveats ?? [];
  if (!cs.length) return "";
  return `<h2>Evidence caveats</h2>${cs
    .map((c) => `<details class="finding t-warn"><summary><span class="tag warn">${c.kind === "hypothesis" ? "HYPOTHESIS" : "UNRECONCILED"}</span> ${esc(c.text)}</summary>
<div class="refs">${c.refs.map((r) => `<div><code>${esc(r)}</code><pre>${esc(JSON.stringify(caveatRef(p, r), null, 2) ?? "not found")}</pre></div>`).join("")}</div></details>`)
    .join("")}`;
}

/** Leg-sum check for one composition row, matched by set and arm. */
function reconCell(p: ResearchReportPayload, setId: string, arm: string): string {
  const r = p.routeReconciliation?.find((x) => x.setId === setId && x.arm === arm);
  if (!r) return '<span class="muted">—</span>';
  if (r.status === "reconciled") return '<span class="tag ok">legs = total</span>';
  if (r.status === "not_checkable") return '<span class="tag unknown">not checkable</span>';
  return `<span class="tag warn" title="terminal legs ${esc(fmtRawAmount(r.terminalLegSumRaw, p.pair.outputDecimals))} vs reported ${esc(fmtRawAmount(r.reportedOutRaw, p.pair.outputDecimals))}">unreconciled ${esc((r.diffBpsOfLegs ?? 0).toFixed(2))} bps</span>`;
}

function summary(p: ResearchReportPayload): string {
  const sizes = [...p.report.config.sizesUsd].sort((a, b) => a - b);
  const measured = sizes.filter((z) => p.analysis.cells.some((c) => c.sizeUsd === z && c.n > 0));
  const maxN = Math.max(0, ...p.analysis.cells.map((c) => c.n));
  const findings = p.analysis.findings
    .map(
      (f, i) => `<details class="finding t-${f.tone}" ${i === 0 ? "open" : ""}><summary>${esc(f.text)}</summary>
<div class="refs">${f.refs.map((r) => `<div><code>/report${esc(r)}</code><pre>${esc(JSON.stringify(resolveRef(p, r), null, 2) ?? "not found")}</pre></div>`).join("")}</div></details>`,
    )
    .join("");
  return `<section aria-label="Executive summary">
<div class="concl t-${p.analysis.conclusion.tone}"><h2>Conclusion</h2><p>${esc(p.analysis.conclusion.text)}</p></div>
<div class="kpis">
<div class="kpi"><div class="l">Sizes requested</div><div class="v">${esc(sizes.map(fmtUsd).join(" · "))}</div></div>
<div class="kpi"><div class="l">Sizes measured (stable)</div><div class="v">${measured.length ? esc(measured.map(fmtUsd).join(" · ")) : "none"}</div></div>
<div class="kpi"><div class="l">Stable matched sets</div><div class="v">${p.report.sets.stable} / ${p.report.sets.attempted}</div></div>
<div class="kpi"><div class="l">Observations per cell</div><div class="v">${maxN ? `n ≤ ${maxN}` : "n/a"}</div></div>
</div>
${maxN > 0 && maxN < 3 ? `<p class="callout warn">Each measured value rests on n=${maxN} observation${maxN === 1 ? "" : "s"}: a point observation with no dispersion or confidence interval.</p>` : ""}
<h2>Findings <span class="muted small">(expand for the evidence each one cites)</span></h2>${findings || '<p class="muted">No findings: nothing was measured.</p>'}
${caveatsBlock(p)}
<h2>Evidence status</h2><ul class="plain">
<li>Server validation: ${p.validation.ok ? "passed" : "issues"}${p.validation.issues.length ? ` (${esc(p.validation.issues.join("; "))})` : ""}</li>
<li>Unresolved fields: ${p.unresolved.length ? esc(p.unresolved.join(", ")) : "none"}</li>
<li>Run created ${esc(time(p.createdAt))}, finished ${esc(time(p.finishedAt))}</li></ul>
<h2>Limitations</h2><ul class="plain">${p.report.evidence.limitations.map((l) => `<li>${esc(l)}</li>`).join("")}${p.notMeasured.map((n) => `<li><b>Not measured: ${esc(n.field.replace(/_/g, " "))}.</b> ${esc(n.reason)}</li>`).join("")}</ul>
</section>`;
}

function obsStatus(o: ReportObservation): string {
  if (o.ok) return '<span class="tag ok">quoted</span>';
  if (o.respondedAt === null && o.httpStatus === null) return '<span class="tag unknown">not sent</span>';
  return `<span class="tag neg" title="${esc(o.failureReason ?? "")}">failed</span>`;
}

function exitSection(p: ResearchReportPayload, s: State): string {
  const sets = [...new Set(p.observations.filter((o) => o.sizeUsd === s.size).map((o) => o.setId))];
  const unstable = new Map(p.report.sets.unstable.map((u) => [u.setId, u.reasons]));
  const drift = new Map(p.report.evidence.driftBps.map((d) => [d.setId, d.value]));
  const span = new Map(p.report.evidence.spanMs.map((d) => [d.setId, d.value]));
  const rows = sets
    .map((id) => {
      const base = p.observations.filter((o) => o.setId === id && o.arm !== "exclude");
      return base
        .map(
          (o) => `<tr><td>${esc(id)}</td><td>${esc(o.arm)}</td><td>${obsStatus(o)}</td><td class="num mono">${esc(fmtRawAmount(o.outAmountRaw, p.pair.outputDecimals))}</td><td class="num">${o.priceImpactPoints === null ? "—" : esc(String(o.priceImpactPoints))}</td><td>${esc(o.selectedRouter ?? "—")}</td><td>${esc(time(o.respondedAt))}</td></tr>`,
        )
        .join("");
    })
    .join("");
  const setRows = sets
    .map((id) => `<tr><td>${esc(id)}</td><td>${unstable.has(id) ? `<span class="tag warn">rejected</span> ${esc(unstable.get(id)!.join("; "))}` : '<span class="tag ok">stable</span>'}</td><td class="num">${drift.get(id) == null ? "—" : `${esc(String(drift.get(id)))} bps`}</td><td class="num">${span.get(id) == null ? "—" : `${esc(String(span.get(id)))} ms`}</td></tr>`)
    .join("");
  const bySize = [...p.report.config.sizesUsd]
    .sort((a, b) => a - b)
    .map((z) => {
      const ids = [...new Set(p.observations.filter((o) => o.sizeUsd === z).map((o) => o.setId))];
      const st = ids.filter((id) => !unstable.has(id)).length;
      const a1 = p.observations.filter((o) => o.sizeUsd === z && o.arm === "A1");
      return `<tr class="${z === s.size ? "sel" : ""}"><td>${esc(fmtUsd(z))}</td><td class="num">${st} / ${ids.length}</td><td class="num mono">${a1.map((o) => (o.ok ? esc(fmtRawAmount(o.outAmountRaw, p.pair.outputDecimals)) : "failed")).join(" · ") || "—"}</td><td>${a1.map((o) => esc(o.selectedRouter ?? "—")).join(" · ") || "—"}</td></tr>`;
    })
    .join("");
  const nm = p.notMeasured.filter((n) => n.field === "exit_ladder" || n.field === "value_retention");
  return `<section aria-label="Exit analytics">
${sizePicker(p, s)}
<div class="callout"><b>Exit ladder and value retention: Not measured in this run.</b> ${nm.map((n) => esc(n.reason)).join(" ")}</div>
<h2>Trade-size comparison <span class="muted small">(A1 = all-router baseline quote, as returned)</span></h2>
<div class="tx"><table><thead><tr><th>Size</th><th class="num">Stable sets</th><th class="num">A1 output (${esc(p.pair.outputLabel)})</th><th>A1 router</th></tr></thead><tbody>${bySize}</tbody></table></div>
<h2>Baseline quotes at ${esc(fmtUsd(s.size))}</h2>
<div class="tx"><table><thead><tr><th>Set</th><th>Arm</th><th>Status</th><th class="num">Output (${esc(p.pair.outputLabel)})</th><th class="num">Price impact (API-reported)</th><th>Router</th><th>Responded</th></tr></thead><tbody>${rows || '<tr><td colspan="7" class="muted">No quotes at this size.</td></tr>'}</tbody></table></div>
<h2>Quote quality · matched sets at ${esc(fmtUsd(s.size))}</h2>
<div class="tx"><table><thead><tr><th>Set</th><th>Stability</th><th class="num">A1↔A2 drift</th><th class="num">Bracket span</th></tr></thead><tbody>${setRows || '<tr><td colspan="4" class="muted">No sets.</td></tr>'}</tbody></table></div>
<p class="muted small">Stable when drift &lt; ${esc(String(p.report.config.maxDriftBps))} bps and span ≤ ${esc(String(p.report.config.maxBracketSpanMs))} ms. Only stable sets feed LOO and fallback.</p>
</section>`;
}

function routerSection(p: ResearchReportPayload, s: State, bridge: HostBridge): string {
  const model = buildModel(p.report);
  const chartModel = { ...model, sizes: [s.size] };
  const rows = p.report.config.routers
    .map((router) => {
      const c = cellFor(p, router, s.size);
      const measured = c && c.n > 0 && c.medianLooBps !== null;
      const sel = s.selected && s.selected.router === router && s.selected.sizeUsd === s.size;
      const tone = measured ? looTone(c!.medianLooBps!) : "unknown";
      return `<tr class="${sel ? "sel" : ""}"><td><button type="button" class="link" data-action="select" data-router="${esc(router)}" aria-pressed="${!!sel}">${esc(router)}</button></td>
<td class="num t-${tone}">${measured ? esc(fmtBps(c!.medianLooBps)) : '<span class="tag warn">not measured</span>'}</td><td class="num">${measured ? nTag(c!.n) : "n=0"}</td>
<td>${measured ? esc(toneWord(c!.medianLooBps!)) : "no stable matched set"}</td><td class="num">${measured ? esc(fmtRatio(c!.medianFallbackRatio)) : "—"}</td><td>${measured ? esc(c!.fallbackRouters.join(", ") || "—") : "—"}</td></tr>`;
    })
    .join("");
  const data = s.showChartData
    ? `<div class="tx"><table class="data"><thead><tr><th>Pointer</th><th>Router</th><th class="num">Size</th><th class="num">medianLooBps</th><th class="num">n</th><th>values</th></tr></thead><tbody>${p.report.dependency
        .map((d, i) => (d.sizeUsd === s.size ? `<tr><td><code>/report/dependency/${i}</code></td><td>${esc(d.router)}</td><td class="num">${esc(fmtUsd(d.sizeUsd))}</td><td class="num mono">${d.medianLooBps === null ? "null" : esc(String(d.medianLooBps))}</td><td class="num">${d.n}</td><td class="mono">${esc(JSON.stringify(d.values))}</td></tr>` : ""))
        .join("")}</tbody></table></div>`
    : "";
  const comp = p.report.composition.filter((c) => sizeOfSet(p, c.setId) === s.size);
  const compRows = comp.map((c) => `<tr><td>${esc(c.setId)}</td><td>${esc(c.arm)}</td><td>${esc(c.selectedRouter ?? "—")}</td><td>${esc(c.routerClass)}</td><td>${esc(c.venues.join(", ") || "—")}</td><td class="num">${c.partialAllocationSteps}</td><td>${reconCell(p, c.setId, c.arm)}</td></tr>`).join("");
  return `<section aria-label="Router and venue analytics">
${sizePicker(p, s)}
<h2>Router leave-one-out at ${esc(fmtUsd(s.size))}</h2>
<div class="chart">${looChartSvg(chartModel, { width: 720 })}</div>
<p class="muted small">${esc(p.analysis.looDefinition)} Amber: lower quoted output with the router excluded. Red: higher quoted output with it excluded. The sign is an observed quote change, not its cause. Grey: |LOO| &lt; ${esc(String(p.analysis.flatThresholdBps))} bps. Dashed: not measured.</p>
<button type="button" class="btn" data-action="chartdata" aria-expanded="${s.showChartData}">${s.showChartData ? "Hide" : "Show"} chart source data</button>
${data}
<div class="tx"><table><thead><tr><th>Excluded router <span class="muted small">(select to inspect)</span></th><th class="num">Median LOO</th><th class="num">n</th><th>Meaning</th><th class="num">Fallback ratio</th><th>Fallback via</th></tr></thead><tbody>${rows}</tbody></table></div>
${s.selected && s.selected.sizeUsd === s.size ? drillPanel(p, s, bridge) : '<p class="muted small">Select a router to inspect the observations behind its value.</p>'}
<h2>Route composition at ${esc(fmtUsd(s.size))}</h2>
<div class="tx"><table><thead><tr><th>Set</th><th>Arm</th><th>Selected router</th><th>Class</th><th>Venues (route steps)</th><th class="num">Partial steps</th><th>Legs vs reported output</th></tr></thead><tbody>${compRows || '<tr><td colspan="7" class="muted">No quotes at this size.</td></tr>'}</tbody></table></div>
<p class="muted small">Venue labels are route steps, not pools; allocation is not pool liquidity share. "Legs vs reported output" compares the route steps ending in the output token with the quote's reported total; an unreconciled row means per-step amounts must not be read as delivered output.</p>
</section>`;
}

function drillPanel(p: ResearchReportPayload, s: State, bridge: HostBridge): string {
  const { router, sizeUsd } = s.selected!;
  const i = depIndex(p, router, sizeUsd);
  const fi = p.report.fallback.findIndex((f) => f.router === router && f.sizeUsd === sizeUsd);
  const obs = drillObservations(p, router, sizeUsd);
  const firstSet = obs[0]?.setId ?? null;
  const obsRows = obs.map((o) => `<tr><td><code>${esc(o.ref)}</code></td><td>${esc(o.setId)}</td><td>${esc(o.arm === "exclude" ? `exclude ${o.excludedRouter}` : o.arm)}</td><td>${obsStatus(o)}</td><td class="num mono">${esc(fmtRawAmount(o.outAmountRaw, p.pair.outputDecimals))}</td><td>${esc(o.selectedRouter ?? "—")}</td><td>${esc(o.failureReason ?? "")}</td></tr>`).join("");
  const dis = (ok: boolean, why: string) => (ok ? "" : `disabled title="${esc(why)}"`);
  return `<div class="drill" aria-live="polite"><h3>${esc(router)} excluded at ${esc(fmtUsd(sizeUsd))}</h3>
<div class="tx"><pre>${esc(JSON.stringify({ [`/report/dependency/${i}`]: p.report.dependency[i] ?? null, [`/report/fallback/${fi}`]: p.report.fallback[fi] ?? null }, null, 2))}</pre></div>
<h4>Source observations</h4><div class="tx"><table><thead><tr><th>Ref (journal raw)</th><th>Set</th><th>Arm</th><th>Status</th><th class="num">Output</th><th>Router</th><th>Failure</th></tr></thead><tbody>${obsRows || '<tr><td colspan="7" class="muted">None.</td></tr>'}</tbody></table></div>
<div class="actions">
<button type="button" class="btn" data-action="ask" ${dis(bridge.canSendMessage, "This host does not accept messages from apps")}>Ask about this in chat</button>
<button type="button" class="btn" data-action="context" ${dis(bridge.canUpdateContext, "This host does not accept model context from apps")}>Add selection to context</button>
<button type="button" class="btn" data-action="composition" data-set="${esc(firstSet ?? "")}" ${dis(bridge.canCallServerTools && !!firstSet, "This host does not let apps call server tools")}${busy(s, "composition")}>Load route composition (inspect_route_composition)</button>
</div>
${drillStatus(s.drill, "composition", "route composition")}${s.drill && s.drill.kind === "composition" ? drillResult(s.drill) : ""}
${!bridge.canSendMessage && !bridge.canUpdateContext ? `<p class="muted small">This host does not accept app messages. Copy this into the chat to continue:</p><pre class="copy">${esc(selectionContext(p, router, sizeUsd))}</pre>` : ""}
</div>`;
}

function evidenceSection(p: ResearchReportPayload, s: State, bridge: HostBridge): string {
  const rp = p.report.evidence.referencePrice;
  const prov = (rp.provenance ?? []) as unknown as Record<string, unknown>[];
  const rows = p.observations
    .filter((o) => o.sizeUsd === s.size)
    .map((o) => `<tr><td><code>${esc(o.ref)}</code></td><td>${esc(o.setId)}</td><td>${esc(o.arm === "exclude" ? `exclude ${o.excludedRouter}` : o.arm)}</td><td>${obsStatus(o)}</td><td class="num">${o.httpStatus ?? "—"}</td><td>${esc(o.apiMode ?? "—")}</td><td>${esc(o.selectedRouter ?? "—")}</td><td class="num mono">${esc(o.inAmountRaw ?? "—")}</td><td class="num mono">${esc(o.outAmountRaw ?? "—")}</td><td>${esc(time(o.requestedAt))}</td><td>${esc(time(o.respondedAt))}</td><td class="mono">${esc(o.requestId ?? "—")}</td></tr>`)
    .join("");
  return `<section aria-label="Evidence explorer">
${sizePicker(p, s)}
<h2>Source observations at ${esc(fmtUsd(s.size))} <span class="muted small">(raw amounts, as returned by the quote API)</span></h2>
<div class="tx"><table><thead><tr><th>Ref</th><th>Set</th><th>Arm</th><th>Status</th><th class="num">HTTP</th><th>Mode</th><th>Router</th><th class="num">In (raw)</th><th class="num">Out (raw)</th><th>Requested</th><th>Responded</th><th>Request id</th></tr></thead><tbody>${rows || '<tr><td colspan="12" class="muted">No observations at this size.</td></tr>'}</tbody></table></div>
${p.observationsTruncated ? '<p class="callout warn">Observation list truncated; load the full journal record below.</p>' : ""}
<h2>Provenance and freshness</h2><ul class="plain">
<li>Reference price ${esc(fmtPrice(rp.priceUsd))} observed ${esc(time(rp.observedAt))}: used only to size orders, not an execution price.</li>
${prov.map((x) => `<li class="mono small">${esc(JSON.stringify(x))}</li>`).join("")}
<li>API modes: ${esc(p.report.evidence.apiModes.join(", ") || "n/a")} · seed ${esc(String(p.report.evidence.seed))} · harness ${esc(p.report.harness)}</li>
<li>Historical record: values are as of ${esc(time(p.report.generatedAt))}, not current market data.</li></ul>
<h2>Uncertainty and gaps</h2><ul class="plain">
${p.analysis.cells.map((c) => `<li>${esc(c.router)} @ ${esc(fmtUsd(c.sizeUsd))}: ${c.n === 0 ? "not measured" : `${esc(fmtBps(c.medianLooBps))}, ${nTag(c.n)}`}</li>`).join("")}
${p.report.evidence.issues.map((x) => `<li>Issue: ${esc(x)}</li>`).join("")}
${p.unresolved.map((x) => `<li>Unresolved: ${esc(x)}</li>`).join("")}</ul>
<div class="actions"><button type="button" class="btn" data-action="evidence" ${bridge.canCallServerTools ? "" : 'disabled title="This host does not let apps call server tools"'}${busy(s, "evidence")}>Load journal record (get_research_evidence)</button></div>
${drillStatus(s.drill, "evidence", "journal record")}${s.drill && s.drill.kind === "evidence" ? drillResult(s.drill) : ""}
</section>`;
}

/** Status line placed directly under the control that started the call. */
function drillStatus(d: Drill | null, kind: Drill["kind"], what: string): string {
  if (!d || d.kind !== kind) return "";
  const msg = d.status === "loading" ? `Loading ${what}…` : d.status === "done" ? `Loaded ${what}. Result below.` : `Could not load ${what}. Details below.`;
  return `<p class="drill-status st-${d.status}" role="status" aria-live="polite">${d.status === "loading" ? '<span class="spin" aria-hidden="true"></span>' : d.status === "done" ? "✓ " : "✕ "}${esc(msg)}</p>`;
}

function drillResult(d: Drill): string {
  if (d.status === "loading") return "";
  return `<div class="tx drill-result" id="drill-result-${d.kind}"><pre class="${d.status === "error" ? "t-neg" : ""}">${esc(d.text)}</pre></div>`;
}

const busy = (s: State, kind: Drill["kind"]) => (s.drill?.kind === kind && s.drill.status === "loading" ? ' aria-busy="true" disabled' : "");

/* ---------------- mount ---------------- */

export const STYLES = `
:root{--bg:#0b0e13;--panel:#121722;--line:#232b38;--text:#e6e9ef;--muted:#8b95a7;--pos:#3fb68b;--dep:#e0a83a;--neg:#ef6b5e;--warn:#d9b25c;--unknown:#7d8796;--accent:#5b8def}
[data-theme="light"]{--bg:#ffffff;--panel:#f5f7fa;--line:#dde2ea;--text:#141922;--muted:#5d6878;--pos:#1f8a5f;--dep:#a86a00;--neg:#c23b2e;--warn:#8a6a14;--unknown:#6b7584;--accent:#2f64d8}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,sans-serif}
#app{padding:16px;max-width:1040px;margin:0 auto}
.eyebrow{font:600 11px/1 ui-monospace,Menlo,monospace;letter-spacing:.12em;text-transform:uppercase;color:var(--accent)}
h1{font-size:22px;margin:6px 0 2px}h2{font-size:12px;text-transform:uppercase;letter-spacing:.08em;color:var(--muted);margin:20px 0 8px}h3{margin:0 0 8px;font-size:15px}h4{margin:12px 0 6px;font-size:13px}
.mono,code,pre{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}.muted{color:var(--muted)}.small{font-size:12px}.wrap{word-break:break-all}
.meta{display:flex;flex-wrap:wrap;gap:4px 16px;color:var(--muted);font-size:12.5px;margin:8px 0}.meta b{color:var(--text);font-weight:500}
.tabs{display:flex;gap:4px;border-bottom:1px solid var(--line);margin:12px 0;overflow-x:auto}
.tab{background:none;border:0;border-bottom:2px solid transparent;color:var(--muted);padding:8px 10px;font:inherit;cursor:pointer;white-space:nowrap}.tab.on{color:var(--text);border-color:var(--accent)}
.sizes{display:flex;flex-wrap:wrap;gap:6px;margin:4px 0 12px}
.chip{border:1px solid var(--line);background:var(--panel);color:var(--text);border-radius:999px;padding:4px 12px;font:inherit;cursor:pointer}.chip.on{border-color:var(--accent);box-shadow:inset 0 0 0 1px var(--accent)}
.btn{border:1px solid var(--line);background:var(--panel);color:var(--text);border-radius:6px;padding:6px 10px;font:inherit;font-size:13px;cursor:pointer}.btn:disabled{opacity:.45;cursor:not-allowed}
.link{background:none;border:0;color:var(--accent);font:inherit;cursor:pointer;padding:0;text-decoration:underline}
.concl{border:1px solid var(--line);border-left:3px solid var(--unknown);border-radius:8px;padding:10px 14px;background:var(--panel)}.concl p{margin:0;font-size:15px}.concl h2{margin:0 0 6px}
.concl.t-pos{border-left-color:var(--pos)}.concl.t-dep{border-left-color:var(--dep)}.concl.t-neg{border-left-color:var(--neg)}.concl.t-warn{border-left-color:var(--warn)}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px;margin:10px 0}.kpi{border:1px solid var(--line);border-radius:6px;padding:8px 10px}.kpi .l{font-size:11.5px;color:var(--muted)}.kpi .v{font:500 16px ui-monospace,Menlo,monospace}
.callout{border:1px solid var(--line);border-radius:6px;padding:8px 12px;background:var(--panel);margin:8px 0}.callout.warn{border-color:var(--warn)}
.finding{border-left:2px solid var(--unknown);padding:4px 0 4px 10px;margin:6px 0}.finding summary{cursor:pointer}
.finding.t-pos{border-color:var(--pos)}.finding.t-dep{border-color:var(--dep)}.finding.t-neg{border-color:var(--neg)}.finding.t-warn{border-color:var(--warn)}
.drill-status{margin:6px 0;font-size:13px;display:flex;align-items:center;gap:6px}.st-done{color:var(--pos)}.st-error{color:var(--neg)}.st-loading{color:var(--muted)}
.spin{width:12px;height:12px;border:2px solid var(--line);border-top-color:var(--accent);border-radius:50%;animation:sp 0.8s linear infinite}@keyframes sp{to{transform:rotate(360deg)}}@media (prefers-reduced-motion:reduce){.spin{animation:none}}
.btn[aria-busy="true"]{opacity:.6;cursor:progress}
.refs pre,.drill pre{background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:8px;font-size:11.5px;max-height:280px;overflow:auto;white-space:pre}
.tx{overflow-x:auto;-webkit-overflow-scrolling:touch}
table{border-collapse:collapse;width:100%;font-size:12.5px}th,td{text-align:left;padding:5px 8px;border-bottom:1px solid var(--line);white-space:nowrap}th{color:var(--muted);font-weight:500;font-size:11px;text-transform:uppercase;letter-spacing:.04em}.num{text-align:right}tr.sel td{background:var(--panel)}
.t-pos{color:var(--pos)}.t-dep{color:var(--dep)}.t-neg{color:var(--neg)}.t-warn{color:var(--warn)}
.tag{font-size:11px;border:1px solid var(--line);border-radius:4px;padding:0 5px}.tag.ok{color:var(--pos)}.tag.neg{color:var(--neg)}.tag.warn{color:var(--warn)}.tag.unknown{color:var(--unknown)}
.n{font-family:ui-monospace,Menlo,monospace}.n-low{color:var(--warn)}
.chart{border:1px solid var(--line);border-radius:8px;padding:8px;background:#121722;overflow-x:auto;-webkit-overflow-scrolling:touch}.chart svg{min-width:560px;display:block}
.drill{border:1px solid var(--accent);border-radius:8px;padding:12px;margin:12px 0}.actions{display:flex;flex-wrap:wrap;gap:8px;margin:10px 0}
ul.plain{margin:0;padding-left:18px}ul.plain li{margin:3px 0;overflow-wrap:anywhere}pre.copy{white-space:pre-wrap}
.notice{position:sticky;top:0;background:var(--panel);border:1px solid var(--accent);border-radius:6px;padding:6px 10px;margin-bottom:8px;font-size:12.5px}
.err{border:1px solid var(--neg);border-radius:8px;padding:12px}
`;

export function renderError(root: HTMLElement, message: string) {
  root.innerHTML = `<div class="err" role="alert"><b>Report unavailable.</b> ${esc(message)}</div>`;
}

/** Validates the payload and mounts the interactive report. Returns false (with a message) on bad input. */
export function mountReport(root: HTMLElement, input: unknown, bridge: HostBridge = NO_BRIDGE): boolean {
  const p = input as ResearchReportPayload;
  if (!input || typeof input !== "object" || p.schema !== "longtail.research-report/v1" || !p.pair || !p.analysis || !Array.isArray(p.observations) || !Array.isArray(p.notMeasured)) {
    renderError(root, "The tool result is not a longtail.research-report/v1 payload.");
    return false;
  }
  const check = parseRoutingReport(p.report);
  if ("error" in check) {
    renderError(root, check.error);
    return false;
  }
  const sizes = [...p.report.config.sizesUsd].sort((a, b) => a - b);
  const firstMeasured = sizes.find((z) => p.analysis.cells.some((c) => c.sizeUsd === z && c.n > 0));
  const s: State = { section: "summary", size: firstMeasured ?? sizes[0]!, selected: null, showChartData: false, drill: null, notice: null };

  const draw = () => {
    try {
      const body = s.section === "summary" ? summary(p) : s.section === "exit" ? exitSection(p, s) : s.section === "routers" ? routerSection(p, s, bridge) : evidenceSection(p, s, bridge);
      root.innerHTML = `${s.notice ? `<div class="notice" role="status">${esc(s.notice)}</div>` : ""}${header(p)}${tabs(s)}${body}`;
    } catch (e) {
      renderError(root, `This report could not be rendered (${(e as Error).message}).`);
    }
  };
  const say = (msg: string) => {
    s.notice = msg;
    draw();
  };
  const toolText = (r: ToolCallOutcome) => {
    const t = r.structuredContent !== undefined ? JSON.stringify(r.structuredContent, null, 2) : (r.content ?? []).map((c) => c.text ?? "").join("\n");
    return t.length > MAX_DRILL_CHARS ? `${t.slice(0, MAX_DRILL_CHARS)}\n… truncated for display` : t;
  };
  const drill = async (kind: Drill["kind"], name: "get_research_evidence" | "inspect_route_composition", args: Record<string, unknown>) => {
    s.drill = { kind, status: "loading", text: "" };
    draw();
    try {
      const r = await bridge.callServerTool(name, args);
      s.drill = { kind, status: r.isError ? "error" : "done", text: toolText(r) };
    } catch (e) {
      s.drill = { kind, status: "error", text: (e as Error).message };
    }
    draw();
    const status = root.querySelector<HTMLElement>(".drill-status");
    if (status && typeof status.scrollIntoView === "function") status.scrollIntoView({ block: "nearest", behavior: "smooth" });
  };

  root.onclick = (ev) => {
    const el = (ev.target as HTMLElement).closest<HTMLElement>("[data-action]");
    if (!el || (el as HTMLButtonElement).disabled) return;
    const a = el.dataset.action;
    if (a === "section") {
      s.section = el.dataset.section as Section;
      s.drill = null;
      s.notice = null;
    } else if (a === "size") {
      s.size = Number(el.dataset.size);
      s.drill = null;
    } else if (a === "chartdata") s.showChartData = !s.showChartData;
    else if (a === "select") {
      s.selected = { router: el.dataset.router!, sizeUsd: s.size };
      s.drill = null;
      if (bridge.canUpdateContext) void bridge.updateContext(selectionContext(p, s.selected.router, s.size)).catch(() => undefined);
    } else if (a === "ask" && s.selected) {
      const text = `${selectionContext(p, s.selected.router, s.selected.sizeUsd)}\nExplain what this evidence shows and what it does not show.`;
      bridge.sendMessage(text).then(() => say("Sent to the conversation."), (e: Error) => say(`Could not send: ${e.message}`));
      return;
    } else if (a === "context" && s.selected) {
      bridge.updateContext(selectionContext(p, s.selected.router, s.selected.sizeUsd)).then(() => say("Selection added to the model context."), (e: Error) => say(`Could not update context: ${e.message}`));
      return;
    } else if (a === "composition" && el.dataset.set) {
      void drill("composition", "inspect_route_composition", { runId: p.runId, setId: el.dataset.set });
      return;
    } else if (a === "evidence") {
      void drill("evidence", "get_research_evidence", { runId: p.runId });
      return;
    }
    draw();
  };
  draw();
  return true;
}
