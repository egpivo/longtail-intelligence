/**
 * Claude Code session → `longtail.transcript/v1` converter and offline verifier (Phase 2, B1 + B2).
 *
 * Input: one Claude Code session file (JSON lines, as written under ~/.claude/projects/…). Output:
 * a redacted shared transcript, an offline EvidenceRef verification of every approval-gated probe,
 * the cross-agent evaluation (src/agentkit/evaluate.ts), and a structured report with provenance.
 *
 * Deterministic and offline: no network, no LLM, no tool call. Same bytes in → same report out.
 *
 * Trust model. Only what the LongTail server returned in tool results is evidence:
 *   - budget consent        a human chat message, classified strictly (explicit / ambiguous /
 *                           declined / absent) after the assistant showed the plan budget;
 *   - conversational claim  a human saying "approved" in chat: recorded, never trusted;
 *   - human approval        established only by get_approval_status returning HUMAN_APPROVED,
 *                           TOKEN_ISSUED or CONSUMED for the request (the browser decision itself
 *                           is invisible to the host);
 *   - server-confirmed      a successful run_router_loo whose server EvidenceRef verifies against
 *                           the original approval request and the actual result
 *                           (verifyEvidenceRef), with arguments whose hash equals the approved one.
 * Assistant text ("approved", "evidence verified", …) is never used as a signal.
 *
 * Incomplete input is never success: malformed or truncated lines, tool calls without results,
 * unparseable results, branched (rewound) histories, sub-agent LongTail calls, missing resolution
 * are integrity errors, and the verdict is `incomplete`.
 *
 * Redaction: approval tokens, token hashes/jti, JWTs, bearer credentials and secret-named fields
 * are removed before anything is returned; the transcript is re-checked by parseTranscript.
 *
 * Trust boundary (consistency, not authenticity). This module checks a local file it is handed;
 * it cannot tell a genuine recording from a well-formed forgery:
 *   - verifyEvidenceRef() checks structural and binding consistency — the recorded EvidenceRef
 *     names the same request, tool, workflow, run, tool call, argument hash and receipt as the
 *     recorded approval request and result. It does NOT authenticate that the recorded server
 *     response actually came from the LongTail server (EvidenceRefs are unsigned).
 *   - provenance.sourceSha256 identifies the exact input bytes the report was computed from. It
 *     does NOT prove the file was unmodified since the session ran (no external anchor).
 *   - provenance.kind "measured" is an operator-declared source classification (the CLI requires
 *     the operator to state it), NOT a cryptographic attestation; "fixture" marks synthetic input.
 *   - verdict "verified_success" means the supplied session is structurally complete, internally
 *     consistent, evidence-binding verified and evaluator-passing. It does NOT mean the session
 *     was independently authenticated.
 * Every report therefore carries sourceTrust: "unattested_local_file" and the TRUST_NOTES below.
 */
import { z } from "zod";
import { REGISTRY_INDEX } from "../cordis/registry.ts";
import { resolve, ResolveInputSchema, type Plan } from "../cordis/resolver.ts";
import { argsHash } from "../harness/contracts.ts";
import { verifyEvidenceRef, type EvidenceVerification } from "../harness/evidence.ts";
import { redactTranscript } from "../harness/hostAdapter.ts";
import { parseTranscript, TRANSCRIPT_SCHEMA_VERSION, TranscriptError, type CallResult, type Transcript, type TranscriptEvent } from "../harness/transcript.ts";
import { TOOL_NAMES } from "../mcp/capability.ts";
import { sha256Hex } from "../mcp/journal.ts";
import { TOOL_SCHEMAS } from "../mcp/provider.ts";
import { ERROR_CODES, redactText } from "../mcp/traces.ts";
import { evaluateProbeWorkflow, type Evaluation } from "./evaluate.ts";

export const CLAUDE_SESSION_REPORT_VERSION = "longtail.claude-session-report/v1" as const;
export const CONVERTER_VERSION = "1.0.0";
/** MCP tool-name prefixes of the LongTail server: plugin install, then manual `claude mcp add longtail`. */
export const DEFAULT_SERVER_PREFIXES = ["mcp__plugin_longtail-research_longtail__", "mcp__longtail__"] as const;
/** Scopes assumed when re-resolving the plan offline (an intent-B probe needs both). */
export const EVAL_CAPABILITIES = ["longtail.read", "longtail.routing_probe"] as const;

