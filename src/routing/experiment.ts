/**
 * Matched router leave-one-out (LOO) experiment.
 * Method: "Who Owns Execution on Solana?" (egpivo.dev, 2026-08-23):
 *   A1 (all routers) → exclusion arms in seeded random order → A2 (all routers).
 *   q_all = midpoint(A1, A2); LOO_r = 10,000 × (q_all / q_−r − 1) bps; fallback_r = q_−r / q_all.
 *   A set is stable when |A1 − A2| < maxDriftBps (relative to the midpoint) and the bracket
 *   span (A1 request → A2 response) ≤ maxBracketSpanMs. Unstable sets are kept, with reasons.
 * All arithmetic on raw integer amounts; missing values are null, never zero.
 */
import { DOCUMENTED_ROUTERS, routerClass, type Arm, type ExperimentConfig, type Intent, type QuoteRequest, type RawQuote, type RouterClass, type RouterId } from "./types.ts";
import type { QuoteAdapter } from "./adapter.ts";

/* ---------------- seeded randomisation ---------------- */

/** mulberry32: small, deterministic PRNG. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function shuffle<T>(xs: readonly T[], rand: () => number): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

/* ---------------- config validation ---------------- */

export class ConfigError extends Error {}

/** The API accepts unknown router ids silently (verified), so they are rejected here. */
export function validateConfig(c: ExperimentConfig): void {
  if (!c.routers.length) throw new ConfigError("at least one router to exclude is required");
  for (const r of c.routers) if (!(DOCUMENTED_ROUTERS as readonly string[]).includes(r)) throw new ConfigError(`unknown router "${r}"; documented: ${DOCUMENTED_ROUTERS.join(", ")}`);
  if (new Set(c.routers).size !== c.routers.length) throw new ConfigError("duplicate router in exclusion list");
  if (!c.sizesUsd.length || c.sizesUsd.some((s) => !(s > 0) || !Number.isFinite(s))) throw new ConfigError("sizes must be positive numbers");
  if (!Number.isInteger(c.observationsPerSize) || c.observationsPerSize < 1) throw new ConfigError("observationsPerSize must be a positive integer");
  if (!(c.maxDriftBps > 0) || !(c.maxBracketSpanMs > 0)) throw new ConfigError("bracket thresholds must be positive");
  if (!Number.isInteger(c.slippageBps) || c.slippageBps < 0 || c.slippageBps > 10_000) throw new ConfigError("slippageBps must be 0–10000");
}

/** Requests one run would issue: per set, 2 baselines + one arm per router. */
export const requestBudget = (c: ExperimentConfig) => c.sizesUsd.length * c.observationsPerSize * (2 + c.routers.length);

/* ---------------- matched set ---------------- */

export interface MatchedSetRaw {
  setId: string;
  intent: Intent;
  armOrder: RouterId[];
  quotes: RawQuote[];
}

export async function runMatchedSet(adapter: QuoteAdapter, intent: Intent, cfg: ExperimentConfig, rand: () => number, setId: string): Promise<MatchedSetRaw> {
  const base = (excludeRouters: RouterId[]): QuoteRequest => ({ inputMint: intent.inputMint, outputMint: intent.outputMint, amountRaw: intent.amountRaw, excludeRouters, slippageBps: cfg.slippageBps });
  const armOrder = shuffle(cfg.routers, rand);
  const quotes: RawQuote[] = [];
  const run = async (arm: Arm, req: QuoteRequest) => quotes.push(await adapter.quote(arm, req));
  await run({ kind: "baseline", label: "A1" }, base([]));
  for (const r of armOrder) {
    if (!adapter.supportsRouterExclusion) {
      quotes.push({ arm: { kind: "exclude", router: r }, request: base([r]), requestedAt: new Date(0).toISOString(), respondedAt: null, httpStatus: null, ok: false, failureReason: "BLOCKED: adapter does not support router exclusion", apiMode: null, selectedRouter: null, inAmountRaw: null, outAmountRaw: null, priceImpactPoints: null, requestId: null, routePlan: [], provenance: null });
      continue;
    }
    await run({ kind: "exclude", router: r }, base([r]));
  }
  await run({ kind: "baseline", label: "A2" }, base([]));
  return { setId, intent, armOrder, quotes };
}

