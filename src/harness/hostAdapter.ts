/**
 * Host-adapter interface of the Shared Agent Harness (D32).
 *
 * A host adapter is the thin, host-specific edge (Claude Code, Codex, Grok Build, a simulated
 * test host). It owns ONLY:
 *   - host identity (descriptive; the server derives the authoritative host from the verified
 *     OAuth client id, never from this value);
 *   - init and config, credentials and connection (the host's own OAuth client for the one
 *     remote MCP backend);
 *   - tool discovery and invocation (MCP tools/list, tools/call);
 *   - transcript ingestion and presentation: converting the host's *native* records into the
 *     shared `longtail.transcript/v1` events (message, call, user_confirmation, report).
 * It must NOT implement workflow, approval, policy, methodology, evidence validation or
 * evaluation: those live in the shared core (server: policy.ts, workflow.ts, approval.ts,
 * gate.ts; offline: src/agentkit/evaluate.ts). In particular an adapter has no way to approve:
 * the only approval path is the human browser channel, so a host's "auto-approve" mode cannot
 * satisfy `approval: per_call`.
 *
 * This file has no Claude, Codex or Grok specific API.
 */
import { ERROR_CODES, redactTrace } from "../mcp/traces.ts";
import { HARNESS_SCHEMA_VERSION } from "./contracts.ts";
import { verifyEvidenceRef, type EvidenceVerification } from "./evidence.ts";
import type { TranscriptEvent } from "./transcript.ts";

export type { TranscriptEvent } from "./transcript.ts";

export interface HostIdentity {
  /** Free-form host family, e.g. "claude-code", "codex", "grok-build", "simulated". Descriptive only. */
  kind: string;
  version?: string;
}

export interface HostAdapterConfig {
  /** The one remote MCP endpoint (no second backend). */
  endpoint: string;
  scopes: readonly string[];
}

export interface HostToolDescriptor {
  name: string;
  description: string;
  inputSchema: unknown;
}

export interface HostAdapter {
  identity(): HostIdentity;
  init(config: HostAdapterConfig): Promise<void>;
  /** Establish credentials and the connection (host-owned OAuth). */
  connect(): Promise<void>;
  listTools(): Promise<HostToolDescriptor[]>;
  /** Invoke one tool by its bare name; returns the parsed tool result envelope. */
  invoke(tool: string, args: unknown): Promise<HostToolResult>;
  /**
   * Parse the host's native transcript format into shared `longtail.transcript/v1` events.
   * Only host-native event types (message, call, user_confirmation, report); harness events come
   * from the shared core.
   */
  ingestTranscript(raw: string): TranscriptEvent[];
  /** Show text to the human in the host UI. */
  present(text: string): void;
}

export type HostToolResult = { ok: true; tool: string; runId: string | null; data: unknown; callId?: string; duplicateOf?: string; evidence?: unknown } | { ok: false; tool: string; code: string; error: string };

/**
 * Core transcript hygiene: approval tokens, JWTs, bearer credentials and secret-named fields
 * (approvalToken, access_token, ...) are redacted in every string of every event.
 */
export function redactTranscript(events: readonly TranscriptEvent[]): TranscriptEvent[] {
  return events.map((e) => redactTrace(e));
}

/** Where the shared core records harness events (in order). Default: discarded. */
export type TranscriptSink = (e: TranscriptEvent) => void;
const KNOWN_CODES: ReadonlySet<string> = new Set(ERROR_CODES);
const asCode = (c: string): (typeof ERROR_CODES)[number] => (KNOWN_CODES.has(c) ? (c as (typeof ERROR_CODES)[number]) : "internal");

/**
 * The human side of approval, as seen by the client: show the approval URL and wait until the
 * human says they decided. It cannot decide; the decision happens in the browser channel.
 */
export type HumanPrompt = (approvalUrl: string, description: string) => Promise<void>;

/**
 * `executed` means the gated call reached the server and returned `result` (which may be ok or a
 * tool error): execution is reported by `result.ok`. Evidence integrity is reported separately in
 * `evidence`: for a successful call it is `verified` only when the server's EvidenceRef matches
 * this call completely; `missing` or `invalid` is an evidence-integrity failure, NOT an
 * execution failure (the tool did run). A caller must treat only `result.ok && evidence.status ===
 * "verified"` as a fully successful, verified outcome (see `verifiedSuccess`).
 */
export type GatedRunOutcome =
  | { status: "executed"; result: HostToolResult; workflowId: string; runId: string; toolCallId: string; evidence: EvidenceVerification }
  | { status: "not_approved"; approvalStatus: string; workflowId: string; runId: string }
  | { status: "error"; code: string; error: string };