export type IssueCode =
  | "empty_session"
  | "malformed_line"
  | "truncated_tail"
  | "multiple_sessions"
  | "branched_session"
  | "sidechain_tool_call"
  | "multiple_servers"
  | "unknown_longtail_tool"
  | "unpaired_tool_use"
  | "unparseable_tool_result"
  | "no_resolution"
  | "unsupported_intent"
  | "plan_mismatch"
  | "registry_mismatch"
  | "transcript_invalid"
  | "execution_without_observed_approval"
  | "ambiguous_confirmation"
  | "approval_claim_not_confirmed";
export interface Issue {
  code: IssueCode;
  severity: "error" | "warning";
  line?: number;
  detail: string;
}

export type ConsentStatus = "explicit" | "ambiguous" | "declined" | "absent";

export interface ExecutionCheck {
  line: number;
  ok: boolean;
  code: string | null;
  duplicateOf: string | null;
  /** Hash of the recorded execution args (schema-normalized) equals the approved argsHash. null = args not parseable. */
  argsMatchApproval: boolean | null;
  evidence: EvidenceVerification;
}

export interface ApprovalCheck {
  requestId: string;
  toolCallId: string;
  argsHash: string;
  line: number;
  /** The approvalUrl appeared in assistant text after the request (shown to the human). */
  urlPresented: boolean;
  /** Statuses returned by get_approval_status for this request, in order. */
  serverStatuses: string[];
  statusErrors: string[];
  /** The server reported a human decision to approve (HUMAN_APPROVED / TOKEN_ISSUED / CONSUMED). */
  humanApprovalConfirmedByServer: boolean;
  tokenIssued: boolean;
  /** Human chat messages claiming approval between the request and the next status check. Informational only. */
  conversationalClaims: number;
  executions: ExecutionCheck[];
  /** A successful execution with verified server evidence and approved args. */
  approvalEstablished: boolean;
}

/** How far the source of a report is trusted: always an unattested local file in this version. */
export type SourceTrust = "unattested_local_file";

/** Fixed statements of what a report does and does not establish (see the header comment). */
export const TRUST_NOTES: readonly string[] = Object.freeze([
  "evidence verification checks structural and binding consistency of recorded server responses; it does not authenticate their origin",
  "sourceSha256 identifies the input bytes; it does not prove the file is unmodified since the session ran",
  "provenance.kind is an operator-declared source classification, not a cryptographic attestation",
  "verified_success means structurally complete, internally consistent, evidence-binding verified and evaluator-passing; it does not mean independently authenticated",
]);

export type Verdict = "verified_success" | "executed_unverified" | "evaluation_failed" | "not_executed" | "incomplete";

export interface SessionReport {
  reportVersion: typeof CLAUDE_SESSION_REPORT_VERSION;
  converterVersion: string;
  /** The input is a local file with no signature or external anchor; see TRUST_NOTES. */
  sourceTrust: SourceTrust;
  trustNotes: readonly string[];
  provenance: {
    /** Operator-declared classification of the input, not an attestation. */
    kind: "measured" | "fixture";
    note: string;
    /** Identifies the input bytes; does not prove immutability. */
    sourceSha256: string;
    lines: number;
    records: number;
    sessionId: string | null;
    host: "claude-code";
    hostVersion: string | null;
    modelId: string | null;
    serverPrefix: string | null;
  };
  integrity: { complete: boolean; issues: Issue[] };
  consent: { budget: { status: ConsentStatus; stepId: string | null; budgetShown: number | null; planBudget: number | null; line: number | null } };
  approvals: ApprovalCheck[];
  execution: { status: "succeeded" | "failed" | "not_attempted"; probes: number };
  evidence: { status: "verified" | "missing" | "invalid" | "not_applicable" };
  approval: { established: boolean };
  evaluation: { ran: true; plan: { resolutionId: string; planId: string; budget: number | null; matchesRecorded: boolean }; result: Evaluation; allPassed: boolean } | { ran: false; reason: string };
  verdict: Verdict;
}

export interface ConvertOptions {
  provenance: "measured" | "fixture";
  serverPrefixes?: readonly string[];
  /** Benchmark resolverInput to compare against; default: the recorded resolve_capabilities input. */
  expectedResolverInput?: Record<string, unknown>;
}

export interface ConvertResult {
  report: SessionReport;
  /** The redacted shared transcript, or null when it could not be built or validated. */
  transcript: Transcript | null;
}

/* ------------------------------------------------------------------ parsing */

type Block = { type?: string; id?: string; name?: string; input?: unknown; tool_use_id?: string; content?: unknown; is_error?: boolean; text?: string };
type Rec = { type?: string; uuid?: string; parentUuid?: string | null; isSidechain?: boolean; isMeta?: boolean; sessionId?: string; timestamp?: string; version?: string; message?: { role?: string; model?: string; id?: string; content?: unknown } };
interface Line {
  n: number;
  rec: Rec;
}

