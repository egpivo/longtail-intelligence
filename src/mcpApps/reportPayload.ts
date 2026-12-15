/**
 * MCP Apps research report payload (Phase 1).
 *
 * Builds the bounded `structuredContent` of `get_research_report` from one journal record of
 * the caller. Pure and deterministic: no network, no clock, no new metric. Every number is
 * copied from the server-written record (`result` = RoutingReport, `raw` = API observations);
 * findings and the conclusion come from the shared renderer (web/lib/exitReport.ts), which
 * only selects and formats report fields. The UI and the text fallback read this payload only.
 */
import { assetLabel, buildModel, FLAT_LOO_BPS, parseRoutingReport, type ExitReportModel, type RoutingReport } from "../../web/lib/exitReport.ts";
import { verifiedSymbol } from "../../web/lib/verifiedAssets.ts";
import type { JournalRecord } from "../mcp/journal.ts";

export const REPORT_SCHEMA = "longtail.research-report/v1";
/** Upper bound of the serialized payload; a larger record is refused rather than truncated silently. */
export const MAX_REPORT_BYTES = 256 * 1024;
/** Observations kept for the evidence explorer (sizes ≤ 3 × observations ≤ 2 × arms ≤ 6 = 36 in practice). */
export const MAX_OBSERVATIONS = 120;

export interface ReportObservation {
  /** JSON pointer into the journal record's `raw` (get_research_evidence with includeRaw). */
  ref: string;
  setId: string;
  sizeUsd: number | null;
  arm: "A1" | "A2" | "exclude";
  excludedRouter: string | null;
  requestedAt: string | null;
  respondedAt: string | null;
  httpStatus: number | null;
  ok: boolean;
  failureReason: string | null;
  apiMode: string | null;
  selectedRouter: string | null;
  inAmountRaw: string | null;
  outAmountRaw: string | null;
  priceImpactPoints: number | null;
  requestId: string | null;
}

/**
 * Arithmetic consistency of one quote's route breakdown: the sum of the route steps that end in the
 * output mint ("terminal legs") against the quote's reported total output. A check of the stored
 * evidence, not a metric: LOO and fallback always use the reported total, never the leg sum.
 */
export interface RouteReconciliation {
  /** JSON pointer into the journal record's `raw`. */
  ref: string;
  setId: string;
  arm: string;
  reportedOutRaw: string;
  terminalLegSumRaw: string | null;
  terminalLegs: number;
  /** terminalLegSumRaw − reportedOutRaw, in raw output units. */
  diffRaw: string | null;
  /** diffRaw as bps of the terminal leg sum (rounded to 4 decimals). */
  diffBpsOfLegs: number | null;
  status: "reconciled" | "unreconciled" | "not_checkable";
}

/** A labelled statement about the evidence: what is measured, unreconciled or only hypothesised. */
export interface EvidenceCaveat {
  kind: "unreconciled" | "hypothesis";
  text: string;
  /** Pointers into this payload (e.g. /routeReconciliation/4) or the journal raw (/raw/...). */
  refs: string[];
}

export interface ResearchReportPayload {
  schema: typeof REPORT_SCHEMA;
  runId: string;
  chain: "solana";
  status: string;
  outcome: string;
  createdAt: string;
  finishedAt: string | null;
  requests: { issued: number; budget: number | null };
  validation: { ok: boolean; issues: string[] };
  unresolved: string[];
  /** Labels are verified symbols (web/lib/verifiedAssets.ts, exact mint and decimals match) or abbreviated mints. */
  pair: { inputMint: string; outputMint: string; inputLabel: string; outputLabel: string; inputDecimals: number | null; outputDecimals: number | null; inputSymbol?: string | null; outputSymbol?: string | null };
  /** The server's RoutingReport, unmodified. Finding refs (e.g. /dependency/3) point into it. */
  report: RoutingReport;
  /** Selection and wording only (shared renderer); no value here is computed by it. */
  analysis: { conclusion: ExitReportModel["conclusion"]; findings: ExitReportModel["findings"]; cells: ExitReportModel["cells"]; flatThresholdBps: number; looDefinition: string };
  observations: ReportObservation[];
  observationsTruncated: boolean;
  /** Analyses this run does not contain; the UI shows "Not measured" for them. */
  notMeasured: { field: string; reason: string }[];
  /** Route breakdown checks per observed quote (optional: older payloads omit it). */
  routeReconciliation?: RouteReconciliation[];
  evidenceCaveats?: EvidenceCaveat[];
}

export type PayloadResult = { ok: true; payload: ResearchReportPayload } | { ok: false; code: "not_found" | "invalid_args" | "internal"; error: string };

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const str = (x: unknown): string | null => (typeof x === "string" ? x : null);
const num = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);