/**
 * Provider-independent client sequence for one per_call tool, usable with any HostAdapter:
 * request_approval → human prompt → get_approval_status (token once) → gated call.
 * The token is held in memory only for the one call and is never presented or logged.
 *
 * Harness events (approval_requested, approval_presented, approval_status, token_issued,
 * execution_started, execution_finished, evidence_collected, error) are emitted to `record` here,
 * by the shared core, with the same meaning for every host. `idempotencyKey` makes a network
 * retry of request_approval return the same request instead of opening a second one.
 */
export async function runGatedProbe(adapter: HostAdapter, args: Record<string, unknown>, human: HumanPrompt, extra: { traceId?: string; idempotencyKey?: string; record?: TranscriptSink; now?: () => number } = {}): Promise<GatedRunOutcome> {
  const record = extra.record ?? (() => {});
  const iso = () => new Date((extra.now ?? Date.now)()).toISOString();
  const fail = (code: string, error: string, tool?: string): GatedRunOutcome => {
    record({ type: "error", at: iso(), code: asCode(code), message: error.slice(0, 2000), ...(tool ? { tool } : {}) });
    return { status: "error", code, error };
  };
  const req = await adapter.invoke("request_approval", { tool: "run_router_loo", args, ...(extra.idempotencyKey ? { idempotencyKey: extra.idempotencyKey } : {}) });
  if (!req.ok) return fail(req.code, req.error, "request_approval");
  const v = req.data as { requestId: string; workflowId: string; runId: string; toolCallId: string; approvalUrl: string; description: string; schemaVersion: string; argsHash: string; policyVersion: string; tool: string };
  if (v.schemaVersion !== HARNESS_SCHEMA_VERSION) return fail("approval_invalid", `unsupported harness schema ${v.schemaVersion}`);
  const ids = { workflowId: v.workflowId, runId: v.runId, toolCallId: v.toolCallId };
  record({ type: "approval_requested", at: iso(), requestId: v.requestId, tool: v.tool, argsHash: v.argsHash, policyVersion: v.policyVersion, ...ids });
  record({ type: "approval_presented", at: iso(), requestId: v.requestId, approvalUrl: v.approvalUrl });
  await human(v.approvalUrl, v.description);
  const st = await adapter.invoke("get_approval_status", { requestId: v.requestId });
  if (!st.ok) return fail(st.code, st.error, "get_approval_status");
  const s = st.data as { status: "PENDING" | "HUMAN_APPROVED" | "TOKEN_ISSUED" | "CONSUMED" | "REJECTED" | "EXPIRED" | "REVOKED"; approvalToken?: string; tokenExpiresAt?: string | null };
  record({ type: "approval_status", at: iso(), requestId: v.requestId, status: s.status });
  if (!s.approvalToken) return { status: "not_approved", approvalStatus: s.status, workflowId: v.workflowId, runId: v.runId };
  record({ type: "token_issued", at: iso(), requestId: v.requestId, tokenExpiresAt: s.tokenExpiresAt ?? null });
  record({ type: "execution_started", at: iso(), tool: "run_router_loo", requestId: v.requestId, ...ids });
  const result = await adapter.invoke("run_router_loo", { ...args, ...(extra.traceId ? { traceId: extra.traceId } : {}), harness: { ...ids, approvalToken: s.approvalToken } });
  record({ type: "execution_finished", at: iso(), tool: "run_router_loo", ok: result.ok, ...(result.ok ? {} : { code: asCode(result.code) }), ...ids });
  const done = { status: "executed" as const, result, workflowId: v.workflowId, runId: v.runId, toolCallId: v.toolCallId };
  if (!result.ok) {
    fail(result.code, result.error, "run_router_loo");
    return { ...done, evidence: { status: "not_applicable" } };
  }
  // A successful gated call must carry the server's authoritative EvidenceRef. Verify every binding
  // field against the approval request and this result; record that exact object (never rebuilt,
  // never re-timestamped) only when verified. Otherwise report an evidence-integrity failure,
  // without turning the (successful) execution into a failure.
  const evidence = verifyEvidenceRef(result.evidence, { requestId: v.requestId, tool: "run_router_loo", workflowId: v.workflowId, harnessRunId: v.runId, toolCallId: v.toolCallId, argsHash: v.argsHash }, { runId: result.runId, callId: result.callId, duplicateOf: result.duplicateOf });
  if (evidence.status === "verified") record({ type: "evidence_collected", at: iso(), evidence: evidence.ref });
  else if (evidence.status === "missing" || evidence.status === "invalid") record({ type: "error", at: iso(), code: "internal", tool: "run_router_loo", message: `evidence integrity (${evidence.status}): ${evidence.reason}. The call executed successfully; its evidence reference is not recorded.`.slice(0, 2000) });
  return { ...done, evidence };
}

/** True only for a successful execution whose evidence reference was verified. */
export function verifiedSuccess(o: GatedRunOutcome): boolean {
  return o.status === "executed" && o.result.ok && o.evidence.status === "verified";
}
