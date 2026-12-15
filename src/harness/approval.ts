/**
 * Server-side approval lifecycle of the Shared Agent Harness (D32).
 *
 *   REQUESTED → PENDING → HUMAN_APPROVED → TOKEN_ISSUED → CONSUMED
 *   terminal alternatives: REJECTED, EXPIRED, REVOKED
 *   presentation outcomes (audit events + error codes): INVALID, REPLAYED
 *
 * Who can do what:
 *   - the agent (MCP bearer token): request(), status()/retrieveToken() of its own requests,
 *     and present a token at execution (consume()). It can never decide.
 *   - the human (independent browser channel, src/harness/humanApproval.ts): decide() and
 *     revoke(), only with a fresh login whose `sub` equals the requester's.
 *
 * Tokens: 256-bit random, opaque, single use, short expiry. Generated when the requester first
 * retrieves an approved request, returned exactly once, and stored only as SHA-256. The token is
 * bound (through its stored hash → request record) to principal, host, workflowId, runId,
 * toolCallId, tool, argsHash, policyVersion, requestId, exp and jti.
 *
 * Atomicity: every mutating method is synchronous over SyncKv, with all async hashing done by the
 * caller beforehand. In a Durable Object, synchronous KV code without an await runs as one
 * uninterruptible unit, so check-and-consume cannot interleave with another consume.
 */
import { principalKey, type SyncKv } from "../mcp/kvStore.ts";
import { APPROVAL_REQUEST_ID_RE, ApprovalRecordSchema, HARNESS_SCHEMA_VERSION, HarnessError, newApprovalToken, randomHex, safeEqual, tokenHash, type ApprovalRecord, type ApprovalStatus, type HarnessBinding, type HarnessErrorCode } from "./contracts.ts";
import type { PolicyEngine } from "./policy.ts";

export const APPROVAL_TTL_MS = 10 * 60_000; // a pending/approved request must be decided and retrieved within 10 min
export const TOKEN_TTL_MS = 5 * 60_000; // an issued token must be presented within 5 min
/** At most this many *active* (PENDING, HUMAN_APPROVED, TOKEN_ISSUED, unexpired) requests per principal. */
export const MAX_PENDING_PER_PRINCIPAL = 5;
const ACTIVE_STATUSES: ReadonlySet<ApprovalStatus> = new Set(["PENDING", "HUMAN_APPROVED", "TOKEN_ISSUED"]);
/** An execution still "executing" after this long is treated as interrupted (the probe deadline is far shorter). */
export const STALE_EXECUTION_MS = 5 * 60_000;

export interface NewRequest {
  principalId: string;
  host: string;
  binding: HarnessBinding;
  tool: string;
  canonicalArgs: string;
  argsHash: string;
  description: string;
  capabilities: readonly string[];
  /** Client retry key: the same key returns the same request (see findByIdempotencyKey). */
  idempotencyKey?: string;
}

export const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{8,64}$/;

export type ConsumeOutcome =
  | { kind: "execute"; record: ApprovalRecord }
  /** Exact retry of the same toolCallId after it finished: return the recorded result, do not execute. */
  | { kind: "recorded"; record: ApprovalRecord; result: unknown };

/** Async half of token issuance: a fresh token and its hash, computed before the synchronous state change. */
export async function freshToken(): Promise<{ token: string; hash: string }> {
  const token = newApprovalToken();
  return { token, hash: await tokenHash(token) };
}

export class ApprovalManager {
  private readonly kv: SyncKv;
  private readonly policy: PolicyEngine;
  private readonly now: () => number;
  constructor(kv: SyncKv, policy: PolicyEngine, now: () => number = Date.now) {
    this.kv = kv;
    this.policy = policy;
    this.now = now;
  }

  private rKey = (id: string) => `h:apr:${id}`;
  private tcKey = (principalId: string, toolCallId: string) => `h:tc:${principalKey(principalId)}:${toolCallId}`;
  private hKey = (hash: string) => `h:tok:${hash}`;
  private iKey = (principalId: string, key: string) => `h:idem:${principalKey(principalId)}:${key}`;
  private iso = (ms = this.now()) => new Date(ms).toISOString();

