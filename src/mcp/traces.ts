/**
 * Execution traces (CORDIS Stage 1, D29): the persisted, principal-isolated record of one
 * orchestration (a resolved plan, clarification or gap, and how it ended). Traces sit
 * above the per-tool research journal and reference its records by runId; they never
 * replace or modify the journal.
 *
 * Field classes:
 *  - server-derived: principalId (from the verified caller), createdAt, the plan snapshot
 *    (re-resolved server-side), and every run summary and request total (read from the
 *    principal's own journal);
 *  - agent-reported: final status, per-step outcome labels, unresolved notes. These are
 *    stored as reported and labelled as such; they never override journal data.
 * Nothing else is stored: no transcript, tokens, credentials or raw upstream responses.
 *
 * Storage: separate namespace from the journal. DO KV key `t:<principalKey>:<traceId>`
 * (remote), `<dir>/<principal dir>/<traceId>.json` (local stdio), in-memory (tests). Every
 * read re-checks the exact principalId. MVP retention: at most 200 traces per principal,
 * oldest removed first; this is not a permanent retention policy.
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { ResolutionSchema, ResolveInputSchema } from "../cordis/resolver.ts";
import { TOOL_NAMES } from "./capability.ts";
import { scrub } from "./journal.ts";
import { HARNESS_ERROR_CODES } from "../harness/contracts.ts";
import { principalKey, type SyncKv } from "./kvStore.ts";

export const TRACE_ID_RE = /^trace_[0-9a-f-]{8,64}$/;
export const CALL_ID_RE = /^call_[0-9a-f-]{36}$/;
export const MAX_TRACES_PER_PRINCIPAL = 200;
export const MAX_TRACE_BYTES = 32 * 1024;
export const ERROR_CODES = ["capability", "invalid_args", "limit", "not_found", "duplicate_running", "upstream", "internal", "conflict", ...HARNESS_ERROR_CODES] as const;

const RUN_ID = z.string().regex(/^run_[0-9a-f-]{8,64}$/);

/** Input of record_execution_trace. Strict: no principalId, no request accounting fields. */
export const RecordTraceInputSchema = z
  .object({
    traceId: z.string().regex(TRACE_ID_RE).describe("Caller-generated id (trace_<uuid>). A retry must reuse it."),
    resolverInput: ResolveInputSchema.describe("Exactly the input passed to resolve_capabilities; the server re-resolves it."),
    resolutionId: z.string().regex(/^res_[0-9a-f]{32}$/).describe("resolutionId returned by resolve_capabilities."),
    runIds: z.array(RUN_ID).max(16).default([]).describe("runIds returned by tools in this workflow; each must exist in your journal."),
    steps: z
      .array(
        z
          .object({
            stepId: z.string().regex(/^s\d{1,2}$/),
            tool: z.enum(TOOL_NAMES),
            status: z.enum(["ok", "error", "skipped", "not_reached"]),
            runId: RUN_ID.optional(),
            /** Server-issued receipt of the run_router_loo call (callId in its result). Required for an ok s1 in intent B. */
            callId: z.string().regex(CALL_ID_RE).optional(),
            errorCode: z.enum(ERROR_CODES).optional(),
            note: z.string().max(200).optional(),
          })
          .strict(),
      )
      .max(16)
      .default([]),
    status: z.enum(["completed", "partial", "stopped", "awaiting_user", "clarification", "capability_gap", "failed"]),
    unresolved: z.array(z.string().max(200)).max(32).default([]),
  })
  .strict();
export type RecordTraceInput = z.infer<typeof RecordTraceInputSchema>;

export const RunSummarySchema = z
  .object({ runId: z.string(), role: z.enum(["executed", "reused", "source"]), tool: z.string(), status: z.string(), outcome: z.string(), createdAt: z.string(), finishedAt: z.string().nullable(), requestBudget: z.number().nullable(), requestsIssued: z.number() })
  .strict();

