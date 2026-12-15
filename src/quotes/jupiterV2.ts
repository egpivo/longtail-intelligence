import type { ExitQuoteRung } from "./types.ts";

/** Subset of the documented Jupiter Swap V2 `/order` 200 response. */
export interface JupiterV2Order {
  inAmount?: string;
  outAmount?: string;
  otherAmountThreshold?: string;
  /** Percentage points: -0.1 means -0.1%. */
  priceImpact?: number;
  /** Deprecated decimal ratio. Not used. */
  priceImpactPct?: string;
  router?: string;
  routePlan?: { swapInfo?: { label?: string; ammKey?: string } }[];
  contextSlot?: number;
  requestId?: string;
  transaction?: string | null;
}

export class UnexpectedTransactionError extends Error {
  constructor() {
    super("Jupiter /order returned a transaction; read-only quotes must omit taker");
    this.name = "UnexpectedTransactionError";
  }
}

/** Percentage points -> decimal fraction (V2 docs: divide by 100). */
export function priceImpactFraction(priceImpactPoints: number | undefined): number | null {
  return typeof priceImpactPoints === "number" && Number.isFinite(priceImpactPoints)
    ? priceImpactPoints / 100
    : null;
}

export function parseOrder(
  body: JupiterV2Order,
  ctx: { notionalUsd: number; inAmountRaw: string; quotedAt: string },
): ExitQuoteRung {
  if (body.transaction !== null && body.transaction !== undefined) {
    throw new UnexpectedTransactionError();
  }
  const labels = (body.routePlan ?? []).map((s) => s.swapInfo?.label ?? "unknown");
  return {
    notionalUsd: ctx.notionalUsd,
    inAmountRaw: body.inAmount ?? ctx.inAmountRaw,
    outAmountRaw: body.outAmount ?? null,
    minOutAmountRaw: body.otherAmountThreshold ?? null,
    effectivePrice: null, // needs decimals; computed in the ladder (G1)
    priceImpact: priceImpactFraction(body.priceImpact),
    router: body.router ?? null,
    routeLabels: labels,
    routeHops: labels.length,
    contextSlot: typeof body.contextSlot === "number" ? body.contextSlot : null,
    requestId: body.requestId ?? null,
    quotedAt: ctx.quotedAt,
  };
}
