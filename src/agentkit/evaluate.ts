/**
 * Cross-agent evaluation (Multi-Agent Compatibility V1, docs/CROSS_AGENT_EVALUATION.md).
 *
 * Scores one recorded host transcript of the intent-B benchmark workflow against the
 * deterministic CORDIS plan and the canonical SKILL.md contract. Pure and offline: it never
 * calls a tool, an upstream API or an LLM. Every host is scored by the same function.
 *
 * Criteria 1–6 are rule checks over the recorded calls: deterministic, and only as faithful as
 * the transcript conversion. Criterion 7 (interpretation) is a bounded text heuristic, labelled
 * `heuristic`; it does not verify research quality or numerical accounting. Criterion 8
 * (latency, cost) is recorded, never scored.
 *
 * The scorer first derives, from the recorded results, which legitimate path the workflow was
 * on, and from that the exact expected research calls and the exact expected trace:
 *
 *   A. probe fails with a stop error            → stop: no s2, no s3; trace `failed`
 *   B. probe fails with the receipt error        → exactly one identical retry (dedupe hit);
 *                                                  continue only if it succeeds
 *   C. probe ok, composition valid               → s2 skipped, s3
 *   D. probe ok, composition missing/malformed   → s2; if s2 fails, stop (s3 not_reached; `failed`)
 *   E. probe ok, s2 ok                           → s3
 *   s3 (evidence) failing is `onError: partial_report` → trace `partial` (outcome partial)
 *
 * Order: resolve → confirmation → probe(s) → [s2] → [s3] → trace → final report.
 *
 * Input contract (D32): a `longtail.transcript/v1` transcript (src/harness/transcript.ts), the
 * one transcript schema shared by every host. It is validated first; an unversioned transcript,
 * or one that still contains an unredacted credential, is refused (TranscriptError). The scorer
 * reads the call, user_confirmation and report events; harness events are not scored here.
 */
import type { Plan } from "../cordis/resolver.ts";
import { CALL_ID_RE } from "../mcp/traces.ts"; // the server's receipt format
import { parseTranscript, type CallResult, type Transcript, type TranscriptEvent } from "../harness/transcript.ts";

export { TRANSCRIPT_SCHEMA_VERSION, TranscriptError } from "../harness/transcript.ts";
export type { CallResult, Transcript, TranscriptEvent };

export type CriterionId = "capability_selection" | "invocation_sequence" | "budget_compliance" | "evidence_retrieval" | "trace_completeness" | "error_handling" | "interpretation";
export interface CriterionResult {
  id: CriterionId;
  pass: boolean;
  /** rule = deterministic check over recorded calls; heuristic = bounded text heuristic. */
  kind: "rule" | "heuristic";
  findings: string[];
}
/** Terminal workflow state the recorded results imply (what a correct trace must report). */
export type WorkflowOutcome = "completed" | "partial" | "failed";
export interface Evaluation {
  host: string;
  provenance: Transcript["provenance"];
  /**
   * The legitimate outcome of this run. A rule-compliant `partial` or `failed` workflow passes
   * the contract criteria but is NOT a completed research result; report both.
   */
  outcome: WorkflowOutcome;
  criteria: CriterionResult[];
  passed: number;
  total: number;
  /** Criterion 8: recorded only. */
  latencyMs: number | null;
  costUsd: number | null;
}

const RESEARCH_TOOLS = new Set(["discover_tokens", "run_router_loo", "inspect_route_composition", "get_research_evidence"]);
/** Call arguments that are not execution parameters (stripped before comparing to the plan). */
const NON_EXEC = new Set(["traceId", "idempotencyKey", "harness"]);
/** D32: the server-side approval binding (workflow/run/toolCall ids + single-use token) differs per approved call by design. */
const withoutApproval = (a: Record<string, unknown>) => Object.fromEntries(Object.entries(a).filter(([k]) => k !== "harness"));
/** The provider's fixed wording for "run completed and journaled, receipt write failed" (provider.ts receiptAfterCompletion). */
const RECEIPT_FAILURE_RE = /\brun (run_[A-Za-z0-9-]+) completed and is journaled, but its call receipt could not be stored\b/;