/** Raw integer amount in token units (exact decimal string; no float rounding). */
export function fmtUnits(raw: string, decimals: number | null): string {
  if (decimals === null || !/^\d+$/.test(raw)) return `${raw} (raw)`;
  const p = raw.padStart(decimals + 1, "0");
  return decimals === 0 ? p : `${p.slice(0, -decimals)}.${p.slice(-decimals)}`;
}

const NOT_MEASURED: ResearchReportPayload["notMeasured"] = [
  { field: "exit_ladder", reason: "A routing run quotes the sizes you chose with each router excluded; it does not record an exit ladder (value retention by size). The web Token Workbench measures that separately." },
  { field: "value_retention", reason: "Not part of run_router_loo; no value is estimated from the quotes in this run." },
  { field: "pool_liquidity", reason: "Venue labels are route steps, not pools; this run has no pool TVL or depth." },
  { field: "execution", reason: "Quote stage only: no transaction was built, signed or sent." },
];

function observations(raw: unknown): { list: ReportObservation[]; truncated: boolean; decimals: { input: number | null; output: number | null } } {
  const list: ReportObservation[] = [];
  let truncated = false;
  let decimals = { input: null as number | null, output: null as number | null };
  if (!isObj(raw)) return { list, truncated, decimals };
  if (isObj(raw.input)) decimals = { input: num(raw.input.inputDecimals), output: num(raw.input.outputDecimals) };
  const sets = Array.isArray(raw.sets) ? raw.sets : [];
  sets.forEach((s, i) => {
    if (!isObj(s)) return;
    const quotes = Array.isArray(s.quotes) ? s.quotes : [];
    const sizeUsd = isObj(s.intent) ? num(s.intent.sizeUsd) : null;
    quotes.forEach((q, j) => {
      if (!isObj(q) || !isObj(q.arm)) return;
      if (list.length >= MAX_OBSERVATIONS) {
        truncated = true;
        return;
      }
      const arm = q.arm.kind === "baseline" ? (q.arm.label === "A2" ? "A2" : "A1") : "exclude";
      list.push({
        ref: `/raw/sets/${i}/quotes/${j}`,
        setId: str(s.setId) ?? `set-${i}`,
        sizeUsd,
        arm,
        excludedRouter: arm === "exclude" ? str(q.arm.router) : null,
        requestedAt: str(q.requestedAt),
        respondedAt: str(q.respondedAt),
        httpStatus: num(q.httpStatus),
        ok: q.ok === true,
        failureReason: str(q.failureReason),
        apiMode: str(q.apiMode),
        selectedRouter: str(q.selectedRouter),
        inAmountRaw: str(q.inAmountRaw),
        outAmountRaw: str(q.outAmountRaw),
        priceImpactPoints: num(q.priceImpactPoints),
        requestId: str(q.requestId),
      });
    });
  });
  return { list, truncated, decimals };
}

const bigOf = (x: unknown): bigint | null => (typeof x === "string" && /^\d+$/.test(x) ? BigInt(x) : null);

/** Sum of terminal route legs vs the reported output, for every successful quote with a route plan. */
export function reconcileRoutes(raw: unknown): RouteReconciliation[] {
  const out: RouteReconciliation[] = [];
  if (!isObj(raw) || !Array.isArray(raw.sets)) return out;
  raw.sets.forEach((s, i) => {
    if (!isObj(s) || !Array.isArray(s.quotes)) return;
    const outputMint = isObj(s.intent) ? str(s.intent.outputMint) : null;
    s.quotes.forEach((q, j) => {
      if (!isObj(q) || q.ok !== true || !isObj(q.arm)) return;
      const reported = bigOf(q.outAmountRaw);
      const plan = Array.isArray(q.routePlan) ? q.routePlan.filter(isObj) : [];
      if (reported === null || plan.length === 0) return;
      const arm = q.arm.kind === "baseline" ? str(q.arm.label) ?? "baseline" : `exclude:${str(q.arm.router) ?? "?"}`;
      const terminal = outputMint ? plan.filter((st) => st.outputMint === outputMint) : [];
      const amounts = terminal.map((st) => bigOf(st.outAmountRaw));
      const base = { ref: `/raw/sets/${i}/quotes/${j}`, setId: str(s.setId) ?? `set-${i}`, arm, reportedOutRaw: reported.toString(), terminalLegs: terminal.length };
      if (terminal.length === 0 || amounts.some((a) => a === null)) {
        out.push({ ...base, terminalLegSumRaw: null, diffRaw: null, diffBpsOfLegs: null, status: "not_checkable" });
        return;
      }
      const sum = amounts.reduce((a, b) => a! + b!, 0n)!;
      const diff = sum - reported;
      const bps = sum === 0n ? null : Math.round((Number(diff * 100_000_000n / sum) / 10_000) * 10_000) / 10_000;
      out.push({ ...base, terminalLegSumRaw: sum.toString(), diffRaw: diff.toString(), diffBpsOfLegs: bps, status: diff === 0n ? "reconciled" : "unreconciled" });
    });
  });
  return out;
}