/* ---------------- derived metrics ---------------- */

const SCALE = 10n ** 12n;
const big = (s: string | null): bigint | null => (s !== null && /^\d+$/.test(s) ? BigInt(s) : null);
/** a / b as a number with 12 dp, exact integer division. */
const div = (a: bigint, b: bigint): number | null => (b === 0n ? null : Number((a * SCALE) / b) / Number(SCALE));

export type ArmStatus = "ok" | "failed" | "blocked" | "exclusion_not_honoured" | "baseline_unavailable" | "mode_mismatch";

export interface ArmResult {
  router: RouterId;
  status: ArmStatus;
  reason: string | null;
  outAmountRaw: string | null;
  /** 10,000 × (q_all / q_−r − 1). Null unless status ok and the set has a usable reference. */
  looBps: number | null;
  /** q_−r / q_all. */
  fallbackRatio: number | null;
  selectedRouter: string | null;
  selectedRouterClass: RouterClass;
  venues: string[];
  intermediateMints: string[];
  /**
   * Number of routePlan steps whose reported `bps` is below 10000. The Jupiter V2 OpenAPI describes
   * `bps` as the share of the total swap routed through the step, but live responses (2026-12-13) show
   * a second hop at 10000 after a 1478-bps first hop, so the field's base is not verified. In a
   * multi-hop split route a branch can contribute several steps or none, so this is NOT a branch,
   * pool or venue count and says nothing about liquidity share or capacity.
   */
  partialAllocationSteps: number;
  requestId: string | null;
}

export interface MatchedSetResult {
  setId: string;
  sizeUsd: number;
  amountRaw: string;
  armOrder: RouterId[];
  a1: { outAmountRaw: string | null; selectedRouter: string | null; requestedAt: string; ok: boolean; reason: string | null };
  a2: { outAmountRaw: string | null; selectedRouter: string | null; respondedAt: string | null; ok: boolean; reason: string | null };
  /** Midpoint of A1/A2 (raw, floor). Null if either baseline is missing. */
  qAllRaw: string | null;
  /** |A1 − A2| / midpoint, in bps. */
  driftBps: number | null;
  spanMs: number | null;
  stable: boolean;
  rejectionReasons: string[];
  arms: ArmResult[];
  evidenceIssues: string[];
}

function routeSummary(q: RawQuote) {
  const venues = [...new Set(q.routePlan.map((s) => s.venueLabel).filter((v): v is string => !!v))];
  const mids = new Set<string>();
  for (const s of q.routePlan) for (const m of [s.inputMint, s.outputMint]) if (m && m !== q.request.inputMint && m !== q.request.outputMint) mids.add(m);
  const partialAllocationSteps = q.routePlan.filter((s) => s.allocationBps !== null && s.allocationBps < 10_000).length;
  return { venues, intermediateMints: [...mids], partialAllocationSteps };
}