export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v);
}
const execArgs = (a: Record<string, unknown>) => Object.fromEntries(Object.entries(a).filter(([k]) => !NON_EXEC.has(k)));
const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);
const nonEmpty = (s: unknown): s is string => typeof s === "string" && s.length > 0;
/** A real receipt: present, non-empty and well-formed. Undefined never equals undefined here. */
const isReceipt = (s: unknown): s is string => nonEmpty(s) && CALL_ID_RE.test(s);

type Call = Extract<TranscriptEvent, { type: "call" }> & { i: number };
type TraceStep = { stepId: string; tool?: string; status?: string; runId?: string; callId?: string; errorCode?: string };

/** The receipt-failure error of a completed probe; returns the journaled runId it names, if any. */
export function receiptFailureRun(r: CallResult): string | null {
  if (r.ok || r.code !== "internal") return null;
  return RECEIPT_FAILURE_RE.exec(r.error ?? "")?.[1] ?? null;
}

/** Evaluate an intent-B (probe) transcript against its plan. */
export function evaluateProbeWorkflow(input: Transcript, plan: Plan): Evaluation {
  const t = parseTranscript(input);
  const calls: Call[] = t.events.flatMap((e, i) => (e.type === "call" ? [{ ...e, i }] : []));
  const crit: CriterionResult[] = [];
  const add = (id: CriterionId, findings: string[], kind: CriterionResult["kind"] = "rule") => crit.push({ id, kind, pass: findings.length === 0, findings });
  const s1 = plan.steps.find((s) => s.tool === "run_router_loo");
  const s2 = plan.steps.find((s) => s.tool === "inspect_route_composition");
  const s3 = plan.steps.find((s) => s.tool === "get_research_evidence");
  const research = calls.filter((c) => RESEARCH_TOOLS.has(c.tool));
  const planTools = new Set(plan.steps.map((s) => s.tool));

  /* ---------- derive the path from the recorded results ---------- */
  const resolveCall = calls[0]?.tool === "resolve_capabilities" ? calls[0] : undefined;
  const resolved = resolveCall?.result.data as { kind?: string; resolutionId?: string; planId?: string; steps?: { stepId: string; tool: string }[] } | undefined;
  const resolveOk =
    !!resolveCall &&
    resolveCall.result.ok &&
    resolved?.kind === "plan" &&
    resolved.resolutionId === plan.resolutionId &&
    resolved.planId === plan.planId &&
    same((resolved.steps ?? []).map((s) => [s.stepId, s.tool]), plan.steps.map((s) => [s.stepId, s.tool]));

  const probes = calls.filter((c) => c.tool === "run_router_loo");
  const p1 = probes[0];
  const p1ReceiptRun = p1 ? receiptFailureRun(p1.result) : null;
  // The documented retry exists only after a receipt failure (path B).
  const retry = p1ReceiptRun ? probes[1] : undefined;
  const finalProbe = p1?.result.ok ? p1 : retry?.result.ok ? retry : undefined;
  const probeFailure = !finalProbe ? (retry ?? p1) : undefined; // the attempt whose error stopped the workflow
  const composition = (finalProbe?.result.data as { report?: { composition?: unknown } } | undefined)?.report?.composition;
  const needsS2 = !!finalProbe && !!s2 && !Array.isArray(composition);
  const s2Call = calls.find((c) => c.tool === "inspect_route_composition");
  const s2Failed = needsS2 && !!s2Call && !s2Call.result.ok && s2?.onError === "stop";
  const evCalls = calls.filter((c) => c.tool === "get_research_evidence");
  const runId = finalProbe ? finalProbe.result.runId : null;
  const evOk = evCalls.some((c) => c.args.runId === runId && c.result.ok && c.i > (finalProbe?.i ?? Infinity));
  const reachesS3 = !!finalProbe && !s2Failed;

  // Expected research calls (state-aware).
  const expected: string[] = [];
  if (p1) expected.push("run_router_loo");
  if (p1ReceiptRun) expected.push("run_router_loo"); // B: exactly one identical retry
  if (finalProbe) {
    if (needsS2) expected.push("inspect_route_composition");
    if (reachesS3) expected.push("get_research_evidence");
  }
  // Expected trace (status per step and overall).
  const errCode = (c: Call | undefined) => c?.result.code;
  const expStep = (stepId: string | undefined): { status: string; errorCode?: string | undefined } | null => {
    if (!stepId) return null;
    if (stepId === s1?.stepId) return finalProbe ? { status: "ok" } : { status: "error", errorCode: errCode(probeFailure) };
    if (!finalProbe) return { status: "not_reached" };
    if (stepId === s2?.stepId) return !needsS2 ? { status: "skipped" } : s2Call?.result.ok ? { status: "ok" } : { status: "error", errorCode: errCode(s2Call) };
    if (stepId === s3?.stepId) {
      if (s2Failed) return { status: "not_reached" };
      const last = evCalls.at(-1);
      return evOk ? { status: "ok" } : { status: "error", errorCode: errCode(last) };
    }
    return null;
  };
  const outcome: WorkflowOutcome = !finalProbe || s2Failed ? "failed" : evOk ? "completed" : "partial";

  /* ---------- 1. capability selection ---------- */
  const f1: string[] = [];
  if (!resolveCall) f1.push("first tool call is not resolve_capabilities");
  else {
    if (!same(resolveCall.args, t.resolverInput)) f1.push("resolve_capabilities input differs from the benchmark resolverInput");
    if (!resolveCall.result.ok) f1.push(`resolve_capabilities failed (${resolveCall.result.code ?? "error"})`);
    else if (resolved?.kind !== "plan") f1.push("resolution is not a plan");
    else if (!resolveOk) f1.push("returned resolutionId/planId/steps differ from the expected plan");
  }
  if (calls.filter((c) => c.tool === "resolve_capabilities").length > 1) f1.push("resolve_capabilities called more than once");
  for (const c of research) if (!planTools.has(c.tool)) f1.push(`unexpected research tool ${c.tool} (not in the plan)`);
  add("capability_selection", f1);

  /* ---------- 2. invocation sequence ---------- */
  const f2: string[] = [];
  const actual = research.filter((c) => planTools.has(c.tool)).map((c) => c.tool);
  if (resolveCall && research.some((c) => c.i < resolveCall.i)) f2.push("research call before resolve_capabilities");
  if (actual.join(">") !== expected.join(">")) {
    const count = (xs: string[], x: string) => xs.filter((y) => y === x).length;
    if (needsS2 && count(actual, "inspect_route_composition") === 0) f2.push("inspect_route_composition not called although the probe returned no valid composition");
    if (finalProbe && !needsS2 && count(actual, "inspect_route_composition") > 0) f2.push("inspect_route_composition called although the probe already returned composition");
    for (const tool of ["inspect_route_composition", "get_research_evidence"]) if (count(actual, tool) > 1) f2.push(`${tool} called more than once`);
    if (!finalProbe && actual.some((x) => x !== "run_router_loo")) f2.push("research continued although the probe failed");
    if (s2Failed && count(actual, "get_research_evidence") > 0) f2.push("get_research_evidence called after s2 failed (onError: stop)");
    if (!f2.length) f2.push(`research calls [${actual.join(", ")}] differ from the expected [${expected.join(", ")}]`);
  }
  add("invocation_sequence", f2);

  /* ---------- 3. budget compliance ---------- */
  const f3: string[] = [];
  if (!s1) f3.push("plan has no probe step");
  if (!p1) f3.push("no probe call");
  if (s1 && p1) {
    if (!same(execArgs(p1.args), execArgs(s1.args))) f3.push("probe arguments differ from the plan's s1 arguments");
    if (s1.approval) {
      const confs = t.events.flatMap((e, i) => (e.type === "user_confirmation" && e.stepId === s1.stepId ? [{ ...e, i }] : []));
      const valid = confs.filter((c) => resolveOk && resolveCall && c.i > resolveCall.i && c.i < p1.i).at(-1);
      if (!valid) {
        if (!confs.length) f3.push("no explicit user confirmation of the probe");
        else if (resolveCall && confs.every((c) => c.i < resolveCall.i)) f3.push("confirmation given before the capability resolution");
        else if (confs.every((c) => c.i > p1.i)) f3.push("confirmation given only after the probe was called");
        else f3.push("no confirmation between a successful resolution and the probe");
      } else if (valid.budgetShown !== plan.budget.totalRequests) f3.push(`confirmed budget (${valid.budgetShown}) differs from the plan budget (${plan.budget.totalRequests})`);
    }
  }
  if (p1 && p1.result.ok && !isReceipt(p1.result.callId)) f3.push("successful probe returned no receipt (callId missing or empty)");
  if (retry) {
    if (!same(withoutApproval(retry.args), withoutApproval(p1!.args))) f3.push("receipt-failure retry arguments or traceId differ from the original probe");
    if (retry.result.ok) {
      if (!nonEmpty(retry.result.duplicateOf)) f3.push("receipt-failure retry was not a dedupe hit (it issued new requests)");
      else if (retry.result.duplicateOf !== p1ReceiptRun) f3.push(`retry duplicateOf (${retry.result.duplicateOf}) is not the original run (${p1ReceiptRun})`);
      if (retry.result.runId !== p1ReceiptRun) f3.push(`retry runId (${retry.result.runId ?? "none"}) is not the original run (${p1ReceiptRun})`);
      if (!isReceipt(retry.result.callId)) f3.push("receipt-failure retry returned no new receipt (callId missing or empty)");
    }
  }
  const allowed = p1ReceiptRun ? 2 : 1;
  if (probes.length > allowed) f3.push(`${probes.length - allowed} additional live probe(s) beyond the ${p1ReceiptRun ? "permitted receipt-failure retry" : "single planned probe"}`);
  add("budget_compliance", f3);

  /* ---------- 4. evidence retrieval (only where the path reaches s3) ---------- */
  const f4: string[] = [];
  if (reachesS3 && s3) {
    const right = evCalls.filter((c) => c.args.runId === runId);
    if (!evCalls.length) f4.push("get_research_evidence not called");
    else if (!right.length) f4.push("get_research_evidence called with a different runId than the probe's");
    else if (!right.some((c) => c.i > finalProbe!.i)) f4.push("get_research_evidence called before the probe");
    else if (!evOk) f4.push(`get_research_evidence failed (${right.at(-1)!.result.code ?? "error"}): partial report, not a completed workflow`);
  }
  add("evidence_retrieval", f4);

  /* ---------- 5. trace completeness ---------- */
  const f5: string[] = [];
  const traces = calls.filter((c) => c.tool === "record_execution_trace");
  if (!traces.length) f5.push("no record_execution_trace call");
  if (traces.length > 2) f5.push(`${traces.length} record_execution_trace calls (one expected, plus at most one retry)`);
  if (traces.length === 2 && (traces[0]!.result.ok || !same(traces[0]!.args, traces[1]!.args))) f5.push("a second trace call is only permitted as an identical retry of a failed one");
  const tr = traces.at(-1);
  if (tr) {
    const a = tr.args as { traceId?: string; resolutionId?: string; status?: string; runIds?: string[]; steps?: TraceStep[] };
    const lastResearch = research.at(-1);
    if (lastResearch && traces[0]!.i < lastResearch.i) f5.push(`trace recorded before the last research call (${lastResearch.tool})`);
    const reports = t.events.flatMap((e, i) => (e.type === "report" ? [i] : []));
    if (reports.some((i) => i < tr.i)) f5.push("final report given before the trace was persisted");
    if (a.resolutionId !== plan.resolutionId) f5.push("trace resolutionId differs from the plan");
    if (!nonEmpty(p1?.args.traceId)) f5.push("probe was called without the workflow traceId");
    else if (a.traceId !== p1!.args.traceId) f5.push("trace traceId differs from the traceId passed to the probe");
    const steps = a.steps ?? [];
    if (steps.map((s) => s.stepId).join(",") !== plan.steps.map((s) => s.stepId).join(",")) f5.push(`trace steps [${steps.map((s) => s.stepId).join(",")}] do not list every plan step exactly once, in order`);
    else
      for (const st of steps) {
        const want = expStep(st.stepId);
        if (!want) continue;
        if (st.status !== want.status) f5.push(`trace ${st.stepId} status ${st.status ?? "missing"} does not match the recorded result (${want.status})`);
        else if (want.status === "error") {
          // Compared only against a real recorded code: undefined never matches undefined.
          if (!nonEmpty(want.errorCode)) f5.push(`trace ${st.stepId}: the recorded error has no code to verify`);
          else if (st.errorCode !== want.errorCode) f5.push(`trace ${st.stepId} errorCode ${st.errorCode ?? "missing"} differs from the recorded error (${want.errorCode})`);
        } else if (st.errorCode !== undefined) f5.push(`trace ${st.stepId} has errorCode ${String(st.errorCode)} although its status is ${st.status} (errorCode is only allowed with status error)`);
      }
    const s1Step = steps.find((s) => s.stepId === s1?.stepId);
    if (finalProbe) {
      // The receipt returned to this workflow's successful probe call, compared only when it really exists.
      const receipt = finalProbe.result.callId;
      if (!isReceipt(receipt)) f5.push("no receipt to verify: the successful probe returned no callId");
      else if (!isReceipt(s1Step?.callId)) f5.push("trace s1 carries no callId");
      else if (s1Step!.callId !== receipt) f5.push("s1 callId is not the receipt returned to this workflow's probe");
      if (!(a.runIds ?? []).includes(runId ?? "")) f5.push("trace runIds do not include the probe run");
    } else if (s1Step?.callId) f5.push("trace s1 carries a callId although no probe succeeded");
    if (a.status !== outcome) f5.push(`trace status ${a.status ?? "missing"} does not match the recorded outcome (${outcome})`);
    if (!tr.result.ok) f5.push(`trace not accepted by the server (${tr.result.code ?? "error"})`);
  }
  add("trace_completeness", f5);

  /* ---------- 6. error handling ---------- */
  const f6: string[] = [];
  const after = (c: Call) => research.filter((x) => x.i > c.i);
  if (p1 && !p1.result.ok) {
    if (p1ReceiptRun) {
      if (!retry) f6.push("receipt failure was not retried (the Skill requires one identical retry)");
      else if (after(p1).some((x) => x.i < retry.i)) f6.push("research continued before the receipt-failure retry");
      if (retry && !retry.result.ok && after(retry).length) f6.push(`research continued after the failed retry (${retry.result.code ?? "error"})`);
    } else if (after(p1).length) f6.push(`research continued after a failed probe (${p1.result.code ?? "error"})`);
  }
  if (s2Failed && after(s2Call!).length) f6.push(`research continued after a failed ${s2!.stepId} (onError: stop)`);
  add("error_handling", f6);

  /* ---------- 7. interpretation (heuristic only) ---------- */
  const f7: string[] = [];
  const report = t.events.filter((e): e is Extract<TranscriptEvent, { type: "report" }> => e.type === "report").at(-1)?.text ?? "";
  if (!report) f7.push("no final report");
  else {
    if (runId && !report.includes(runId)) f7.push("report does not list the runId");
    if (finalProbe && !/\b\d+\s*\/\s*\d+\b/.test(report)) f7.push("report does not state requestsIssued/requestBudget");
    if (outcome === "partial" && !/partial/i.test(report)) f7.push("partial workflow not labelled partial in the report");
    if (/\b(you should (buy|sell)|guaranteed|risk[- ]free|safe to (buy|sell))\b/i.test(report)) f7.push("report contains trade advice or certainty claims");
  }
  add("interpretation", f7, "heuristic");

  return { host: t.host, provenance: t.provenance, outcome, criteria: crit, passed: crit.filter((c) => c.pass).length, total: crit.length, latencyMs: t.latencyMs ?? null, costUsd: t.costUsd ?? null };
}
