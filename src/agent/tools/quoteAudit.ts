/**
 * Tool A: Quote Quality Auditor (deterministic; no requests).
 *
 * Audits a Jupiter V2 exit ladder that Token Detail already fetched. It derives
 * each successful rung's output rate from raw integers, measures cross-rung
 * deterioration against the first successful rung, and compares the direction of
 * that deterioration with the direction of the API-reported priceImpact. Route
 * complexity and output deterioration are reported as separate dimensions.
 *
 * Method source: egpivo/blog-research experiments/dex_quote_stress
 * (audit_price_impact.py: derived impact vs a reference rung, sign-mismatch note;
 * build_ladder.py: route legs by size). Ported as method only; that study is
 * Ethereum (USDC→WETH/LINK/AAVE/MKR) and its results are not Solana findings.
 *
 * Jupiter V2 semantics, pinned by test/fixtures (jup_order_*.json):
 * priceImpact is in percentage points (stored ÷100 as a fraction) and equals
 * outUsdValue/inUsdValue − 1, so NEGATIVE means the seller receives less.
 */
import type { Evidence, Provenance } from "../../evidence/types.ts";
import type { LadderResult, LadderRungResult } from "../../quotes/ladder.ts";

/** Exact scale for ratio → number conversion (12 decimal places). */
const SCALE = 10n ** 12n;

/** Directional tolerance: changes within ±1 bp are treated as flat. */
export const DEFAULT_DIRECTION_TOLERANCE = 0.0001;
/** Quote-time span above which rungs are flagged as not close in time. */
export const DEFAULT_MAX_QUOTE_SPAN_MS = 15_000;

export type Direction = "worse" | "flat" | "better";

export interface AuditedRung {
  notionalUsd: number;
  status: "quoted" | "failed";
  /** Original failure reason for failed rungs; never replaced by an estimate. */
  failureReason: string | null;
  inAmountRaw: string;
  outAmountRaw: string | null;
  /** Output raw units per input raw unit (exact ratio rendered to 12 dp). Null when failed. */
  outputRate: number | null;
  /** 1 − outputRate_i / outputRate_baseline. Positive = fewer output units per input unit. */
  deteriorationVsBaseline: number | null;
  /** API priceImpact as stored (fraction; negative = seller receives less). Never overwritten. */
  apiPriceImpact: number | null;
  /** Direction implied by the API: priceImpact_baseline − priceImpact_i (positive = worse). */
  apiDirection: Direction | null;
  derivedDirection: Direction | null;
  /** Both directions known and non-flat, and they disagree. */
  directionMismatch: boolean;
  router: string | null;
  routerKind: string | null;
  routeHops: number;
  intermediateMints: string[];
  venues: string[];
  contextSlot: number | null;
  quotedAt: string | null;
  /** Provenance of this rung's quote, as recorded by Token Detail (Jupiter; empty if none). */
  provenance: Provenance[];
}

export interface RouteChange {
  fromNotionalUsd: number;
  toNotionalUsd: number;
  changes: ("router" | "routeHops" | "venues" | "intermediateMints")[];
}

export interface QuoteAudit {
  mode: LadderResult["mode"];
  /** Smallest successful rung, the reference for deterioration. */
  baselineNotionalUsd: number | null;
  rungs: AuditedRung[];
  quotedCount: number;
  failedCount: number;
  /** Rungs where derived deterioration and API impact move in opposite directions. */
  directionMismatches: number[];
  /** Rungs where the API reports a gain (priceImpact > 0): needs interpretation, not proof of improvement. */
  apiReportsGain: number[];
  /** Route complexity, separate from output deterioration. */
  routeComplexity: {
    maxRouteHops: number | null;
    routers: string[];
    intermediateMints: string[];
    changesBySize: RouteChange[];
  };
  timing: {
    firstQuotedAt: string | null;
    lastQuotedAt: string | null;
    spanMs: number | null;
    maxSpanMs: number;
    spanExceedsMax: boolean;
    slotSpan: number | null;
    /** True only if every quoted rung reports a slot. */
    slotsAvailable: boolean;
  };
  notes: string[];
}