export const ExecutionTraceSchema = z
  .object({
    traceVersion: z.literal("cordis.trace/v1"),
    traceId: z.string(),
    principalId: z.string(),
    createdAt: z.string(),
    contentHash: z.string(),
    resolution: ResolutionSchema,
    verified: z
      .object({
        source: z.literal("journal"),
        runs: z.array(RunSummarySchema),
        /** Upstream requests newly issued in this workflow: executed runs only (reused and source runs add 0). */
        totals: z.object({ requestsIssued: z.number(), requestBudget: z.number().nullable() }).strict(),
        note: z.string(),
      })
      .strict(),
    reported: z
      .object({
        label: z.literal("agent-reported; not verified by the server"),
        status: RecordTraceInputSchema.shape.status,
        steps: RecordTraceInputSchema.shape.steps,
        unresolved: z.array(z.string()),
      })
      .strict(),
  })
  .strict();
export type ExecutionTrace = z.infer<typeof ExecutionTraceSchema>;

/**
 * Call receipt: server-side proof of what one run_router_loo call did for a principal.
 * kind "executed" = this call ran the probe and wrote the journal record; "reused" = this call
 * returned an existing record (duplicateOf) and issued no upstream request. discover_tokens
 * receipts are always "executed". A receipt backs only the trace whose traceId was declared on
 * the call (traceId), and is marked consumedBy that trace write-ahead. Key namespace `c:` (KV) / `.longtail/receipts` (file).
 */
export interface CallReceipt {
  callId: string;
  principalId: string;
  tool: "discover_tokens" | "run_router_loo";
  runId: string;
  kind: "executed" | "reused";
  /** Workflow binding declared on the call (the tool's traceId argument); null if none was given. */
  traceId: string | null;
  at: string;
  consumedBy: string | null;
}

export interface CallReceiptStore {
  get(principalId: string, callId: string): CallReceipt | null;
  put(r: CallReceipt): void;
}

export class MemoryReceiptStore implements CallReceiptStore {
  private readonly m = new Map<string, CallReceipt>();
  private readonly max: number;
  constructor(max = MAX_TRACES_PER_PRINCIPAL) {
    this.max = max;
  }
  get(principalId: string, callId: string) {
    const r = this.m.get(`${principalId}\u0000${callId}`);
    return r && r.principalId === principalId ? structuredClone(r) : null;
  }
  put(r: CallReceipt) {
    this.m.set(`${r.principalId}\u0000${r.callId}`, structuredClone(r));
    const mine = [...this.m.values()].filter((x) => x.principalId === r.principalId).sort((a, b) => (a.at < b.at ? 1 : -1));
    for (const old of mine.slice(this.max)) this.m.delete(`${old.principalId}\u0000${old.callId}`);
  }
}

export class KvReceiptStore implements CallReceiptStore {
  private readonly kv: SyncKv;
  private readonly max: number;
  constructor(kv: SyncKv, max = MAX_TRACES_PER_PRINCIPAL) {
    this.kv = kv;
    this.max = max;
  }
  private prefix(principalId: string) {
    return `c:${principalKey(principalId)}:`;
  }
  get(principalId: string, callId: string) {
    if (!CALL_ID_RE.test(callId)) return null;
    const r = this.kv.get(this.prefix(principalId) + callId) as CallReceipt | undefined;
    return r && r.principalId === principalId ? structuredClone(r) : null;
  }
  put(r: CallReceipt) {
    if (!CALL_ID_RE.test(r.callId)) throw new Error("invalid call id");
    this.kv.put(this.prefix(r.principalId) + r.callId, structuredClone(r));
    const mine: CallReceipt[] = [];
    for (const [, v] of this.kv.list({ prefix: this.prefix(r.principalId) })) if ((v as CallReceipt)?.principalId === r.principalId) mine.push(v as CallReceipt);
    mine.sort((a, b) => (a.at < b.at ? 1 : -1));
    for (const old of mine.slice(this.max)) this.kv.delete(this.prefix(old.principalId) + old.callId);
  }
}

/** Low-level file operations used by the atomic writer; injectable so tests can fail a real write midway. */
export interface AtomicFileIO {
  /** Write all of `data` to the already-open file descriptor. */
  write(fd: number, data: Uint8Array): void;
}
const NODE_IO: AtomicFileIO = {
  write(fd, data) {
    let off = 0;
    while (off < data.length) off += writeSync(fd, data, off, data.length - off);
  },
};

/**
 * Crash-safe replace of `path`: write a temporary file IN THE SAME DIRECTORY (hence the same
 * filesystem, so rename(2) is atomic), fsync it, then rename it over the target. A failure or crash
 * before the rename leaves the previous file intact and complete; the temporary file is removed on
 * failure (a crash may leave a dot-prefixed `.tmp`, which readers ignore). Best-effort directory fsync.
 */