export function evaluateSet(raw: MatchedSetRaw, cfg: Pick<ExperimentConfig, "maxDriftBps" | "maxBracketSpanMs">): MatchedSetResult {
  const a1 = raw.quotes.find((q) => q.arm.kind === "baseline" && q.arm.label === "A1");
  const a2 = raw.quotes.find((q) => q.arm.kind === "baseline" && q.arm.label === "A2");
  const reasons: string[] = [];
  const issues: string[] = [];
  const o1 = a1?.ok ? big(a1.outAmountRaw) : null;
  const o2 = a2?.ok ? big(a2.outAmountRaw) : null;
  if (!a1?.ok) reasons.push(`A1 unavailable: ${a1?.failureReason ?? "missing"}`);
  if (!a2?.ok) reasons.push(`A2 unavailable: ${a2?.failureReason ?? "missing"}`);

  let qAll: bigint | null = null;
  let driftBps: number | null = null;
  if (o1 !== null && o2 !== null) {
    qAll = (o1 + o2) / 2n;
    const d = o1 > o2 ? o1 - o2 : o2 - o1;
    driftBps = qAll === 0n ? null : Number((d * 10_000n * SCALE) / qAll) / Number(SCALE);
    if (driftBps === null) reasons.push("baseline midpoint is zero");
    else if (driftBps >= cfg.maxDriftBps) reasons.push(`A1/A2 drift ${driftBps.toFixed(2)} bps ≥ ${cfg.maxDriftBps} bps`);
  }
  const t0 = a1 ? Date.parse(a1.requestedAt) : NaN;
  const t1 = a2?.respondedAt ? Date.parse(a2.respondedAt) : NaN;
  const spanMs = Number.isFinite(t0) && Number.isFinite(t1) ? t1 - t0 : null;
  if (spanMs === null) reasons.push("bracket span unavailable (missing timestamps)");
  else if (spanMs > cfg.maxBracketSpanMs) reasons.push(`bracket span ${spanMs} ms > ${cfg.maxBracketSpanMs} ms`);

  // Comparability: every successful arm must share one API mode.
  const modes = new Set(raw.quotes.filter((q) => q.ok).map((q) => q.apiMode ?? "unknown"));
  if (modes.size > 1) reasons.push(`API mode differs across arms (${[...modes].join(", ")})`);

  // Evidence checks (kept visible, not fatal unless they break comparability).
  const ids = raw.quotes.map((q) => q.requestId).filter((x): x is string => !!x);
  if (new Set(ids).size !== ids.length) {
    issues.push("duplicate requestId within the set (possible cached or replayed response)");
    reasons.push("duplicate observation");
  }
  for (const q of raw.quotes) {
    if (q.ok && !q.provenance) issues.push(`${armName(q.arm)}: missing provenance`);
    if (q.ok && !q.requestId) issues.push(`${armName(q.arm)}: missing requestId`);
    if (q.ok && !q.respondedAt) issues.push(`${armName(q.arm)}: missing response timestamp`);
  }
  const stable = reasons.length === 0;

  const arms: ArmResult[] = raw.armOrder.map((r) => {
    const q = raw.quotes.find((x) => x.arm.kind === "exclude" && x.arm.router === r);
    const summary = q ? routeSummary(q) : { venues: [], intermediateMints: [], partialAllocationSteps: 0 };
    const baseArm = { router: r, outAmountRaw: q?.outAmountRaw ?? null, selectedRouter: q?.selectedRouter ?? null, selectedRouterClass: routerClass(q?.selectedRouter ?? null), requestId: q?.requestId ?? null, ...summary };
    const none = (status: ArmStatus, reason: string | null): ArmResult => ({ ...baseArm, status, reason, looBps: null, fallbackRatio: null });
    if (!q) return none("failed", "arm not recorded");
    if (q.failureReason?.startsWith("BLOCKED")) return none("blocked", q.failureReason);
    if (!q.ok) return none("failed", q.failureReason ?? "no quote");
    if (q.selectedRouter === r) return none("exclusion_not_honoured", `API selected excluded router ${r}`);
    if (modes.size > 1) return none("mode_mismatch", "arms returned different API modes");
    const qr = big(q.outAmountRaw);
    if (qAll === null || qAll === 0n || qr === null || qr === 0n) return none("baseline_unavailable", "no all-router reference for this set");
    // LOO = 10,000 × (q_all − q_−r) / q_−r ; fallback = q_−r / q_all
    const looBps = Number(((qAll - qr) * 10_000n * SCALE) / qr) / Number(SCALE);
    return { ...baseArm, status: "ok", reason: null, looBps, fallbackRatio: div(qr, qAll) };
  });

  return {
    setId: raw.setId,
    sizeUsd: raw.intent.sizeUsd,
    amountRaw: raw.intent.amountRaw,
    armOrder: raw.armOrder,
    a1: { outAmountRaw: a1?.outAmountRaw ?? null, selectedRouter: a1?.selectedRouter ?? null, requestedAt: a1?.requestedAt ?? "", ok: !!a1?.ok, reason: a1?.failureReason ?? null },
    a2: { outAmountRaw: a2?.outAmountRaw ?? null, selectedRouter: a2?.selectedRouter ?? null, respondedAt: a2?.respondedAt ?? null, ok: !!a2?.ok, reason: a2?.failureReason ?? null },
    qAllRaw: qAll === null ? null : qAll.toString(),
    driftBps,
    spanMs,
    stable,
    rejectionReasons: reasons,
    arms,
    evidenceIssues: issues,
  };
}

const armName = (a: Arm) => (a.kind === "baseline" ? a.label : `exclude:${a.router}`);
