/**
 * Workflow run state machine of the Shared Agent Harness (D32). Provider-independent.
 *
 *   created → running → waiting_approval → executing → completed
 *   plus the terminal states rejected, expired, failed, cancelled, blocked.
 *
 * Transitions are a fixed table; anything else throws HarnessError("illegal_transition").
 * Runs are stored per principal in the same SyncKv as the approvals (Durable Object KV in
 * production), so run ids, tool-call ids and state survive Worker isolate restarts.
 * recoverInterrupted() moves runs stuck in `executing` past a deadline to `failed`
 * (reason "interrupted"); it never re-executes anything.
 */
import { z } from "zod";
import { principalKey, type SyncKv } from "../mcp/kvStore.ts";
import { EvidenceRefSchema, type EvidenceRef } from "./evidence.ts";
import { HARNESS_RUN_ID_RE, HARNESS_SCHEMA_VERSION, HarnessError, newHarnessRunId, newToolCallId, newWorkflowId, TOOL_CALL_ID_RE, WORKFLOW_ID_RE } from "./contracts.ts";

export const RUN_STATES = ["created", "running", "waiting_approval", "executing", "completed", "rejected", "expired", "failed", "cancelled", "blocked"] as const;
export type RunState = (typeof RUN_STATES)[number];
export const TERMINAL: ReadonlySet<RunState> = new Set(["completed", "rejected", "expired", "failed", "cancelled", "blocked"]);

export const TRANSITIONS: Readonly<Record<RunState, readonly RunState[]>> = {
  created: ["running", "cancelled", "blocked"],
  // running → executing directly for tools whose policy needs no approval
  running: ["waiting_approval", "executing", "completed", "failed", "cancelled", "blocked"],
  waiting_approval: ["executing", "rejected", "expired", "cancelled", "blocked"],
  // executing → running: the step finished and the run continues with its next step
  executing: ["running", "completed", "failed"],
  completed: [],
  rejected: [],
  expired: [],
  failed: [],
  cancelled: [],
  blocked: [],
};

export function canTransition(from: RunState, to: RunState): boolean {
  return TRANSITIONS[from].includes(to);
}

export const RunRecordSchema = z
  .object({
    schemaVersion: z.literal(HARNESS_SCHEMA_VERSION),
    workflowId: z.string().regex(WORKFLOW_ID_RE),
    runId: z.string().regex(HARNESS_RUN_ID_RE),
    principalId: z.string().min(1).max(160),
    host: z.string().max(140),
    state: z.enum(RUN_STATES),
    createdAt: z.string(),
    updatedAt: z.string(),
    toolCallIds: z.array(z.string().regex(TOOL_CALL_ID_RE)).max(64),
    history: z.array(z.object({ from: z.enum(RUN_STATES), to: z.enum(RUN_STATES), at: z.string(), reason: z.string().max(200).optional() }).strict()).max(128),
    /** `longtail.evidence/v1` links from this run's completed tool calls to the research journal. */
    evidence: z.array(EvidenceRefSchema).max(64).optional(),
  })
  .strict();
export type RunRecord = z.infer<typeof RunRecordSchema>;

export class WorkflowEngine {
  private readonly kv: SyncKv;
  private readonly now: () => number;
  constructor(kv: SyncKv, now: () => number = Date.now) {
    this.kv = kv;
    this.now = now;
  }

  private key = (principalId: string, runId: string) => `h:run:${principalKey(principalId)}:${runId}`;
  private iso = () => new Date(this.now()).toISOString();

  start(principalId: string, host: string, workflowId: string = newWorkflowId()): RunRecord {
    if (!WORKFLOW_ID_RE.test(workflowId)) throw new HarnessError("illegal_transition", "invalid workflowId");
    const at = this.iso();
    const r: RunRecord = { schemaVersion: HARNESS_SCHEMA_VERSION, workflowId, runId: newHarnessRunId(), principalId, host, state: "created", createdAt: at, updatedAt: at, toolCallIds: [], history: [] };
    this.kv.put(this.key(principalId, r.runId), RunRecordSchema.parse(r));
    return r;
  }

  get(principalId: string, runId: string): RunRecord | null {
    const raw = this.kv.get(this.key(principalId, runId));
    if (raw === undefined) return null;
    const r = RunRecordSchema.parse(raw);
    return r.principalId === principalId ? r : null; // isolation re-checked on the record itself
  }

  /** Allocate a unique tool-call id inside a run. */
  newToolCall(principalId: string, runId: string): string {
    const r = this.must(principalId, runId);
    if (TERMINAL.has(r.state)) throw new HarnessError("illegal_transition", `run ${runId} is ${r.state}`);
    const id = newToolCallId();
    r.toolCallIds.push(id);
    r.updatedAt = this.iso();
    this.kv.put(this.key(principalId, runId), RunRecordSchema.parse(r));
    return id;
  }

  transition(principalId: string, runId: string, to: RunState, reason?: string): RunRecord {
    const r = this.must(principalId, runId);
    if (!canTransition(r.state, to)) throw new HarnessError("illegal_transition", `illegal transition ${r.state} → ${to}`);
    const at = this.iso();
    r.history.push({ from: r.state, to, at, ...(reason ? { reason: reason.slice(0, 200) } : {}) });
    r.state = to;
    r.updatedAt = at;
    this.kv.put(this.key(principalId, runId), RunRecordSchema.parse(r));
    return r;
  }

  /** Link a completed tool call of this run to its journal evidence. */
  attachEvidence(principalId: string, runId: string, ref: EvidenceRef): RunRecord {
    const r = this.must(principalId, runId);
    if (ref.harnessRunId !== runId || ref.workflowId !== r.workflowId || !r.toolCallIds.includes(ref.toolCallId)) throw new HarnessError("illegal_transition", "evidence does not belong to this run");
    r.evidence = [...(r.evidence ?? []).filter((e) => e.toolCallId !== ref.toolCallId), EvidenceRefSchema.parse(ref)].slice(-64);
    r.updatedAt = this.iso();
    this.kv.put(this.key(principalId, runId), RunRecordSchema.parse(r));
    return r;
  }

  /** Mark runs left in `executing` for longer than staleMs as failed ("interrupted"). Never re-executes. */
  recoverInterrupted(staleMs: number): string[] {
    const out: string[] = [];
    for (const [k, raw] of this.kv.list({ prefix: "h:run:" })) {
      const p = RunRecordSchema.safeParse(raw);
      if (!p.success) continue;
      const r = p.data;
      if (r.state === "executing" && this.now() - Date.parse(r.updatedAt) > staleMs) {
        const at = this.iso();
        r.history.push({ from: "executing", to: "failed", at, reason: "interrupted" });
        r.state = "failed";
        r.updatedAt = at;
        this.kv.put(k, r);
        out.push(r.runId);
      }
    }
    return out;
  }

  private must(principalId: string, runId: string): RunRecord {
    const r = this.get(principalId, runId);
    if (!r) throw new HarnessError("illegal_transition", `unknown run ${runId}`);
    return r;
  }
}
