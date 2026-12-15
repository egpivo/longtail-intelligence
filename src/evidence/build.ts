import type { Evidence, EvidenceLevel, Provenance, Unresolved } from "./types.ts";

export function evidence<T>(value: T, level: EvidenceLevel, provenance: Provenance[], caveats: string[] = []): Evidence<T> {
  return { value, level, provenance, caveats };
}

export function unresolved(field: string, reason: string, wouldResolve?: string): Unresolved {
  return wouldResolve ? { field, reason, wouldResolve } : { field, reason };
}

/** Parse a numeric string from an API. Returns null for missing or non-finite values. */
export function num(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}
