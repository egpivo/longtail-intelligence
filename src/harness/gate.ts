/**
 * HarnessGate: the execution boundary that joins the policy engine, the workflow engine and the
 * approval manager in front of the existing ResearchProvider (D32). One instance lives in the
 * McpResearchState Durable Object (production) next to the journal, receipts and limiter, so
 * there is one backend and one state store.
 *
 * Gated execution of a per_call tool:
 *   policy.evaluate → (require_approval) → hash the presented token → consume() atomically
 *   → workflow waiting_approval → executing → run the tool → finish() → completed | failed.
 * An exact retry of the same toolCallId returns the recorded result; nothing is executed twice.
 *
 * Evidence: when a gated call returns a journal run, the gate creates the one authoritative
 * EvidenceRef (longtail.evidence/v1, server clock), stores it on the run record and returns it in
 * the tool result as `evidence`. The recorded result (returned to an exact retry) contains the
 * same object, so every reader sees the identical reference. Clients record it as is.
 */
import { z } from "zod";
import { ApprovalManager, freshToken, IDEMPOTENCY_KEY_RE, STALE_EXECUTION_MS } from "./approval.ts";
import { evidenceFromResult } from "./evidence.ts";
import { argsHash, canonicalArgs, HarnessBindingSchema, HarnessError, publicView, tokenHash, WORKFLOW_ID_RE, HARNESS_RUN_ID_RE, type ApprovalRecord, type HarnessExecBinding, type HarnessErrorCode } from "./contracts.ts";
import type { PolicyEngine } from "./policy.ts";
import { WorkflowEngine } from "./workflow.ts";
import type { SyncKv } from "../mcp/kvStore.ts";

export interface GatePrincipal {
  id: string;
  capabilities: readonly string[];
  host: string;
  /** Public origin of this server, derived server-side from the request URL; used for approvalUrl. */
  origin?: string;
}

export const RequestApprovalInputSchema = z
  .object({
    tool: z.literal("run_router_loo").describe("The gated tool to run. Only tools whose policy is approval: per_call can be requested."),
    args: z.record(z.string(), z.unknown()).describe("The exact run_router_loo arguments you will execute (without harness and traceId)."),
    workflowId: z.string().regex(WORKFLOW_ID_RE).optional().describe("Reuse an existing workflow; omitted = the server creates one."),
    runId: z.string().regex(HARNESS_RUN_ID_RE).optional().describe("Reuse an existing harness run of yours (state running); omitted = the server starts one."),
    idempotencyKey: z.string().regex(IDEMPOTENCY_KEY_RE).optional().describe("Optional retry key (8–64 chars [A-Za-z0-9_-]), scoped to your principal. Resending the same key with the same tool and args (and workflowId/runId, if given) returns the same approval request instead of opening a new one; the same key with a different call is approval_mismatch. Without a key every call opens a new request."),
  })
  .strict();

export const GetApprovalStatusInputSchema = z.object({ requestId: z.string().regex(/^apr_[0-9a-f]{32}$/) }).strict();

export type GateResult = { ok: true; data: unknown } | { ok: false; code: HarnessErrorCode; error: string };

export class HarnessGate {
  readonly approvals: ApprovalManager;
  readonly workflow: WorkflowEngine;
  readonly policy: PolicyEngine;
  /** The human approval channel is configured (src/harness/humanApproval.ts). false → fail closed. */
  private readonly enabled: boolean;
  private readonly now: () => number;

  constructor(o: { kv: SyncKv; policy: PolicyEngine; enabled: boolean; now?: () => number }) {
    this.now = o.now ?? Date.now;
    this.policy = o.policy;
    this.approvals = new ApprovalManager(o.kv, o.policy, o.now);
    this.workflow = new WorkflowEngine(o.kv, o.now);
    this.enabled = o.enabled;
  }

  get configured(): boolean {
    return this.enabled;
  }