  private load(id: string): ApprovalRecord | null {
    if (!APPROVAL_REQUEST_ID_RE.test(id)) return null;
    const raw = this.kv.get(this.rKey(id));
    if (raw === undefined) return null;
    return this.expire(ApprovalRecordSchema.parse(raw));
  }

  private save(r: ApprovalRecord) {
    this.kv.put(this.rKey(r.requestId), ApprovalRecordSchema.parse(r));
  }

  private event(r: ApprovalRecord, status: ApprovalStatus, by: "agent" | "human" | "server", note?: string) {
    if (r.events.length >= 64) r.events.splice(1, 1);
    r.events.push({ at: this.iso(), status, by, ...(note ? { note: note.slice(0, 200) } : {}) });
  }

  /** Apply time-based expiry lazily on every read. */
  private expire(r: ApprovalRecord): ApprovalRecord {
    const t = this.now();
    const pendingLike = r.status === "PENDING" || r.status === "HUMAN_APPROVED";
    const tokenDead = r.status === "TOKEN_ISSUED" && r.tokenExpiresAt !== null && t > Date.parse(r.tokenExpiresAt);
    if ((pendingLike && t > Date.parse(r.expiresAt)) || tokenDead) {
      r.status = "EXPIRED";
      this.event(r, "EXPIRED", "server");
      this.save(r);
    }
    return r;
  }

  /** Agent: create (or idempotently return) the approval request for one tool call. */
  request(n: NewRequest): ApprovalRecord {
    const d = this.policy.evaluate(n.tool, n.capabilities);
    if (d.decision !== "require_approval") throw new HarnessError("policy_denied", d.decision === "deny" ? d.reason : `tool "${n.tool}" does not require approval`);
    const existingId = this.kv.get(this.tcKey(n.principalId, n.binding.toolCallId));
    if (typeof existingId === "string") {
      const r = this.load(existingId);
      if (r && r.principalId === n.principalId && r.argsHash === n.argsHash && r.tool === n.tool && r.workflowId === n.binding.workflowId && r.runId === n.binding.runId && r.host === n.host) return r;
      throw new HarnessError("approval_mismatch", `toolCallId ${n.binding.toolCallId} already has a different approval request; allocate a new tool call`);
    }
    // Active = could still lead to an execution: PENDING, HUMAN_APPROVED or TOKEN_ISSUED. expire()
    // applies the same time rules as every read (request expiry; token expiry for TOKEN_ISSUED), so
    // expired records never count. CONSUMED, REJECTED, REVOKED and EXPIRED are closed.
    let pending = 0;
    for (const [, raw] of this.kv.list({ prefix: "h:apr:" })) {
      const p = ApprovalRecordSchema.safeParse(raw);
      if (!p.success || p.data.principalId !== n.principalId) continue;
      if (ACTIVE_STATUSES.has(this.expire(p.data).status)) pending++;
    }
    if (pending >= MAX_PENDING_PER_PRINCIPAL) throw new HarnessError("approval_pending", `at most ${MAX_PENDING_PER_PRINCIPAL} open approval requests per principal`);
    const at = this.iso();
    const r: ApprovalRecord = {
      schemaVersion: HARNESS_SCHEMA_VERSION,
      requestId: `apr_${randomHex(16)}`,
      principalId: n.principalId,
      host: n.host,
      workflowId: n.binding.workflowId,
      runId: n.binding.runId,
      toolCallId: n.binding.toolCallId,
      tool: n.tool,
      canonicalArgs: n.canonicalArgs,
      argsHash: n.argsHash,
      policyVersion: d.policyVersion,
      description: n.description,
      requestedAt: at,
      expiresAt: this.iso(this.now() + APPROVAL_TTL_MS),
      status: "PENDING",
      decidedBy: null,
      decidedAt: null,
      tokenHash: null,
      tokenJti: null,
      tokenExpiresAt: null,
      consumedAt: null,
      execution: null,
      events: [],
    };
    this.event(r, "REQUESTED", "agent");
    this.event(r, "PENDING", "server");
    this.save(r);
    this.kv.put(this.tcKey(n.principalId, n.binding.toolCallId), r.requestId);
    if (n.idempotencyKey !== undefined && IDEMPOTENCY_KEY_RE.test(n.idempotencyKey)) this.kv.put(this.iKey(n.principalId, n.idempotencyKey), r.requestId);
    return r;
  }

