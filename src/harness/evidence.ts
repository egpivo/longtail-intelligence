/**
 * Harness evidence contract (D32): `longtail.evidence/v1`.
 *
 * The research evidence itself stays where it is: the existing journal (KvJournal, one record per
 * run_router_loo / discover_tokens run) and its call receipts. This contract is the versioned
 * *link* between a harness workflow step and that evidence, so every host, the server and the
 * evaluator name the same thing the same way:
 *
 *   workflowId / harness runId / toolCallId / approval requestId  →  journal runId (+ receipt callId)
 *
 * Authority: the SERVER creates the one authoritative EvidenceRef. When a gated call completes,
 * the gate (src/harness/gate.ts) builds it with evidenceFromResult (server clock), stores it on
 * the harness run record, and returns it in the tool result as `evidence`; the recorded result
 * returned to an exact retry carries the same object.
 *
 * The CLIENT never constructs or re-timestamps an EvidenceRef. runGatedProbe (hostAdapter.ts)
 * validates the returned reference with verifyEvidenceRef against the original approval request
 * and the actual tool result (every binding field: ids, tool, argsHash, journal run, receipt,
 * duplicateOf), and records that exact object as `evidence_collected` only when all of it
 * matches. Missing or inconsistent evidence is reported as an evidence-integrity failure, separate
 * from the execution outcome.
 *
 * An EvidenceRef never contains a token, an approval token hash or any credential.
 */
import { z } from "zod";
import { CALL_ID_RE } from "../mcp/traces.ts";
import { APPROVAL_REQUEST_ID_RE, HARNESS_RUN_ID_RE, TOOL_CALL_ID_RE, WORKFLOW_ID_RE } from "./contracts.ts";

export const EVIDENCE_SCHEMA_VERSION = "longtail.evidence/v1" as const;
/** Journal run id format (src/mcp/kvStore.ts). */
export const JOURNAL_RUN_ID_RE = /^run_[0-9a-f-]{8,64}$/;
const SHA256_RE = /^sha256:[0-9a-f]{64}$/;

export const EvidenceRefSchema = z
  .object({
    schemaVersion: z.literal(EVIDENCE_SCHEMA_VERSION),
    /** journal_run: a run in the research journal (raw upstream data, provenance, accounting). */
    kind: z.literal("journal_run"),
    tool: z.string().min(1).max(64),
    journalRunId: z.string().regex(JOURNAL_RUN_ID_RE),
    /** The call receipt that ties this call to a trace; null when the receipt could not be stored. */
    receiptCallId: z.string().regex(CALL_ID_RE).nullable(),
    /** Set when the server returned an existing run (dedupe) instead of executing. */
    duplicateOf: z.string().regex(JOURNAL_RUN_ID_RE).nullable(),
    argsHash: z.string().regex(SHA256_RE),
    workflowId: z.string().regex(WORKFLOW_ID_RE),
    harnessRunId: z.string().regex(HARNESS_RUN_ID_RE),
    toolCallId: z.string().regex(TOOL_CALL_ID_RE),
    /** The approval that authorized the call; null for tools whose policy needs none. */
    requestId: z.string().regex(APPROVAL_REQUEST_ID_RE).nullable(),
    recordedAt: z.string().datetime(),
  })
  .strict();
export type EvidenceRef = z.infer<typeof EvidenceRefSchema>;

/**
 * Server only (gate.ts). Build the EvidenceRef of a successful tool result, or null when the result carries no journal
 * run (failed calls, tools without evidence). Validated: a malformed id yields null, never a
 * half-filled reference.
 */
export function evidenceFromResult(
  result: { ok: boolean; tool?: string; runId?: string | null; callId?: string; duplicateOf?: string },
  link: { tool: string; argsHash: string; workflowId: string; harnessRunId: string; toolCallId: string; requestId: string | null },
  at: string,
): EvidenceRef | null {
  if (!result.ok || typeof result.runId !== "string") return null;
  const p = EvidenceRefSchema.safeParse({
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    kind: "journal_run",
    tool: link.tool,
    journalRunId: result.runId,
    receiptCallId: result.callId ?? null,
    duplicateOf: result.duplicateOf ?? null,
    argsHash: link.argsHash,
    workflowId: link.workflowId,
    harnessRunId: link.harnessRunId,
    toolCallId: link.toolCallId,
    requestId: link.requestId,
    recordedAt: at,
  });
  return p.success ? p.data : null;
}

/** Result of checking a returned EvidenceRef. `not_applicable`: the call did not succeed, so no evidence is expected. */
export type EvidenceVerification = { status: "verified"; ref: EvidenceRef } | { status: "missing"; reason: string } | { status: "invalid"; reason: string } | { status: "not_applicable" };

/**
 * Client side: validate the server's EvidenceRef for one successful gated call against the
 * original approval request and the actual tool result. Every binding field must match; matching
 * ids with an inconsistent hash, receipt or duplicate reference is invalid. Returns the parsed
 * object unchanged (never rebuilt) when verified.
 */
export function verifyEvidenceRef(
  raw: unknown,
  request: { requestId: string; tool: string; workflowId: string; harnessRunId: string; toolCallId: string; argsHash: string },
  result: { runId: string | null; callId?: string | undefined; duplicateOf?: string | undefined },
): EvidenceVerification {
  if (raw === undefined || raw === null) return { status: "missing", reason: "the successful gated result carries no evidence reference" };
  const v = (raw as { schemaVersion?: unknown }).schemaVersion;
  if (v !== EVIDENCE_SCHEMA_VERSION) return { status: "invalid", reason: `unsupported evidence schemaVersion ${JSON.stringify(v)}` };
  const p = EvidenceRefSchema.safeParse(raw);
  if (!p.success) return { status: "invalid", reason: `malformed evidence reference: ${p.error.issues.slice(0, 3).map((i) => `${i.path.join(".") || "(root)"} ${i.message}`).join("; ")}` };
  const e = p.data;
  const expected: Record<string, unknown> = {
    requestId: request.requestId,
    tool: request.tool,
    workflowId: request.workflowId,
    harnessRunId: request.harnessRunId,
    toolCallId: request.toolCallId,
    argsHash: request.argsHash,
    journalRunId: result.runId,
    receiptCallId: result.callId ?? null,
    duplicateOf: result.duplicateOf ?? null,
  };
  const wrong = Object.keys(expected).filter((k) => (e as Record<string, unknown>)[k] !== expected[k]);
  if (wrong.length) return { status: "invalid", reason: `evidence reference does not match this call: ${wrong.join(", ")}` };
  return { status: "verified", ref: e };
}
