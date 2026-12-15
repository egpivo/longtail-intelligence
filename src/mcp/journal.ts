/**
 * Research Evidence Journal (D27). One record per tool invocation that does work.
 * - Stable run id, principal, tool, validated args, config, budget, timestamps, raw
 *   observations, derived metrics, validation status, unresolved fields, outcome.
 * - Duplicate protection: a dedupe key (principal + tool + canonical args) maps to the
 *   existing run while it is running or within the dedupe window.
 * - Isolation: every read is scoped to the principal; another principal's run id is
 *   reported as not found.
 * - Never stores credentials: provenance holds request URLs only (keys travel in headers),
 *   and records are scrubbed for known secret-shaped fields before storage.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type RunStatus = "running" | "completed" | "failed" | "rejected";

export interface JournalRecord {
  runId: string;
  principalId: string;
  tool: string;
  args: unknown;
  dedupeKey: string;
  createdAt: string;
  finishedAt: string | null;
  status: RunStatus;
  /** Upper bound of upstream requests; null until known (discovery sets it from the radar bound). */
  requestBudget: number | null;
  requestsIssued: number;
  config: unknown;
  /** Raw observations (untouched API-derived records). */
  raw: unknown;
  /** Derived metrics / report. */
  result: unknown;
  validation: { ok: boolean; issues: string[] };
  unresolved: string[];
  outcome: string;
}

export interface Journal {
  get(principalId: string, runId: string): JournalRecord | null;
  findByDedupe(principalId: string, dedupeKey: string): JournalRecord | null;
  put(rec: JournalRecord): void;
  list(principalId: string, limit: number): JournalRecord[];
}

const SECRET_KEY_RE = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-cg-pro-api-key|api[-_]?key|apikey|bearer|access[-_]?token|refresh[-_]?token|id[-_]?token|approval[-_]?token|client[-_]?secret|secret|password|credential)$/i;

/** Remove secret-shaped fields anywhere in a record. */
export function scrub<T>(v: T): T {
  if (Array.isArray(v)) return v.map(scrub) as T;
  if (v && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) o[k] = SECRET_KEY_RE.test(k) ? "[redacted]" : scrub(x);
    return o as T;
  }
  return v;
}

/** Canonical JSON (sorted keys) for dedupe keys. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v);
}

export async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export class MemoryJournal implements Journal {
  private readonly runs = new Map<string, JournalRecord>();
  get(principalId: string, runId: string) {
    const r = this.runs.get(runId);
    return r && r.principalId === principalId ? structuredClone(r) : null;
  }
  findByDedupe(principalId: string, dedupeKey: string) {
    let best: JournalRecord | null = null;
    for (const r of this.runs.values()) if (r.principalId === principalId && r.dedupeKey === dedupeKey && (!best || r.createdAt > best.createdAt)) best = r;
    return best ? structuredClone(best) : null;
  }
  put(rec: JournalRecord) {
    this.runs.set(rec.runId, structuredClone(scrub(rec)));
  }
  list(principalId: string, limit: number) {
    return [...this.runs.values()].filter((r) => r.principalId === principalId).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).slice(0, limit).map((r) => structuredClone(r));
  }
}

/** Local file journal: <dir>/<sha256(principal)[:16]>/<runId>.json. For stdio MCP and the CLI. */
export class FileJournal implements Journal {
  private readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
  }
  private pdir(principalId: string) {
    // Synchronous, deterministic directory name; not a security boundary (local single user).
    let h = 0;
    for (const c of principalId) h = (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0;
    return join(this.dir, `p${h.toString(16)}`);
  }
  get(principalId: string, runId: string) {
    if (!/^run_[0-9a-f-]{8,64}$/.test(runId)) return null;
    const f = join(this.pdir(principalId), `${runId}.json`);
    if (!existsSync(f)) return null;
    const r = JSON.parse(readFileSync(f, "utf8")) as JournalRecord;
    return r.principalId === principalId ? r : null;
  }
  findByDedupe(principalId: string, dedupeKey: string) {
    return this.list(principalId, 10_000).find((r) => r.dedupeKey === dedupeKey) ?? null;
  }
  put(rec: JournalRecord) {
    const d = this.pdir(rec.principalId);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, `${rec.runId}.json`), JSON.stringify(scrub(rec), null, 2));
  }
  list(principalId: string, limit: number) {
    const d = this.pdir(principalId);
    if (!existsSync(d)) return [];
    return readdirSync(d)
      .filter((f) => f.endsWith(".json"))
      .map((f) => JSON.parse(readFileSync(join(d, f), "utf8")) as JournalRecord)
      .filter((r) => r.principalId === principalId)
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
      .slice(0, limit);
  }
}