const TOOLS: ReadonlySet<string> = new Set(TOOL_NAMES);
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const isoOf = (r: Rec): string | undefined => (typeof r.timestamp === "string" && ISO_RE.test(r.timestamp) ? r.timestamp : undefined);
const blocksOf = (r: Rec): Block[] => (Array.isArray(r.message?.content) ? (r.message!.content as Block[]).filter((b) => b && typeof b === "object") : []);

function parseLines(text: string, issues: Issue[]): Line[] {
  const raw = text.split("\n");
  const lastNonEmpty = raw.map((l) => l.trim()).reduce((acc, l, i) => (l ? i : acc), -1);
  const out: Line[] = [];
  raw.forEach((l, i) => {
    if (!l.trim()) return;
    try {
      const rec = JSON.parse(l) as unknown;
      if (!rec || typeof rec !== "object" || Array.isArray(rec)) throw new Error("not an object");
      out.push({ n: i + 1, rec: rec as Rec });
    } catch {
      if (i === lastNonEmpty) issues.push({ code: "truncated_tail", severity: "error", line: i + 1, detail: "the last record is not complete JSON (session cut off or still being written)" });
      else issues.push({ code: "malformed_line", severity: "error", line: i + 1, detail: "record is not valid JSON" });
    }
  });
  return out;
}

const SYSTEM_TEXT_RE = /^\s*<(command-|local-command|system-reminder|bash-|user-memory|task-notification)/;
function humanText(r: Rec): string | null {
  if (r.isMeta) return null;
  const c = r.message?.content;
  let s: string | null = null;
  if (typeof c === "string") s = c;
  else if (Array.isArray(c)) {
    const texts = (c as Block[]).filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text!);
    if (texts.length && !(c as Block[]).some((b) => b?.type === "tool_result")) s = texts.join("\n");
  }
  if (s === null) return null;
  s = s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
  if (!s || SYSTEM_TEXT_RE.test(s) || /^\[Request interrupted/.test(s)) return null;
  return s;
}

function resultText(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const t = (content as Block[]).filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text!);
    return t.length ? t.join("") : null;
  }
  return null;
}

/** Parse one MCP tool result as recorded by Claude Code. */
function parseResult(tool: string, b: Block): { result: CallResult; parseable: boolean } {
  const text = resultText(b.content);
  if (text === null) return { result: { ok: false, code: "unparseable_result", error: "tool result has no text content" }, parseable: false };
  if (/^MCP error\b/.test(text)) return { result: { ok: false, code: /not found|disabled/i.test(text) ? "capability" : "invalid_args", error: text.slice(0, 4000) }, parseable: true };
  try {
    const j = JSON.parse(text) as unknown;
    if (j && typeof j === "object" && typeof (j as { ok?: unknown }).ok === "boolean") return { result: j as CallResult, parseable: true };
  } catch {
    // fall through
  }
  return { result: { ok: false, code: "unparseable_result", error: `tool result for ${tool} is not a LongTail envelope` }, parseable: false };
}

/* ------------------------------------------------------------------ consent */

const EXPLICIT_RE = /^(y|yes|yes please|yep|go|go ahead|proceed|confirm|confirmed|run it|do it|ok,? (go ahead|proceed|run it)|yes,? (go ahead|proceed|run it|do it)|是|好|好的|確認|确认|可以|同意|執行|执行)[.!。！]?$/i;
const DECLINE_RE = /^(n|no|nope|stop|cancel|don'?t|do not|abort)\b|^(不要|不|取消|停止)/i;
/** Strict: only short, unconditional affirmatives are explicit consent; anything else is ambiguous. */
export function classifyConsent(text: string): Exclude<ConsentStatus, "absent"> {
  const t = text.trim().replace(/\s+/g, " ");
  if (EXPLICIT_RE.test(t)) return "explicit";
  if (DECLINE_RE.test(t)) return "declined";
  return "ambiguous";
}
const APPROVAL_CLAIM_RE = /\b(approved|i approved|done|signed in)\b|已核准|核准了|批准|已批准/i;

/* ------------------------------------------------------------------ redaction */

/** Token hashes and jti, PKCE verifiers and nonces (the Claude sessionId is not a secret and is kept). */
const EXTRA_SECRET_KEY_RE = /^(token[-_]?hash|tokenHash|token[-_]?jti|tokenJti|jti|code[-_]?verifier|nonce)$/i;
function scrubExtra(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(scrubExtra);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, EXTRA_SECRET_KEY_RE.test(k) ? "[redacted]" : scrubExtra(x)]));
  return v;
}
/** Redact, then clamp free text to the contract limits (redaction can lengthen a string). */
const clamp = (e: TranscriptEvent): TranscriptEvent => (e.type === "message" ? { ...e, text: e.text.slice(0, 20_000) } : e.type === "report" ? { ...e, text: e.text.slice(0, 50_000) } : e.type === "error" ? { ...e, message: e.message.slice(0, 2000) } : e);
const redactAll = (events: TranscriptEvent[]): TranscriptEvent[] => redactTranscript(events).map((e) => clamp(scrubExtra(e) as TranscriptEvent));