  /** The request this principal created earlier with the same idempotency key, if any. */
  findByIdempotencyKey(principalId: string, key: string): ApprovalRecord | null {
    if (!IDEMPOTENCY_KEY_RE.test(key)) return null;
    const id = this.kv.get(this.iKey(principalId, key));
    if (typeof id !== "string") return null;
    const r = this.load(id);
    return r && r.principalId === principalId ? r : null;
  }

  /**
   * Whether a human could still act on this request (decide or revoke). Used before any sign-in,
   * so it reveals nothing beyond "an open request with this unguessable 128-bit id exists".
   */
  humanActionable(requestId: string): boolean {
    const r = this.load(requestId);
    return r !== null && (r.status === "PENDING" || r.status === "HUMAN_APPROVED" || r.status === "TOKEN_ISSUED");
  }

  /** Read a request as its requester (agent) or as the matching human. Other principals get null. */
  get(requestId: string, principalId: string): ApprovalRecord | null {
    const r = this.load(requestId);
    return r && r.principalId === principalId ? r : null;
  }

  /**
   * Human: approve or reject. Callers must have authenticated the human through the independent
   * browser channel; `humanPrincipalId` is `remote:<sub>` from that channel's ID token.
   */
  decide(requestId: string, humanPrincipalId: string, decision: "approve" | "reject"): ApprovalRecord {
    const r = this.load(requestId);
    if (!r || r.principalId !== humanPrincipalId) throw new HarnessError("approval_invalid", "unknown approval request");
    if (r.status !== "PENDING") throw new HarnessError(r.status === "EXPIRED" ? "approval_expired" : "illegal_transition", `request is ${r.status}`);
    const at = this.iso();
    r.status = decision === "approve" ? "HUMAN_APPROVED" : "REJECTED";
    r.decidedBy = "human";
    r.decidedAt = at;
    this.event(r, r.status, "human");
    this.save(r);
    return r;
  }

  /** Human: revoke an approval that has not been consumed yet. */
  revoke(requestId: string, humanPrincipalId: string): ApprovalRecord {
    const r = this.load(requestId);
    if (!r || r.principalId !== humanPrincipalId) throw new HarnessError("approval_invalid", "unknown approval request");
    if (!["PENDING", "HUMAN_APPROVED", "TOKEN_ISSUED"].includes(r.status)) throw new HarnessError("illegal_transition", `request is ${r.status}`);
    r.status = "REVOKED";
    this.event(r, "REVOKED", "human");
    this.save(r);
    return r;
  }

  /**
   * Agent: status, and the token exactly once. Only the original requester (same principal and
   * same host) can retrieve it. The token is generated here and only its hash is stored.
   */
  retrieveToken(requestId: string, principalId: string, host: string, fresh: { token: string; hash: string }): { record: ApprovalRecord; token: string | null } {
    const r = this.load(requestId);
    if (!r || r.principalId !== principalId || r.host !== host) throw new HarnessError("approval_invalid", "unknown approval request");
    if (r.status !== "HUMAN_APPROVED") return { record: r, token: null };
    const token = fresh.token;
    r.tokenHash = fresh.hash;
    r.tokenJti = randomHex(16);
    r.tokenExpiresAt = this.iso(Math.min(this.now() + TOKEN_TTL_MS, Date.parse(r.expiresAt) + TOKEN_TTL_MS));
    r.status = "TOKEN_ISSUED";
    this.event(r, "TOKEN_ISSUED", "server");
    this.save(r);
    this.kv.put(this.hKey(r.tokenHash), r.requestId);
    return { record: r, token };
  }