  /**
   * Agent: request human approval for one gated call. `normalizedArgs` are the tool's args after
   * its own schema (defaults applied); `describe` builds the server-side human-readable text.
   */
  async requestApproval(p: GatePrincipal, input: z.infer<typeof RequestApprovalInputSchema>, normalizedArgs: Record<string, unknown>, description: string): Promise<GateResult> {
    if (!this.enabled || !p.origin) return { ok: false, code: "approval_unavailable", error: "human approval channel is not configured on this server; gated tools are unavailable (fail closed)" };
    // All async work first: from here to the saved request the code is synchronous (atomic in the DO).
    const hash = await argsHash(input.tool, normalizedArgs);
    const view = (rec: ApprovalRecord) => ({ ok: true as const, data: { ...publicView(rec), approvalUrl: `${p.origin}/approvals/${rec.requestId}`, next: "Ask the user to open approvalUrl in their browser, sign in and approve. Then call get_approval_status; it returns approvalToken once. Pass it in run_router_loo.harness with workflowId, runId and toolCallId." } });
    try {
      if (input.idempotencyKey !== undefined) {
        const prior = this.approvals.findByIdempotencyKey(p.id, input.idempotencyKey);
        if (prior) {
          const same = prior.tool === input.tool && prior.argsHash === hash && prior.host === p.host && (input.workflowId === undefined || input.workflowId === prior.workflowId) && (input.runId === undefined || input.runId === prior.runId);
          if (!same) return { ok: false, code: "approval_mismatch", error: "idempotencyKey was already used for a different approval request; use a new key" };
          return view(prior);
        }
      }
      this.workflow.recoverInterrupted(STALE_EXECUTION_MS);
      let run = input.runId ? this.workflow.get(p.id, input.runId) : null;
      if (input.runId && !run) return { ok: false, code: "approval_invalid", error: `unknown run ${input.runId}` };
      if (run && input.workflowId && run.workflowId !== input.workflowId) return { ok: false, code: "approval_mismatch", error: "runId belongs to a different workflow" };
      if (run && run.host !== p.host) return { ok: false, code: "approval_mismatch", error: "runId belongs to a different host" };
      if (!run) {
        run = this.workflow.start(p.id, p.host, input.workflowId);
        run = this.workflow.transition(p.id, run.runId, "running");
      }
      if (run.state !== "running") return { ok: false, code: "illegal_transition", error: `run ${run.runId} is ${run.state}` };
      const toolCallId = this.workflow.newToolCall(p.id, run.runId);
      const binding = HarnessBindingSchema.parse({ workflowId: run.workflowId, runId: run.runId, toolCallId });
      const rec = this.approvals.request({ principalId: p.id, host: p.host, binding, tool: input.tool, canonicalArgs: canonicalArgs(normalizedArgs), argsHash: hash, description, capabilities: p.capabilities, ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}) });
      this.workflow.transition(p.id, run.runId, "waiting_approval", rec.requestId);
      return view(rec);
    } catch (e) {
      if (e instanceof HarnessError) return { ok: false, code: e.code, error: e.message };
      throw e;
    }
  }

  /** Agent: status of its own request; returns the token exactly once after human approval. */
  async approvalStatus(p: GatePrincipal, requestId: string): Promise<GateResult> {
    const fresh = await freshToken();
    try {
      const { record, token } = this.approvals.retrieveToken(requestId, p.id, p.host, fresh);
      if (record.status === "REJECTED" || record.status === "EXPIRED" || record.status === "REVOKED") this.closeRun(p.id, record.runId, record.status === "REJECTED" ? "rejected" : record.status === "EXPIRED" ? "expired" : "cancelled", record.status);
      return { ok: true, data: { ...publicView(record), ...(token ? { approvalToken: token, tokenNote: "Shown once. Single use. Do not store it in transcripts or files; pass it only in run_router_loo.harness.approvalToken." } : {}) } };
    } catch (e) {
      if (e instanceof HarnessError) return { ok: false, code: e.code, error: e.message };
      throw e;
    }
  }

  /**
   * Execute a gated call. Returns either the recorded result of an exact retry, a harness error,
   * or the result of `run()`, which is invoked at most once per consumed approval.
   */
  async execute<R extends { ok: boolean }>(p: GatePrincipal, tool: string, normalizedArgs: Record<string, unknown>, binding: HarnessExecBinding | undefined, run: () => Promise<R>): Promise<GateResult | { ok: true; result: R | unknown; recorded: boolean }> {
    const d = this.policy.evaluate(tool, p.capabilities);
    if (d.decision === "deny") return { ok: false, code: "policy_denied", error: d.reason };
    if (d.decision === "allow") return { ok: true, result: await run(), recorded: false };
    if (!this.enabled) return { ok: false, code: "approval_unavailable", error: "human approval channel is not configured on this server; gated tools are unavailable (fail closed)" };
    if (!binding) return { ok: false, code: "approval_required", error: `${tool} requires a server-side human approval for every call: call request_approval, have the user approve in the browser, retrieve the token with get_approval_status, then pass harness {workflowId, runId, toolCallId, approvalToken}` };
    const presented = await tokenHash(binding.approvalToken);
    const hash = await argsHash(tool, normalizedArgs);
    let outcome;
    try {
      // Synchronous from here until the record is CONSUMED: atomic in the Durable Object.
      outcome = this.approvals.consume(presented, { principalId: p.id, host: p.host, binding: { workflowId: binding.workflowId, runId: binding.runId, toolCallId: binding.toolCallId }, tool, argsHash: hash, capabilities: p.capabilities });
    } catch (e) {
      if (e instanceof HarnessError) return { ok: false, code: e.code, error: e.message };
      throw e;
    }
    if (outcome.kind === "recorded") return { ok: true, result: outcome.result, recorded: true };
    const rid = outcome.record.requestId;
    this.safeTransition(p.id, binding.runId, "executing");
    let r: R;
    try {
      r = await run();
    } catch (e) {
      this.approvals.finish(rid, false, { ok: false, tool, code: "internal", error: "internal error" });
      this.safeTransition(p.id, binding.runId, "failed", "execution error");
      throw e;
    }
    // The authoritative EvidenceRef (server clock): on the run record, in the result and in the
    // recorded result an exact retry gets. The journal and receipt references are unchanged.
    const evidence = evidenceFromResult(r as { ok: boolean; runId?: string | null; callId?: string; duplicateOf?: string }, { tool, argsHash: hash, workflowId: binding.workflowId, harnessRunId: binding.runId, toolCallId: binding.toolCallId, requestId: rid }, new Date(this.now()).toISOString());
    const out = (evidence ? { ...r, evidence } : r) as R;
    this.approvals.finish(rid, out.ok, out);
    if (evidence) {
      try {
        this.workflow.attachEvidence(p.id, binding.runId, evidence);
      } catch {
        // Bookkeeping only; the result and the journal record are unaffected.
      }
    }
    this.safeTransition(p.id, binding.runId, out.ok ? "completed" : "failed");
    return { ok: true, result: out, recorded: false };
  }

  private closeRun(principalId: string, runId: string, to: "rejected" | "expired" | "cancelled", reason: string) {
    const run = this.workflow.get(principalId, runId);
    if (run && run.state === "waiting_approval") this.workflow.transition(principalId, runId, to, reason);
  }

  private safeTransition(principalId: string, runId: string, to: "executing" | "completed" | "failed", reason?: string) {
    try {
      this.workflow.transition(principalId, runId, to, reason);
    } catch {
      // Run bookkeeping never changes an execution decision already made by the approval record.
    }
  }
}