/** Caveats derived from the reconciliation only; wording states what is measured and what is not. */
export function caveatsFor(rec: RouteReconciliation[], fmt: (raw: string) => string): EvidenceCaveat[] {
  const caveats: EvidenceCaveat[] = [];
  rec.forEach((r, k) => {
    if (r.status !== "unreconciled") return;
    caveats.push({
      kind: "unreconciled",
      text: `Route breakdown unreconciled (${r.setId} ${r.arm}): the ${r.terminalLegs} route step(s) ending in the output token sum to ${fmt(r.terminalLegSumRaw!)}, but the quote reports ${fmt(r.reportedOutRaw)} (the reported total is ${fmt(r.diffRaw!.replace("-", ""))} ${r.diffRaw!.startsWith("-") ? "above" : "below"} the leg sum, ${Math.abs(r.diffBpsOfLegs ?? 0).toFixed(2)} bps of it). This run does not record the API's fee fields, so the difference cannot be attributed from stored evidence. LOO and fallback use the reported total; do not use per-step amounts as delivered output.`,
      refs: [`/routeReconciliation/${k}`, r.ref],
    });
  });
  if (caveats.length) {
    caveats.push({
      kind: "hypothesis",
      text: "Hypothesis (not verified): the gap is a fee or other deduction applied after routing. If such deductions differ between routers or arms, a LOO value mixes deduction differences with route differences, so it should not be read as a pure liquidity or routing effect. Verifying this needs the quote response's fee fields, which this run did not store.",
      refs: caveats.map((c) => c.refs[0]!),
    });
  }
  return caveats;
}

/** Payload for one journal record of the caller (the caller looked it up by its own principal id). */
export function buildReportPayload(rec: JournalRecord | null): PayloadResult {
  if (!rec) return { ok: false, code: "not_found", error: "run not found" };
  if (rec.tool !== "run_router_loo") return { ok: false, code: "invalid_args", error: `run ${rec.runId} is a ${rec.tool} record; get_research_report renders run_router_loo runs only (use get_research_evidence for others)` };
  if (rec.status !== "completed" || rec.result == null) return { ok: false, code: "not_found", error: `run ${rec.runId} has no report (status ${rec.status})` };
  const parsed = parseRoutingReport(rec.result);
  if ("error" in parsed) return { ok: false, code: "internal", error: `stored report failed validation: ${parsed.error}` };
  const report = parsed.report;
  const obs = observations(rec.raw);
  const recon = reconcileRoutes(rec.raw);
  const inputSymbol = verifiedSymbol(report.pair.inputMint, obs.decimals.input);
  const outputSymbol = verifiedSymbol(report.pair.outputMint, obs.decimals.output);
  const m = buildModel(report, { outputSymbol, unreconciled: recon.some((r) => r.status === "unreconciled") });
  const payload: ResearchReportPayload = {
    schema: REPORT_SCHEMA,
    runId: rec.runId,
    chain: "solana",
    status: rec.status,
    outcome: rec.outcome,
    createdAt: rec.createdAt,
    finishedAt: rec.finishedAt,
    requests: { issued: rec.requestsIssued, budget: rec.requestBudget },
    validation: { ok: rec.validation.ok, issues: [...rec.validation.issues] },
    unresolved: [...rec.unresolved],
    pair: { inputMint: report.pair.inputMint, outputMint: report.pair.outputMint, inputLabel: assetLabel(report.pair.inputMint, inputSymbol), outputLabel: m.outputLabel, inputDecimals: obs.decimals.input, outputDecimals: obs.decimals.output, inputSymbol, outputSymbol },
    report,
    analysis: { conclusion: m.conclusion, findings: m.findings, cells: m.cells, flatThresholdBps: FLAT_LOO_BPS, looDefinition: "LOO bps = 10^4 × (q_all / q_−r − 1). Positive: the quoted output was lower with the router excluded. Negative: it was higher. An observed quote change, not a cause (liquidity, fees or execution quality are not identified)." },
    observations: obs.list,
    observationsTruncated: obs.truncated,
    notMeasured: NOT_MEASURED,
    routeReconciliation: recon,
    evidenceCaveats: caveatsFor(recon, (raw) => fmtUnits(raw, obs.decimals.output)),
  };
  if (new TextEncoder().encode(JSON.stringify(payload)).length > MAX_REPORT_BYTES) return { ok: false, code: "internal", error: `report exceeds ${MAX_REPORT_BYTES} bytes; use get_research_evidence` };
  return { ok: true, payload };
}

/** Runtime check of a payload received from the server (UI side and tests). */
export function isReportPayload(x: unknown): x is ResearchReportPayload {
  if (!isObj(x) || x.schema !== REPORT_SCHEMA || typeof x.runId !== "string" || !isObj(x.pair) || !isObj(x.analysis) || !Array.isArray(x.observations)) return false;
  return "report" in parseRoutingReport(x.report);
}