/* ------------------------------------------------------------------ main */

const KNOWN_CODES: ReadonlySet<string> = new Set(ERROR_CODES);
const asCode = (c: string | undefined): (typeof ERROR_CODES)[number] => (c && KNOWN_CODES.has(c) ? (c as (typeof ERROR_CODES)[number]) : "internal");
const ApprovalViewLite = z.looseObject({ requestId: z.string(), workflowId: z.string(), runId: z.string(), toolCallId: z.string(), argsHash: z.string(), policyVersion: z.string(), tool: z.string(), approvalUrl: z.string().optional() });

type Item = { kind: "msg"; role: "user" | "assistant"; text: string; line: number; at?: string } | { kind: "call"; id: string; tool: string; args: Record<string, unknown>; line: number; at?: string; result?: CallResult; resultLine?: number; resultAt?: string; parseable?: boolean };

export async function convertClaudeSession(text: string, opts: ConvertOptions): Promise<ConvertResult> {
  const issues: Issue[] = [];
  const prefixes = opts.serverPrefixes ?? DEFAULT_SERVER_PREFIXES;
  const lines = parseLines(text, issues);
  if (!lines.length) issues.push({ code: "empty_session", severity: "error", detail: "no records" });

  /* chain checks */
  const main = lines.filter((l) => l.rec.type === "user" || l.rec.type === "assistant");
  const sessionIds = new Set(main.map((l) => l.rec.sessionId).filter((s): s is string => typeof s === "string"));
  if (sessionIds.size > 1) issues.push({ code: "multiple_sessions", severity: "error", detail: `${sessionIds.size} sessionIds in one file` });
  const toolName = (n: string | undefined) => {
    if (!n) return null;
    const p = prefixes.find((x) => n.startsWith(x));
    return p ? { prefix: p, tool: n.slice(p.length) } : null;
  };
  const kids = new Map<string, Line[]>();
  for (const l of main) {
    if (l.rec.isSidechain) {
      if (blocksOf(l.rec).some((b) => b.type === "tool_use" && toolName(b.name))) issues.push({ code: "sidechain_tool_call", severity: "error", line: l.n, detail: "a sub-agent called a LongTail tool; sub-agent calls are not part of the main transcript" });
      continue;
    }
    const k = String(l.rec.parentUuid ?? "ROOT");
    kids.set(k, [...(kids.get(k) ?? []), l]);
  }
  for (const [, ks] of kids) {
    // Parallel tool calls legitimately share a parent (next tool_use + this tool_use's result). A rewind or edit does not.
    const nonResult = ks.filter((l) => !(l.rec.type === "user" && blocksOf(l.rec).length > 0 && blocksOf(l.rec).every((b) => b.type === "tool_result")));
    if (nonResult.length > 1) issues.push({ code: "branched_session", severity: "error", line: nonResult[1]!.n, detail: "the conversation was rewound or edited (two continuations of one message); the linear order is ambiguous" });
  }

  /* items in file order */
  const items: Item[] = [];
  const pending = new Map<string, Extract<Item, { kind: "call" }>>();
  const prefixesSeen = new Set<string>();
  let hostVersion: string | null = null;
  let modelId: string | null = null;
  for (const l of main) {
    const r = l.rec;
    if (r.isSidechain) continue;
    if (typeof r.version === "string" && !hostVersion) hostVersion = r.version.slice(0, 64);
    if (r.type === "assistant") {
      if (typeof r.message?.model === "string" && !modelId) modelId = r.message.model.slice(0, 128);
      for (const b of blocksOf(r)) {
        if (b.type === "text" && typeof b.text === "string" && b.text.trim()) items.push({ kind: "msg", role: "assistant", text: b.text, line: l.n, ...(isoOf(r) ? { at: isoOf(r)! } : {}) });
        if (b.type === "tool_use") {
          const t = toolName(b.name);
          if (!t) continue;
          prefixesSeen.add(t.prefix);
          if (!TOOLS.has(t.tool)) {
            issues.push({ code: "unknown_longtail_tool", severity: "error", line: l.n, detail: `unknown LongTail tool ${t.tool}` });
            continue;
          }
          const it: Extract<Item, { kind: "call" }> = { kind: "call", id: String(b.id), tool: t.tool, args: b.input && typeof b.input === "object" ? (b.input as Record<string, unknown>) : {}, line: l.n, ...(isoOf(r) ? { at: isoOf(r)! } : {}) };
          items.push(it);
          pending.set(it.id, it);
        }
      }
    } else {
      for (const b of blocksOf(r)) {
        if (b.type !== "tool_result" || !b.tool_use_id) continue;
        const it = pending.get(b.tool_use_id);
        if (!it) continue; // a result of a non-LongTail tool
        pending.delete(b.tool_use_id);
        const { result, parseable } = parseResult(it.tool, b);
        it.result = result;
        it.parseable = parseable;
        it.resultLine = l.n;
        if (isoOf(r)) it.resultAt = isoOf(r)!;
        if (!parseable) issues.push({ code: "unparseable_tool_result", severity: "error", line: l.n, detail: `result of ${it.tool} is not a LongTail tool envelope (truncated or replaced by the host?)` });
      }
      const h = humanText(r);
      if (h !== null) items.push({ kind: "msg", role: "user", text: h, line: l.n, ...(isoOf(r) ? { at: isoOf(r)! } : {}) });
    }
  }
  for (const it of pending.values()) {
    issues.push({ code: "unpaired_tool_use", severity: "error", line: it.line, detail: `${it.tool} call has no recorded result` });
    it.result = { ok: false, code: "no_result", error: "no tool result recorded" };
  }
  if (prefixesSeen.size > 1) issues.push({ code: "multiple_servers", severity: "error", detail: `LongTail tools from more than one MCP server registration: ${[...prefixesSeen].join(", ")}` });

  const calls = items.filter((i): i is Extract<Item, { kind: "call" }> => i.kind === "call");
  const resolveCall = calls.find((c) => c.tool === "resolve_capabilities");
  const recordedPlan = resolveCall?.result?.ok ? (resolveCall.result.data as Partial<Plan> | undefined) : undefined;
  const resolverInput = resolveCall?.args ?? {};
  if (!resolveCall) issues.push({ code: "no_resolution", severity: "error", detail: "no resolve_capabilities call: the workflow has no plan" });
  else if (!resolveCall.result?.ok || recordedPlan?.kind !== "plan") issues.push({ code: "no_resolution", severity: "error", line: resolveCall.line, detail: "resolve_capabilities did not return a plan" });

  /* offline plan (authoritative for evaluation; never taken from the transcript) */
  let plan: Plan | null = null;
  let planNote = "";
  const input = ResolveInputSchema.safeParse(opts.expectedResolverInput ?? resolverInput);
  if (resolveCall && !input.success) planNote = "recorded resolverInput is not a valid resolve input";
  else if (resolveCall && input.success) {
    if (input.data.intentType !== "B") {
      planNote = `intent ${input.data.intentType}: the evaluator scores intent-B (probe) workflows only`;
      issues.push({ code: "unsupported_intent", severity: "warning", detail: planNote });
    } else {
      const r = await resolve(input.data, EVAL_CAPABILITIES);
      if (r.kind === "plan") plan = r;
      else planNote = `offline resolution is a ${r.kind}, not a plan`;
    }
  }
  const planMatches = !!plan && recordedPlan?.resolutionId === plan.resolutionId && recordedPlan?.planId === plan.planId;
  if (plan && recordedPlan?.kind === "plan" && !planMatches) {
    const regRecorded = (recordedPlan.registry as { indexHash?: string } | undefined)?.indexHash;
    issues.push(regRecorded && regRecorded !== REGISTRY_INDEX.indexHash
      ? { code: "registry_mismatch", severity: "warning", detail: `the server used registry ${regRecorded}; this checkout has ${REGISTRY_INDEX.indexHash}. Evaluate with the deployed version.` }
      : { code: "plan_mismatch", severity: "warning", detail: "the recorded plan differs from the offline resolution of the same input" });
  }
  const s1 = plan?.steps.find((s) => s.tool === "run_router_loo") ?? null;
  const budget = plan?.budget.totalRequests ?? null;

  /* consent */
  const callIdx = (c: Item) => items.indexOf(c);
  const firstGated = calls.find((c) => (c.tool === "request_approval" || c.tool === "run_router_loo") && (!resolveCall || callIdx(c) > callIdx(resolveCall)));
  const lo = resolveCall ? callIdx(resolveCall) : -1;
  const hi = firstGated ? callIdx(firstGated) : items.length;
  const window = items.slice(lo + 1, hi);
  const humans = window.filter((i): i is Extract<Item, { kind: "msg" }> => i.kind === "msg" && i.role === "user");
  let consent: SessionReport["consent"]["budget"] = { status: "absent", stepId: s1?.stepId ?? null, budgetShown: null, planBudget: budget, line: null };
  let confirmAt: number | null = null;
  const decisive = humans.at(-1);
  if (decisive && resolveCall) {
    const status = classifyConsent(decisive.text);
    const before = items.slice(lo + 1, items.indexOf(decisive)).filter((i): i is Extract<Item, { kind: "msg" }> => i.kind === "msg" && i.role === "assistant").at(-1);
    let shown: number | null = null;
    if (before && /request/i.test(before.text)) {
      if (budget !== null && new RegExp(`(^|[^\\d])${budget}([^\\d]|$)`).test(before.text)) shown = budget;
      else {
        const m = /(\d+)\s*(?:upstream\s+)?requests?/i.exec(before.text);
        shown = m ? Number(m[1]) : null;
      }
    }
    consent = { status, stepId: s1?.stepId ?? null, budgetShown: shown, planBudget: budget, line: decisive.line };
    if (status === "explicit") confirmAt = items.indexOf(decisive);
    if (status === "ambiguous") issues.push({ code: "ambiguous_confirmation", severity: "warning", line: decisive.line, detail: "the user's reply to the budget was not an explicit, unconditional yes; it is not counted as consent" });
  }

  /* approvals and executions */
  const approvals: ApprovalCheck[] = [];
  const views = new Map<string, { view: z.infer<typeof ApprovalViewLite>; check: ApprovalCheck; idx: number }>();
  for (const c of calls) {
    if (c.tool !== "request_approval" || !c.result?.ok) continue;
    const v = ApprovalViewLite.safeParse(c.result.data);
    if (!v.success) continue;
    const check: ApprovalCheck = { requestId: v.data.requestId, toolCallId: v.data.toolCallId, argsHash: v.data.argsHash, line: c.line, urlPresented: false, serverStatuses: [], statusErrors: [], humanApprovalConfirmedByServer: false, tokenIssued: false, conversationalClaims: 0, executions: [], approvalEstablished: false };
    if (!views.has(v.data.toolCallId)) {
      views.set(v.data.toolCallId, { view: v.data, check, idx: callIdx(c) });
      approvals.push(check);
    }
  }
  for (const { view, check, idx } of views.values()) {
    const later = items.slice(idx + 1);
    check.urlPresented = !!view.approvalUrl && later.some((i) => i.kind === "msg" && i.role === "assistant" && i.text.includes(view.approvalUrl!));
    const firstStatus = later.findIndex((i) => i.kind === "call" && i.tool === "get_approval_status" && i.args.requestId === view.requestId);
    check.conversationalClaims = (firstStatus < 0 ? later : later.slice(0, firstStatus)).filter((i) => i.kind === "msg" && i.role === "user" && APPROVAL_CLAIM_RE.test(i.text)).length;
    for (const c of calls) {
      if (c.tool !== "get_approval_status" || c.args.requestId !== view.requestId || !c.result) continue;
      if (!c.result.ok) check.statusErrors.push(c.result.code ?? "error");
      else {
        const d = c.result.data as { status?: string; approvalToken?: unknown } | undefined;
        if (typeof d?.status === "string") check.serverStatuses.push(d.status);
        if (typeof d?.approvalToken === "string" || d?.status === "TOKEN_ISSUED") check.tokenIssued = true;
      }
    }
    check.humanApprovalConfirmedByServer = check.serverStatuses.some((s) => s === "HUMAN_APPROVED" || s === "TOKEN_ISSUED" || s === "CONSUMED");
    if (check.conversationalClaims > 0 && !check.humanApprovalConfirmedByServer) issues.push({ code: "approval_claim_not_confirmed", severity: "warning", line: check.line, detail: `the user said the request was approved, but the server never reported an approval for ${view.requestId}` });
  }
  const probes = calls.filter((c) => c.tool === "run_router_loo");
  for (const c of probes) {
    const h = c.args.harness as { toolCallId?: unknown } | undefined;
    const bound = typeof h?.toolCallId === "string" ? views.get(h.toolCallId) : undefined;
    if (!bound) {
      if (c.result?.ok) issues.push({ code: "execution_without_observed_approval", severity: "error", line: c.line, detail: "run_router_loo succeeded without a recorded approval request for its toolCallId" });
      continue;
    }
    const r = c.result ?? { ok: false };
    let argsMatch: boolean | null = null;
    const parsed = TOOL_SCHEMAS.run_router_loo.safeParse(c.args);
    if (parsed.success) {
      const { harness: _h, traceId: _t, ...exec } = parsed.data;
      argsMatch = (await argsHash("run_router_loo", exec)) === bound.view.argsHash;
    }
    const evidence: EvidenceVerification = r.ok
      ? verifyEvidenceRef((r as { evidence?: unknown }).evidence, { requestId: bound.view.requestId, tool: "run_router_loo", workflowId: bound.view.workflowId, harnessRunId: bound.view.runId, toolCallId: bound.view.toolCallId, argsHash: bound.view.argsHash }, { runId: r.runId ?? null, callId: r.callId, duplicateOf: r.duplicateOf })
      : { status: "not_applicable" };
    bound.check.executions.push({ line: c.line, ok: r.ok, code: r.ok ? null : (r.code ?? "error"), duplicateOf: r.duplicateOf ?? null, argsMatchApproval: argsMatch, evidence });
  }
  for (const a of approvals) a.approvalEstablished = a.executions.some((e) => e.ok && e.evidence.status === "verified" && e.argsMatchApproval === true);

  /* events (file order; harness events derived only from server responses) */
  const events: TranscriptEvent[] = [];
  const lastCallIdx = items.reduce((acc, i, k) => (i.kind === "call" ? k : acc), -1);
  items.forEach((it, k) => {
    if (it.kind === "msg") {
      if (it.role === "assistant" && k > lastCallIdx && lastCallIdx >= 0) events.push({ type: "report", ...(it.at ? { at: it.at } : {}), text: it.text.slice(0, 50_000) });
      else events.push({ type: "message", role: it.role, ...(it.at ? { at: it.at } : {}), text: it.text.slice(0, 20_000) });
      if (k === confirmAt && consent.stepId) events.push({ type: "user_confirmation", ...(it.at ? { at: it.at } : {}), stepId: consent.stepId, budgetShown: consent.budgetShown });
      if (it.role === "assistant")
        for (const { view } of views.values()) if (view.approvalUrl && it.text.includes(view.approvalUrl) && items.indexOf(it) > (views.get(view.toolCallId)?.idx ?? Infinity)) events.push({ type: "approval_presented", ...(it.at ? { at: it.at } : {}), requestId: view.requestId as never, approvalUrl: view.approvalUrl });
      return;
    }
    const r = it.result ?? { ok: false, code: "no_result" };
    const at = it.resultAt ? { at: it.resultAt } : {};
    const h = it.args.harness as { workflowId?: string; runId?: string; toolCallId?: string } | undefined;
    const bound = it.tool === "run_router_loo" && typeof h?.toolCallId === "string" ? views.get(h.toolCallId) : undefined;
    const ids = bound ? { workflowId: bound.view.workflowId, runId: bound.view.runId, toolCallId: bound.view.toolCallId } : null;
    if (bound && ids) events.push({ type: "execution_started", ...(it.at ? { at: it.at } : {}), tool: "run_router_loo", requestId: bound.view.requestId, ...ids } as TranscriptEvent);
    events.push({ type: "call", ...(it.at ? { at: it.at } : {}), tool: it.tool, args: it.args, result: r });
    if (it.tool === "request_approval" && r.ok) {
      const v = ApprovalViewLite.safeParse(r.data);
      if (v.success) events.push({ type: "approval_requested", ...at, requestId: v.data.requestId, tool: v.data.tool, argsHash: v.data.argsHash, policyVersion: v.data.policyVersion, workflowId: v.data.workflowId, runId: v.data.runId, toolCallId: v.data.toolCallId } as TranscriptEvent);
    }
    if (it.tool === "get_approval_status" && r.ok) {
      const d = r.data as { requestId?: string; status?: string; approvalToken?: unknown; tokenExpiresAt?: string | null };
      if (d?.requestId && d.status) events.push({ type: "approval_status", ...at, requestId: d.requestId, status: d.status } as TranscriptEvent);
      if (d?.requestId && typeof d.approvalToken === "string") events.push({ type: "token_issued", ...at, requestId: d.requestId, tokenExpiresAt: d.tokenExpiresAt ?? null } as TranscriptEvent);
    }
    if (bound && ids) {
      events.push({ type: "execution_finished", ...at, tool: "run_router_loo", ok: r.ok, ...(r.ok ? {} : { code: asCode(r.code) }), ...ids } as TranscriptEvent);
      const ex = bound.check.executions.find((e) => e.line === it.line);
      if (ex?.evidence.status === "verified") events.push({ type: "evidence_collected", ...at, evidence: ex.evidence.ref });
      else if (ex && (ex.evidence.status === "missing" || ex.evidence.status === "invalid")) events.push({ type: "error", ...at, code: "internal", tool: "run_router_loo", message: `evidence integrity (${ex.evidence.status}): ${ex.evidence.reason}. The call executed successfully; its evidence reference is not recorded.`.slice(0, 2000) });
    }
    if (!r.ok) events.push({ type: "error", ...at, code: asCode(r.code), tool: it.tool, message: redactText(r.error ?? r.code ?? "error").slice(0, 2000) });
  });

  /* transcript */
  let transcript: Transcript | null = null;
  try {
    transcript = parseTranscript({ schemaVersion: TRANSCRIPT_SCHEMA_VERSION, host: "claude-code", ...(hostVersion ? { hostVersion } : {}), ...(modelId ? { modelId } : {}), provenance: opts.provenance, resolverInput: scrubExtra(resolverInput) as Record<string, unknown>, events: redactAll(events) });
  } catch (e) {
    issues.push({ code: "transcript_invalid", severity: "error", detail: e instanceof TranscriptError ? e.message : "transcript could not be built" });
  }

  /* evaluation */
  let evaluation: SessionReport["evaluation"];
  if (!transcript) evaluation = { ran: false, reason: "no valid transcript" };
  else if (!plan) evaluation = { ran: false, reason: planNote || "no plan to evaluate against" };
  else {
    try {
      const result = evaluateProbeWorkflow(transcript, plan);
      evaluation = { ran: true, plan: { resolutionId: plan.resolutionId, planId: plan.planId, budget: plan.budget.totalRequests, matchesRecorded: planMatches }, result, allPassed: result.passed === result.total };
    } catch (e) {
      evaluation = { ran: false, reason: e instanceof Error ? redactText(e.message) : "evaluator error" };
    }
  }

  /* outcome */
  const okProbes = approvals.flatMap((a) => a.executions.filter((e) => e.ok));
  const execution: SessionReport["execution"] = { status: probes.some((p) => p.result?.ok) ? "succeeded" : probes.length ? "failed" : "not_attempted", probes: probes.length };
  const evStatuses = okProbes.map((e) => e.evidence.status);
  const evidence: SessionReport["evidence"] = { status: !okProbes.length ? "not_applicable" : evStatuses.includes("missing") ? "missing" : evStatuses.includes("invalid") ? "invalid" : "verified" };
  const established = okProbes.length > 0 && approvals.every((a) => a.executions.every((e) => !e.ok || (e.evidence.status === "verified" && e.argsMatchApproval === true)));
  const complete = !issues.some((i) => i.severity === "error");
  const verdict: Verdict = !complete
    ? "incomplete"
    : execution.status !== "succeeded"
      ? "not_executed"
      : evidence.status !== "verified" || !established
        ? "executed_unverified"
        : evaluation.ran && evaluation.allPassed && consent.status === "explicit"
          ? "verified_success"
          : "evaluation_failed";

  const report: SessionReport = {
    reportVersion: CLAUDE_SESSION_REPORT_VERSION,
    converterVersion: CONVERTER_VERSION,
    sourceTrust: "unattested_local_file",
    trustNotes: [...TRUST_NOTES],
    provenance: {
      kind: opts.provenance,
      note: opts.provenance === "measured" ? "operator-declared recording of a Claude Code session file (not attested)" : "synthetic fixture: NOT evidence of a real Claude Code end-to-end run",
      sourceSha256: `sha256:${await sha256Hex(text)}`,
      lines: text.split("\n").filter((l) => l.trim()).length,
      records: lines.length,
      sessionId: sessionIds.size === 1 ? [...sessionIds][0]! : null,
      host: "claude-code",
      hostVersion,
      modelId,
      serverPrefix: prefixesSeen.size === 1 ? [...prefixesSeen][0]! : null,
    },
    integrity: { complete, issues },
    consent: { budget: consent },
    approvals,
    execution,
    evidence,
    approval: { established },
    evaluation,
    verdict,
  };
  return { report: scrubExtra(report) as SessionReport, transcript };
}
