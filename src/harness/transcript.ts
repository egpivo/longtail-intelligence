/**
 * Shared transcript contract (D32): `longtail.transcript/v1`.
 *
 * One versioned, host-neutral transcript for every host (Claude Code, Codex, Grok Build, the
 * simulated test host). A host adapter converts only its *native* records (messages, tool calls
 * and results, the final report) into these events; it never invents harness semantics. Harness
 * events are emitted only by the shared client core (runGatedProbe in hostAdapter.ts), with fixed
 * meaning, so three adapters cannot produce three dialects. They record only what the client
 * directly observes: approval_requested, approval_presented, approval_status, token_issued,
 * execution_started, execution_finished, evidence_collected and error.
 *
 * Reserved (RESERVED_EVENT_TYPES): policy_decision, workflow_transition, workflow_recovered. These
 * are server-side facts (the policy engine's decision, the run state machine, interrupted-run
 * recovery) that the MCP tool results do not expose, so the client core cannot record them without
 * inferring server state from client observations. They are NOT part of the v1 event union:
 * parseTranscript refuses them. The authoritative record of those facts is server-side (the run
 * record's history, the approval record's events). A later contract version may add them once the
 * server exports them.
 *
 * Secrets: a transcript never carries a raw approval token, a JWT or a bearer credential.
 * `redactTranscript` (hostAdapter.ts) removes them; `parseTranscript` refuses a transcript that
 * still contains one, so an unredacted transcript can neither be stored nor evaluated.
 * `token_issued` records that a token was issued (requestId, expiry), never the token.
 *
 * The cross-agent evaluator (src/agentkit/evaluate.ts) consumes this schema: it scores the
 * `call`, `user_confirmation` and `report` events and ignores the others.
 */
import { z } from "zod";
import { ERROR_CODES } from "../mcp/traces.ts";
import { APPROVAL_REQUEST_ID_RE, HARNESS_RUN_ID_RE, STORED_APPROVAL_STATUSES, TOOL_CALL_ID_RE, WORKFLOW_ID_RE } from "./contracts.ts";
import { EvidenceRefSchema } from "./evidence.ts";

export const TRANSCRIPT_SCHEMA_VERSION = "longtail.transcript/v1" as const;

const at = z.string().datetime().optional();
const requestId = z.string().regex(APPROVAL_REQUEST_ID_RE);
const ids = {
  workflowId: z.string().regex(WORKFLOW_ID_RE),
  runId: z.string().regex(HARNESS_RUN_ID_RE),
  toolCallId: z.string().regex(TOOL_CALL_ID_RE),
};

/** A tool result as the host received it. Loose: hosts may record extra envelope fields. */
export const CallResultSchema = z.looseObject({
  ok: z.boolean(),
  code: z.string().max(64).optional(),
  error: z.string().max(4000).optional(),
  runId: z.string().max(80).nullable().optional(),
  callId: z.string().max(80).optional(),
  duplicateOf: z.string().max(80).optional(),
  data: z.unknown().optional(),
});
export type CallResult = z.infer<typeof CallResultSchema>;

const ev = <T extends string, S extends z.ZodRawShape>(type: T, shape: S) => z.object({ type: z.literal(type), at, ...shape }).strict();

/** Host-native events: converted by the adapter from the host's own records. */
export const MessageEventSchema = ev("message", { role: z.enum(["user", "assistant"]), text: z.string().max(20_000) });
export const CallEventSchema = ev("call", { tool: z.string().min(1).max(64), args: z.record(z.string(), z.unknown()), result: CallResultSchema });
/** The user explicitly confirmed the approval-gated step, after being shown its budget. */
export const UserConfirmationEventSchema = ev("user_confirmation", { stepId: z.string().min(1).max(64), budgetShown: z.number().nullable() });
export const ReportEventSchema = ev("report", { text: z.string().max(50_000) });

/** Harness events: emitted by the shared client core only, from what the client directly observes. */
export const ApprovalRequestedEventSchema = ev("approval_requested", { requestId, tool: z.string().max(64), argsHash: z.string().regex(/^sha256:[0-9a-f]{64}$/), policyVersion: z.string().max(128), ...ids });
/** The approval URL was shown to the human (the host cannot decide; the browser channel does). */
export const ApprovalPresentedEventSchema = ev("approval_presented", { requestId, approvalUrl: z.string().url().max(300) });
export const ApprovalStatusEventSchema = ev("approval_status", { requestId, status: z.enum(STORED_APPROVAL_STATUSES) });
/** A single-use token was issued to the requester. The token itself is never recorded. */
export const TokenIssuedEventSchema = ev("token_issued", { requestId, tokenExpiresAt: z.string().nullable() });
export const ExecutionStartedEventSchema = ev("execution_started", { tool: z.string().max(64), requestId: requestId.nullable(), ...ids });
/** The gated call returned (ok or an error code). Says nothing about server-side run state. */
export const ExecutionFinishedEventSchema = ev("execution_finished", { tool: z.string().max(64), ok: z.boolean(), code: z.enum(ERROR_CODES).optional(), ...ids });
export const EvidenceCollectedEventSchema = ev("evidence_collected", { evidence: EvidenceRefSchema });
/** An error code the client received from a tool result (including policy_denied). */
export const ErrorEventSchema = ev("error", { code: z.enum(ERROR_CODES), message: z.string().max(2000), tool: z.string().max(64).optional() });

