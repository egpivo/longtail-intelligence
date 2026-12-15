/**
 * Shared Agent Harness V1: versioned, provider-independent contracts (D32).
 *
 * Every object the harness stores or returns has a zod schema here and is validated at
 * runtime. Serialization is deterministic (canonical(): sorted keys, no whitespace), and
 * argument hashes are computed over the canonical form of the tool's *execution* arguments,
 * after schema normalization (defaults applied) and with workflow-binding fields removed.
 * Nothing in this file names Claude, Codex or Grok: host identity is an opaque string the
 * server derives from verified credentials (see hostFromClientId).
 */
import { z } from "zod";
import { canonical, sha256Hex } from "../mcp/journal.ts";
import type { SyncKv } from "../mcp/kvStore.ts";

export const HARNESS_SCHEMA_VERSION = "longtail.harness/v1" as const;

export const WORKFLOW_ID_RE = /^wf_[0-9a-f-]{36}$/;
export const HARNESS_RUN_ID_RE = /^hrun_[0-9a-f-]{36}$/;
export const TOOL_CALL_ID_RE = /^tc_[0-9a-f-]{36}$/;
export const APPROVAL_REQUEST_ID_RE = /^apr_[0-9a-f]{32}$/;
/** Opaque approval token: "lta_" + 256 random bits, base64url (43 chars). Only its SHA-256 is stored. */
export const APPROVAL_TOKEN_RE = /^lta_[A-Za-z0-9_-]{43}$/;
export const HOST_RE = /^(client:[A-Za-z0-9_-]{1,128}|local:stdio|test:[a-z0-9-]{1,32})$/;

export const newWorkflowId = () => `wf_${crypto.randomUUID()}`;
export const newHarnessRunId = () => `hrun_${crypto.randomUUID()}`;
export const newToolCallId = () => `tc_${crypto.randomUUID()}`;

/** Host identity derived only from a verified token's client id (`azp`), never from client-supplied text. */
export function hostFromClientId(azp: string | null | undefined): string | null {
  if (!azp || !/^[A-Za-z0-9_-]{1,128}$/.test(azp)) return null;
  return `client:${azp}`;
}

/** Stable error codes of the harness. Hosts must branch on these, never on message text. */
export const HARNESS_ERROR_CODES = [
  "approval_required",
  "approval_pending",
  "approval_rejected",
  "approval_expired",
  "approval_revoked",
  "approval_invalid",
  "approval_mismatch",
  "approval_replayed",
  "approval_in_progress",
  "approval_interrupted",
  "approval_unavailable",
  "policy_denied",
  "illegal_transition",
] as const;
export type HarnessErrorCode = (typeof HARNESS_ERROR_CODES)[number];