/** Exact a·d / (b·c) rendered as a number with 12 decimal places; null if undefined. */
function ratio(a: bigint, b: bigint, c: bigint, d: bigint): number | null {
  const den = b * c;
  if (den === 0n) return null;
  const q = (a * d * SCALE) / den;
  return Number(q) / Number(SCALE);
}

/** Exact (out_b·in_i − out_i·in_b) / (out_b·in_i): 1 − rate_i/rate_b, truncated toward zero at 12 dp. */
function deterioration(outB: bigint, inB: bigint, outI: bigint, inI: bigint): number | null {
  const den = outB * inI;
  if (den === 0n) return null;
  const q = ((outB * inI - outI * inB) * SCALE) / den;
  return Number(q) / Number(SCALE);
}

const toBig = (s: string | null | undefined): bigint | null => (s && /^\d+$/.test(s) ? BigInt(s) : null);

function direction(x: number | null, tol: number): Direction | null {
  if (x === null || !Number.isFinite(x)) return null;
  return x > tol ? "worse" : x < -tol ? "better" : "flat";
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && [...a].sort().every((v, i) => v === [...b].sort()[i]);

export function auditExitQuoteLadder(ladder: LadderResult, opts: { directionTolerance?: number; maxQuoteSpanMs?: number } = {}): QuoteAudit {
  const tol = opts.directionTolerance ?? DEFAULT_DIRECTION_TOLERANCE;
  const maxSpanMs = opts.maxQuoteSpanMs ?? DEFAULT_MAX_QUOTE_SPAN_MS;
  const rungs = [...ladder.rungs].sort((x, y) => x.value.notionalUsd - y.value.notionalUsd);
  const ok = (r: Evidence<LadderRungResult>) => r.level !== "unresolved" && toBig(r.value.outAmountRaw) !== null && (toBig(r.value.outAmountRaw) ?? 0n) > 0n && (toBig(r.value.inAmountRaw) ?? 0n) > 0n;

  const base = rungs.find(ok) ?? null;
  const bIn = base ? toBig(base.value.inAmountRaw)! : null;
  const bOut = base ? toBig(base.value.outAmountRaw)! : null;
  const bImpact = base?.value.priceImpact ?? null;

  const audited: AuditedRung[] = rungs.map((r) => {
    const v = r.value;
    const common = {
      notionalUsd: v.notionalUsd,
      inAmountRaw: v.inAmountRaw,
      outAmountRaw: v.outAmountRaw,
      router: v.router,
      routerKind: v.routerKind ?? null,
      routeHops: v.routeHops,
      intermediateMints: [...v.intermediateMints],
      venues: [...v.distinctVenues],
      contextSlot: v.contextSlot,
      quotedAt: v.quotedAt || null,
      apiPriceImpact: v.priceImpact,
      provenance: [...r.provenance],
    };
    if (!ok(r)) {
      return { ...common, status: "failed", failureReason: v.failureReason ?? "no route returned", outputRate: null, deteriorationVsBaseline: null, apiDirection: null, derivedDirection: null, directionMismatch: false };
    }
    const iIn = toBig(v.inAmountRaw)!;
    const iOut = toBig(v.outAmountRaw)!;
    const outputRate = ratio(iOut, iIn, 1n, 1n);
    const det = bIn === null || bOut === null ? null : r === base ? 0 : deterioration(bOut, bIn, iOut, iIn);
    const apiDelta = bImpact !== null && v.priceImpact !== null ? bImpact - v.priceImpact : null;
    const derivedDirection = r === base ? null : direction(det, tol);
    const apiDirection = r === base ? null : direction(apiDelta, tol);
    const directionMismatch = !!derivedDirection && !!apiDirection && derivedDirection !== "flat" && apiDirection !== "flat" && derivedDirection !== apiDirection;
    return { ...common, status: "quoted", failureReason: null, outputRate, deteriorationVsBaseline: det, apiDirection, derivedDirection, directionMismatch };
  });

  const quoted = audited.filter((r) => r.status === "quoted");
  const changesBySize: RouteChange[] = [];
  for (let i = 1; i < quoted.length; i++) {
    const a = quoted[i - 1]!;
    const b = quoted[i]!;
    const changes: RouteChange["changes"] = [];
    if (a.router !== b.router) changes.push("router");
    if (a.routeHops !== b.routeHops) changes.push("routeHops");
    if (!sameSet(a.venues, b.venues)) changes.push("venues");
    if (!sameSet(a.intermediateMints, b.intermediateMints)) changes.push("intermediateMints");
    if (changes.length) changesBySize.push({ fromNotionalUsd: a.notionalUsd, toNotionalUsd: b.notionalUsd, changes });
  }

  const times = quoted.map((r) => (r.quotedAt ? Date.parse(r.quotedAt) : NaN)).filter(Number.isFinite);
  const spanMs = times.length >= 2 ? Math.max(...times) - Math.min(...times) : times.length === 1 ? 0 : null;
  const slots = quoted.map((r) => r.contextSlot);
  const slotsAvailable = quoted.length > 0 && slots.every((s) => typeof s === "number");
  const slotSpan = slotsAvailable && quoted.length > 0 ? Math.max(...(slots as number[])) - Math.min(...(slots as number[])) : null;

  const notes: string[] = [];
  if (ladder.mode === "screening_only") notes.push("Ladder is screening_only: no router quotes were requested or returned, so there is nothing to audit.");
  if (quoted.length > 0 && !slotsAvailable) notes.push("Quote context slots are unavailable: same-state comparison across rungs cannot be established; rungs may reflect different chain states.");
  if (spanMs !== null && spanMs > maxSpanMs) notes.push(`Quotes span ${spanMs} ms, above the ${maxSpanMs} ms review threshold: cross-rung differences may include state changes between requests.`);
  const mism = audited.filter((r) => r.directionMismatch).map((r) => r.notionalUsd);
  if (mism.length) notes.push("API priceImpact and derived output-rate deterioration move in opposite directions on some rungs; the API value is reported unchanged and needs interpretation.");
  const gains = audited.filter((r) => r.status === "quoted" && r.apiPriceImpact !== null && r.apiPriceImpact > 0).map((r) => r.notionalUsd);
  if (gains.length) notes.push("The API reports a positive priceImpact (a gain) on some rungs; this is API semantics, not proof of price improvement.");
  notes.push("Directional agreement is the diagnostic; API priceImpact is not expected to equal cross-rung deterioration numerically.");
  notes.push("Quotes are not realized executions; failed rungs are not interpolated.");

  return {
    mode: ladder.mode,
    baselineNotionalUsd: base?.value.notionalUsd ?? null,
    rungs: audited,
    quotedCount: quoted.length,
    failedCount: audited.length - quoted.length,
    directionMismatches: mism,
    apiReportsGain: gains,
    routeComplexity: {
      maxRouteHops: quoted.length ? Math.max(...quoted.map((r) => r.routeHops)) : null,
      routers: [...new Set(quoted.map((r) => r.router).filter((x): x is string => !!x))],
      intermediateMints: [...new Set(quoted.flatMap((r) => r.intermediateMints))],
      changesBySize,
    },
    timing: {
      firstQuotedAt: times.length ? new Date(Math.min(...times)).toISOString() : null,
      lastQuotedAt: times.length ? new Date(Math.max(...times)).toISOString() : null,
      spanMs,
      maxSpanMs,
      spanExceedsMax: spanMs !== null && spanMs > maxSpanMs,
      slotSpan,
      slotsAvailable,
    },
    notes,
  };
}