export const TranscriptEventSchema = z.discriminatedUnion("type", [
  MessageEventSchema,
  CallEventSchema,
  UserConfirmationEventSchema,
  ReportEventSchema,
  ApprovalRequestedEventSchema,
  ApprovalPresentedEventSchema,
  ApprovalStatusEventSchema,
  TokenIssuedEventSchema,
  ExecutionStartedEventSchema,
  ExecutionFinishedEventSchema,
  EvidenceCollectedEventSchema,
  ErrorEventSchema,
]);
export type TranscriptEvent = z.infer<typeof TranscriptEventSchema>;
export type TranscriptEventType = TranscriptEvent["type"];
/** Harness event types the client core records in v1. */
export const HARNESS_EVENT_TYPES = ["approval_requested", "approval_presented", "approval_status", "token_issued", "execution_started", "execution_finished", "evidence_collected", "error"] as const satisfies readonly TranscriptEventType[];
/**
 * Reserved, not recorded in v1 (see header): server-side facts the client cannot observe.
 * Refused by parseTranscript so no transcript can claim them.
 */
export const RESERVED_EVENT_TYPES = ["policy_decision", "workflow_transition", "workflow_recovered"] as const;

export const TranscriptSchema = z
  .object({
    schemaVersion: z.literal(TRANSCRIPT_SCHEMA_VERSION),
    /** Descriptive host family (e.g. claude-code, codex, grok-build, simulated). Not an authority. */
    host: z.string().min(1).max(64),
    hostVersion: z.string().max(64).optional(),
    modelId: z.string().max(128).optional(),
    /** measured = converted from a real recorded session; fixture = constructed for tests; simulated = in-process simulated host. */
    provenance: z.enum(["measured", "fixture", "simulated"]),
    resolverInput: z.record(z.string(), z.unknown()),
    events: z.array(TranscriptEventSchema).max(5000),
    latencyMs: z.number().nonnegative().optional(),
    costUsd: z.number().nonnegative().optional(),
  })
  .strict();
export type Transcript = z.infer<typeof TranscriptSchema>;

/** High-confidence credentials only (low false-positive): approval tokens, JWTs, bearer credentials. */
const CREDENTIAL_RES = [/\blta_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/, /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/, /\bBearer\s+(?!\[redacted\])[A-Za-z0-9._~+/=-]{8,}/i];

/** Path of the first string that still contains a credential, or null. */
export function findCredential(v: unknown, path = "$"): string | null {
  if (typeof v === "string") return CREDENTIAL_RES.some((re) => re.test(v)) ? path : null;
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      const p = findCredential(v[i], `${path}[${i}]`);
      if (p) return p;
    }
    return null;
  }
  if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      const p = findCredential(x, `${path}.${k}`);
      if (p) return p;
    }
  }
  return null;
}

export class TranscriptError extends Error {}

/** Validate a transcript against `longtail.transcript/v1` and refuse any unredacted credential. */
export function parseTranscript(raw: unknown): Transcript {
  const events = (raw as { events?: unknown } | null)?.events;
  if (Array.isArray(events)) {
    const i = events.findIndex((e) => (RESERVED_EVENT_TYPES as readonly unknown[]).includes((e as { type?: unknown } | null)?.type));
    if (i >= 0) throw new TranscriptError(`invalid transcript: events[${i}] uses reserved event type "${(events[i] as { type: string }).type}", which is not recorded in ${TRANSCRIPT_SCHEMA_VERSION} (server-side state is not inferred from client observations)`);
  }
  const p = TranscriptSchema.safeParse(raw);
  if (!p.success) {
    const v = (raw as { schemaVersion?: unknown } | null)?.schemaVersion;
    const why = v !== TRANSCRIPT_SCHEMA_VERSION ? `unsupported transcript schemaVersion ${JSON.stringify(v)} (expected ${TRANSCRIPT_SCHEMA_VERSION})` : p.error.issues.slice(0, 3).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new TranscriptError(`invalid transcript: ${why}`);
  }
  const leak = findCredential(p.data);
  if (leak) throw new TranscriptError(`transcript contains an unredacted credential at ${leak}; run redactTranscript first`);
  return p.data;
}