  /**
   * Execution: validate the presented token (by hash) against the call and consume it atomically.
   * Synchronous by design (see header). `presentedHash` is SHA-256 of the presented token.
   */
  consume(presentedHash: string, ctx: { principalId: string; host: string; binding: HarnessBinding; tool: string; argsHash: string; capabilities: readonly string[] }): ConsumeOutcome {
    const id = this.kv.get(this.hKey(presentedHash));
    const r = typeof id === "string" ? this.load(id) : null;
    if (!r || !r.tokenHash || !safeEqual(r.tokenHash, presentedHash)) throw new HarnessError("approval_invalid", "approval token is not valid");
    const fail = (code: HarnessErrorCode, status: ApprovalStatus, msg: string): never => {
      this.event(r, status, "server", msg);
      this.save(r);
      throw new HarnessError(code, msg);
    };
    // Binding: every field must match the request the human approved.
    const sameBinding = r.principalId === ctx.principalId && r.host === ctx.host && r.workflowId === ctx.binding.workflowId && r.runId === ctx.binding.runId && r.toolCallId === ctx.binding.toolCallId && r.tool === ctx.tool && r.argsHash === ctx.argsHash;
    if (r.status === "CONSUMED") {
      if (sameBinding && r.execution && r.execution.state !== "executing") return { kind: "recorded", record: r, result: r.execution.result };
      if (sameBinding && r.execution && this.now() - Date.parse(r.execution.startedAt) <= STALE_EXECUTION_MS) fail("approval_in_progress", "REPLAYED", "this approved call is still executing; wait for its result instead of resending");
      if (sameBinding) fail("approval_interrupted", "REPLAYED", "this approved call started executing and did not record an outcome; it is never re-executed, request a new approval");
      fail("approval_replayed", "REPLAYED", "approval token was already used");
    }
    if (r.status === "EXPIRED") fail("approval_expired", "EXPIRED", "approval token expired");
    if (r.status === "REVOKED") fail("approval_revoked", "INVALID", "approval was revoked");
    if (r.status !== "TOKEN_ISSUED") fail("approval_invalid", "INVALID", `approval is ${r.status}`);
    if (!sameBinding) fail("approval_mismatch", "INVALID", "approval token is bound to a different principal, host, workflow, run, tool call, tool or arguments");
    // Re-evaluate current policy with the current capabilities and the approved policy version.
    const d = this.policy.evaluate(ctx.tool, ctx.capabilities, r.policyVersion);
    if (d.decision !== "require_approval") fail("policy_denied", "INVALID", d.decision === "deny" ? d.reason : "policy no longer requires this approval");
    const at = this.iso();
    r.status = "CONSUMED";
    r.consumedAt = at;
    r.execution = { state: "executing", startedAt: at, finishedAt: null, result: null };
    this.event(r, "CONSUMED", "agent");
    this.save(r);
    return { kind: "execute", record: r };
  }

  /** Record the outcome of an executed call; an exact retry later returns it without executing. */
  finish(requestId: string, ok: boolean, result: unknown) {
    const raw = this.kv.get(this.rKey(requestId));
    if (raw === undefined) return;
    const r = ApprovalRecordSchema.parse(raw);
    if (!r.execution || r.execution.state !== "executing") return;
    r.execution = { ...r.execution, state: ok ? "completed" : "failed", finishedAt: this.iso(), result };
    this.save(r);
  }

  /** Human view: open requests of one principal, newest first. */
  listOpen(principalId: string): ApprovalRecord[] {
    const out: ApprovalRecord[] = [];
    for (const [, raw] of this.kv.list({ prefix: "h:apr:" })) {
      const p = ApprovalRecordSchema.safeParse(raw);
      if (p.success && p.data.principalId === principalId) {
        const r = this.expire(p.data);
        if (r.status === "PENDING") out.push(r);
      }
    }
    return out.sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
  }
}