export function writeFileAtomic(path: string, text: string, io: AtomicFileIO = NODE_IO): void {
  const dir = dirname(path);
  const tmp = join(dir, `.${basename(path)}.${crypto.randomUUID()}.tmp`);
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try {
      io.write(fd, new TextEncoder().encode(text));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  try {
    const dfd = openSync(dir, "r");
    try {
      fsyncSync(dfd);
    } finally {
      closeSync(dfd);
    }
  } catch {
    /* directory fsync is not supported on every platform */
  }
}
const isRecordFile = (f: string) => f.endsWith(".json") && !f.startsWith(".");

export class FileReceiptStore implements CallReceiptStore {
  private readonly dir: string;
  private readonly max: number;
  private readonly io: AtomicFileIO;
  constructor(dir: string, max = MAX_TRACES_PER_PRINCIPAL, io: AtomicFileIO = NODE_IO) {
    this.dir = dir;
    this.max = max;
    this.io = io;
  }
  private f(principalId: string, callId: string) {
    return join(this.dir, `p${principalKey(principalId)}`, `${callId}.json`);
  }
  get(principalId: string, callId: string) {
    if (!CALL_ID_RE.test(callId)) return null;
    const f = this.f(principalId, callId);
    if (!existsSync(f)) return null;
    const r = JSON.parse(readFileSync(f, "utf8")) as CallReceipt;
    return r.principalId === principalId ? r : null;
  }
  put(r: CallReceipt) {
    if (!CALL_ID_RE.test(r.callId)) throw new Error("invalid call id");
    const d = join(this.dir, `p${principalKey(r.principalId)}`);
    mkdirSync(d, { recursive: true });
    writeFileAtomic(this.f(r.principalId, r.callId), JSON.stringify(r, null, 2), this.io);
    const mine = readdirSync(d)
      .filter(isRecordFile)
      .map((f) => JSON.parse(readFileSync(join(d, f), "utf8")) as CallReceipt)
      .filter((x) => x.principalId === r.principalId)
      .sort((a, b) => (a.at < b.at ? 1 : -1));
    for (const old of mine.slice(this.max)) rmSync(join(d, `${old.callId}.json`), { force: true });
  }
}

export interface ExecutionTraceStore {
  get(principalId: string, traceId: string): ExecutionTrace | null;
  put(t: ExecutionTrace): void;
  list(principalId: string): ExecutionTrace[];
}

const newestFirst = (a: ExecutionTrace, b: ExecutionTrace) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.traceId < b.traceId ? 1 : -1);

const ASSIGN_KEYS = "password|passwd|secret|client[_-]?secret|api[_-]?key|apikey|x-api-key|x-cg-pro-api-key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|token|authorization|proxy-authorization|cookie";
const SECRET_TEXT: [RegExp, string][] = [
  // key=value / key: value / "key": "value" credential assignments (value up to whitespace, comma, quote or semicolon)
  [new RegExp(`(\\b(?:${ASSIGN_KEYS})\\b["']?\\s*[:=]\\s*["']?)(?:(?:Bearer|Basic|Token)\\s+)?[^\\s,;"'&]+`, "gi"), "$1[redacted]"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]"],
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, "[redacted-jwt]"],
  [/\b(sk|pk|api|key)[-_][A-Za-z0-9_]{16,}\b/gi, "[redacted-key]"],
  // D32 single-use approval tokens: never persisted in traces or transcripts
  [/\blta_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, "[redacted-approval-token]"],
];

/** Redact secret-shaped substrings in untrusted free text. */
export function redactText(x: string): string {
  return SECRET_TEXT.reduce((s, [re, to]) => s.replace(re, to), x);
}

/** Redact secret-shaped keys (scrub) and secret-shaped substrings in every string. */
export function redactTrace<T>(v: T): T {
  const walk = (x: unknown): unknown => {
    if (typeof x === "string") return redactText(x);
    if (Array.isArray(x)) return x.map(walk);
    if (x && typeof x === "object") return Object.fromEntries(Object.entries(x).map(([k, y]) => [k, walk(y)]));
    return x;
  };
  return walk(scrub(v)) as T;
}

