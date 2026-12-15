/**
 * Durable Object storage adapters for the remote MCP (D28). Both are synchronous, over the
 * SQLite-backed KV of one Durable Object instance, so they satisfy the existing Journal and
 * LimitStore interfaces unchanged.
 *
 * Keys: journal records under `j:<principalKey>:<runId>`, where principalKey is a 64-bit
 * FNV-1a hash of the principal id. FNV-1a is a fast, NON-cryptographic hash: it partitions
 * keys and keeps the raw subject out of key names, but it is not anonymization (a known
 * subject can be hashed and matched, and records themselves contain principalId). Isolation
 * does not rely on the hash: every read re-checks the record's exact principalId.
 * Limiter events are stored under `limits:events`.
 * Records are scrubbed before storage (scrub()) and each principal keeps at most
 * maxRecordsPerPrincipal records (oldest deleted first).
 */
import { scrub, type Journal, type JournalRecord } from "./journal.ts";
import type { LimitEvent, LimitStore } from "./limits.ts";

export interface SyncKv {
  get(key: string): unknown;
  put(key: string, value: unknown): void;
  delete(key: string): boolean;
  list(options?: { prefix?: string }): Iterable<[string, unknown]>;
}

const RUN_ID_RE = /^run_[0-9a-f-]{8,64}$/;

/** Deterministic key partition for a principal id: FNV-1a 64-bit, hex. Not cryptographic. */
export function principalKey(principalId: string): string {
  let h = 0xcbf29ce484222325n;
  for (const b of new TextEncoder().encode(principalId)) {
    h ^= BigInt(b);
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h.toString(16).padStart(16, "0");
}

export class KvJournal implements Journal {
  private readonly kv: SyncKv;
  private readonly maxPerPrincipal: number;
  constructor(kv: SyncKv, maxRecordsPerPrincipal = 200) {
    this.kv = kv;
    this.maxPerPrincipal = maxRecordsPerPrincipal;
  }
  private prefix(principalId: string) {
    return `j:${principalKey(principalId)}:`;
  }
  private all(principalId: string): JournalRecord[] {
    const out: JournalRecord[] = [];
    for (const [, v] of this.kv.list({ prefix: this.prefix(principalId) })) {
      const r = v as JournalRecord;
      if (r && r.principalId === principalId) out.push(r);
    }
    return out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  }
  get(principalId: string, runId: string) {
    if (!RUN_ID_RE.test(runId)) return null;
    const r = this.kv.get(this.prefix(principalId) + runId) as JournalRecord | undefined;
    return r && r.principalId === principalId ? structuredClone(r) : null;
  }
  findByDedupe(principalId: string, dedupeKey: string) {
    return this.all(principalId).find((r) => r.dedupeKey === dedupeKey) ?? null;
  }
  put(rec: JournalRecord) {
    if (!RUN_ID_RE.test(rec.runId)) throw new Error("invalid run id");
    this.kv.put(this.prefix(rec.principalId) + rec.runId, scrub(structuredClone(rec)));
    const recs = this.all(rec.principalId);
    for (const old of recs.slice(this.maxPerPrincipal)) this.kv.delete(this.prefix(old.principalId) + old.runId);
  }
  list(principalId: string, limit: number) {
    return this.all(principalId).slice(0, limit);
  }
}

export class KvLimitStore implements LimitStore {
  private readonly kv: SyncKv;
  constructor(kv: SyncKv) {
    this.kv = kv;
  }
  load(): LimitEvent[] {
    const v = this.kv.get("limits:events");
    return Array.isArray(v) ? (v as LimitEvent[]).filter((e) => e && typeof e.at === "number" && typeof e.principal === "string") : [];
  }
  save(events: LimitEvent[]) {
    this.kv.put("limits:events", events);
  }
}