export class HarnessError extends Error {
  readonly code: HarnessErrorCode;
  constructor(code: HarnessErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** Workflow binding a host passes with a gated tool call. Not an execution parameter. */
export const HarnessBindingSchema = z
  .object({
    workflowId: z.string().regex(WORKFLOW_ID_RE),
    runId: z.string().regex(HARNESS_RUN_ID_RE),
    toolCallId: z.string().regex(TOOL_CALL_ID_RE),
  })
  .strict();
export type HarnessBinding = z.infer<typeof HarnessBindingSchema>;

export const HarnessExecBindingSchema = HarnessBindingSchema.extend({
  approvalToken: z.string().regex(APPROVAL_TOKEN_RE).describe("Single-use token returned once by get_approval_status after a human approved the request in the browser."),
}).strict();
export type HarnessExecBinding = z.infer<typeof HarnessExecBindingSchema>;

export const APPROVAL_STATUSES = ["REQUESTED", "PENDING", "HUMAN_APPROVED", "TOKEN_ISSUED", "CONSUMED", "REJECTED", "EXPIRED", "REVOKED", "INVALID", "REPLAYED"] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];
/**
 * Stored statuses. INVALID and REPLAYED are outcomes of a presentation attempt (an unknown token,
 * or a consumed token shown again for a different call); they are recorded as audit events and
 * returned as error codes, never as the request's own status, so a replay cannot un-consume it.
 */
export const STORED_APPROVAL_STATUSES = ["PENDING", "HUMAN_APPROVED", "TOKEN_ISSUED", "CONSUMED", "REJECTED", "EXPIRED", "REVOKED"] as const;

export const ApprovalEventSchema = z.object({ at: z.string(), status: z.enum(APPROVAL_STATUSES), by: z.enum(["agent", "human", "server"]), note: z.string().max(200).optional() }).strict();

export const ExecutionRecordSchema = z
  .object({
    state: z.enum(["executing", "completed", "failed"]),
    startedAt: z.string(),
    finishedAt: z.string().nullable(),
    /** The recorded tool result, returned to an exact retry of the same toolCallId (no re-execution). */
    result: z.unknown().nullable(),
  })
  .strict();

export const ApprovalRecordSchema = z
  .object({
    schemaVersion: z.literal(HARNESS_SCHEMA_VERSION),
    requestId: z.string().regex(APPROVAL_REQUEST_ID_RE),
    principalId: z.string().min(1).max(160),
    host: z.string().regex(HOST_RE),
    workflowId: z.string().regex(WORKFLOW_ID_RE),
    runId: z.string().regex(HARNESS_RUN_ID_RE),
    toolCallId: z.string().regex(TOOL_CALL_ID_RE),
    tool: z.string().min(1).max(64),
    canonicalArgs: z.string().max(4096),
    argsHash: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    policyVersion: z.string().min(1).max(128),
    /** Server-generated from the tool and its validated args; never agent-supplied text. */
    description: z.string().max(2000),
    requestedAt: z.string(),
    expiresAt: z.string(),
    status: z.enum(STORED_APPROVAL_STATUSES),
    decidedBy: z.string().nullable(),
    decidedAt: z.string().nullable(),
    tokenHash: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
    tokenJti: z.string().regex(/^[0-9a-f]{32}$/).nullable(),
    tokenExpiresAt: z.string().nullable(),
    consumedAt: z.string().nullable(),
    execution: ExecutionRecordSchema.nullable(),
    events: z.array(ApprovalEventSchema).max(64),
  })
  .strict();
export type ApprovalRecord = z.infer<typeof ApprovalRecordSchema>;

/** What a host (and the agent) may see of a request: never the token hash or jti. */
export function publicView(r: ApprovalRecord) {
  return {
    schemaVersion: r.schemaVersion,
    requestId: r.requestId,
    status: r.status,
    host: r.host,
    workflowId: r.workflowId,
    runId: r.runId,
    toolCallId: r.toolCallId,
    tool: r.tool,
    argsHash: r.argsHash,
    policyVersion: r.policyVersion,
    description: r.description,
    requestedAt: r.requestedAt,
    expiresAt: r.expiresAt,
    decidedAt: r.decidedAt,
    tokenExpiresAt: r.tokenExpiresAt,
    consumedAt: r.consumedAt,
  };
}

/** Deterministic serialization of a tool's execution arguments (binding fields removed). */
export function canonicalArgs(args: Record<string, unknown>): string {
  const { harness: _h, traceId: _t, ...exec } = args;
  return canonical(exec);
}

export async function argsHash(tool: string, args: Record<string, unknown>): Promise<string> {
  return `sha256:${await sha256Hex(canonical({ tool, args: JSON.parse(canonicalArgs(args)) }))}`;
}

const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

export function randomHex(bytes: number): string {
  return hex(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** 256-bit opaque token. Returned once; never stored. */
export function newApprovalToken(): string {
  return `lta_${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;
}

export async function tokenHash(token: string): Promise<string> {
  return sha256Hex(token);
}

/** Constant-time comparison of equal-length hex strings. */
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/** In-memory SyncKv (tests and the local stdio host). Same contract as Durable Object KV. */
export class MemoryKv implements SyncKv {
  readonly m = new Map<string, unknown>();
  get(k: string) {
    const v = this.m.get(k);
    return v === undefined ? undefined : structuredClone(v);
  }
  put(k: string, v: unknown) {
    this.m.set(k, structuredClone(v));
  }
  delete(k: string) {
    return this.m.delete(k);
  }
  *list(o?: { prefix?: string }): Iterable<[string, unknown]> {
    for (const [k, v] of [...this.m.entries()].sort(([a], [b]) => a.localeCompare(b))) if (!o?.prefix || k.startsWith(o.prefix)) yield [k, structuredClone(v)];
  }
}

/** Output contract of request_approval / get_approval_status (`data`). */
export const ApprovalViewSchema = z
  .object({
    schemaVersion: z.literal(HARNESS_SCHEMA_VERSION),
    requestId: z.string().regex(APPROVAL_REQUEST_ID_RE),
    status: z.enum(STORED_APPROVAL_STATUSES),
    host: z.string(),
    workflowId: z.string().regex(WORKFLOW_ID_RE),
    runId: z.string().regex(HARNESS_RUN_ID_RE),
    toolCallId: z.string().regex(TOOL_CALL_ID_RE),
    tool: z.string(),
    argsHash: z.string(),
    policyVersion: z.string(),
    description: z.string(),
    requestedAt: z.string(),
    expiresAt: z.string(),
    decidedAt: z.string().nullable(),
    tokenExpiresAt: z.string().nullable(),
    consumedAt: z.string().nullable(),
    approvalUrl: z.string().optional(),
    next: z.string().optional(),
    approvalToken: z.string().regex(APPROVAL_TOKEN_RE).optional().describe("Returned once, only to the requester, only after human approval."),
    tokenNote: z.string().optional(),
  })
  .strict();