/** Sanitize the untrusted free text of a record request before hashing or storage. */
export function sanitizeTraceInput(a: RecordTraceInput): RecordTraceInput {
  return { ...a, steps: a.steps.map((s) => (s.note === undefined ? s : { ...s, note: redactText(s.note) })), unresolved: a.unresolved.map(redactText) };
}

export class MemoryTraceStore implements ExecutionTraceStore {
  private readonly m = new Map<string, ExecutionTrace>();
  private readonly max: number;
  constructor(max = MAX_TRACES_PER_PRINCIPAL) {
    this.max = max;
  }
  get(principalId: string, traceId: string) {
    const t = this.m.get(`${principalId}\u0000${traceId}`);
    return t && t.principalId === principalId ? structuredClone(t) : null;
  }
  put(t: ExecutionTrace) {
    this.m.set(`${t.principalId}\u0000${t.traceId}`, structuredClone(t));
    for (const old of this.list(t.principalId).slice(this.max)) this.m.delete(`${old.principalId}\u0000${old.traceId}`);
  }
  list(principalId: string) {
    return [...this.m.values()].filter((t) => t.principalId === principalId).sort(newestFirst).map((t) => structuredClone(t));
  }
}

/** Remote MCP: the existing McpResearchState DO KV, separate `t:` namespace. */
export class KvTraceStore implements ExecutionTraceStore {
  private readonly kv: SyncKv;
  private readonly max: number;
  constructor(kv: SyncKv, max = MAX_TRACES_PER_PRINCIPAL) {
    this.kv = kv;
    this.max = max;
  }
  private prefix(principalId: string) {
    return `t:${principalKey(principalId)}:`;
  }
  get(principalId: string, traceId: string) {
    if (!TRACE_ID_RE.test(traceId)) return null;
    const t = this.kv.get(this.prefix(principalId) + traceId) as ExecutionTrace | undefined;
    return t && t.principalId === principalId ? structuredClone(t) : null;
  }
  put(t: ExecutionTrace) {
    if (!TRACE_ID_RE.test(t.traceId)) throw new Error("invalid trace id");
    this.kv.put(this.prefix(t.principalId) + t.traceId, structuredClone(t));
    for (const old of this.list(t.principalId).slice(this.max)) this.kv.delete(this.prefix(old.principalId) + old.traceId);
  }
  list(principalId: string) {
    const out: ExecutionTrace[] = [];
    for (const [, v] of this.kv.list({ prefix: this.prefix(principalId) })) {
      const t = v as ExecutionTrace;
      if (t && t.principalId === principalId) out.push(t);
    }
    return out.sort(newestFirst);
  }
}

/** Local stdio: <dir>/<principalKey>/<traceId>.json (single local user; not a security boundary). */
export class FileTraceStore implements ExecutionTraceStore {
  private readonly dir: string;
  private readonly max: number;
  private readonly io: AtomicFileIO;
  constructor(dir: string, max = MAX_TRACES_PER_PRINCIPAL, io: AtomicFileIO = NODE_IO) {
    this.dir = dir;
    this.max = max;
    this.io = io;
  }
  private pdir(principalId: string) {
    return join(this.dir, `p${principalKey(principalId)}`);
  }
  get(principalId: string, traceId: string) {
    if (!TRACE_ID_RE.test(traceId)) return null;
    const f = join(this.pdir(principalId), `${traceId}.json`);
    if (!existsSync(f)) return null;
    const t = JSON.parse(readFileSync(f, "utf8")) as ExecutionTrace;
    return t.principalId === principalId ? t : null;
  }
  put(t: ExecutionTrace) {
    if (!TRACE_ID_RE.test(t.traceId)) throw new Error("invalid trace id");
    const d = this.pdir(t.principalId);
    mkdirSync(d, { recursive: true });
    writeFileAtomic(join(d, `${t.traceId}.json`), JSON.stringify(t, null, 2), this.io);
    for (const old of this.list(t.principalId).slice(this.max)) rmSync(join(d, `${old.traceId}.json`), { force: true });
  }
  list(principalId: string) {
    const d = this.pdir(principalId);
    if (!existsSync(d)) return [];
    return readdirSync(d)
      .filter(isRecordFile)
      .map((f) => JSON.parse(readFileSync(join(d, f), "utf8")) as ExecutionTrace)
      .filter((t) => t.principalId === principalId)
      .sort(newestFirst);
  }
}
