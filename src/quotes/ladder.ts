import { evidence, unresolved } from "../evidence/build.ts";
import type { Evidence, Provenance, Unresolved } from "../evidence/types.ts";
import type { JupiterClient } from "../sources/jupiter.ts";
import { parseOrder } from "./jupiterV2.ts";
import type { ExitLadder, ExitQuoteRung } from "./types.ts";

export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const USDC_DECIMALS = 6;
export const DEFAULT_RUNGS_USD = [100, 1_000, 10_000, 50_000, 100_000] as const;

export const RUNG_CAVEATS = [
  "Router quote, not a realized execution.",
  "minOutAmountRaw is the quote's minimum output after slippage, not an on-chain guarantee: no transaction was built or submitted.",
  "Excludes landing fees, MEV, and state changes between rungs.",
  "A ladder of quotes is not total executable market capacity.",
];

/** Mint-specific USD reference price used to size rungs (D8). */
export interface ReferencePrice {
  mint: string;
  priceUsd: number;
  /** When the price was obtained (source provides no per-price timestamp). */
  observedAt: string;
  provenance: Provenance[];
}

/** Parse a finite non-negative JS number's shortest decimal repr into (digits, scale): value = digits / 10^scale. */
function toScaled(n: number): { digits: bigint; scale: number } | null {
  if (!Number.isFinite(n) || n < 0) return null;
  const m = String(n).match(/^(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/i);
  if (!m) return null;
  const frac = m[2] ?? "";
  let digits = BigInt(`${m[1]}${frac}`);
  let scale = frac.length - Number(m[3] ?? 0);
  if (scale < 0) { digits *= 10n ** BigInt(-scale); scale = 0; }
  return { digits, scale };
}

/**
 * USD notional -> raw base units with exact integer math:
 * floor(notional * 10^decimals / price), where notional and price are taken at their
 * shortest decimal representation. No floating-point division is involved.
 */
export function usdToRaw(notionalUsd: number, priceUsd: number, decimals: number): string | null {
  if (!(notionalUsd > 0) || !(priceUsd > 0) || !Number.isInteger(decimals) || decimals < 0 || decimals > 18) return null;
  const a = toScaled(notionalUsd);
  const b = toScaled(priceUsd);
  if (!a || !b || b.digits === 0n) return null;
  // (a.d / 10^a.s) * 10^dec / (b.d / 10^b.s) = a.d * 10^(dec + b.s) / (b.d * 10^a.s)
  const raw = (a.digits * 10n ** BigInt(decimals + b.scale)) / (b.digits * 10n ** BigInt(a.scale));
  if (raw <= 0n || raw >= 10n ** BigInt(21 + decimals)) return null;
  return raw.toString();
}

/** Raw integer string -> number of tokens. Precision beyond ~15 digits is not needed for prices. */
export function rawToUnits(raw: string, decimals: number): number {
  return Number(raw) / 10 ** decimals;
}

/** Routers whose route steps are AMM pool hops. Allowlist: anything not listed is never called AMM. */
export const AMM_ROUTERS = new Set(["metis"]);
/** Known RFQ / external routers (route steps are not AMM pools). */
export const NON_AMM_ROUTERS = new Set(["jupiterz", "dflow", "okx"]);
export type RouterKind = "amm" | "rfq_external" | "unknown";
export function classifyRouter(router: string | null): RouterKind {
  if (router !== null && AMM_ROUTERS.has(router)) return "amm";
  if (router !== null && NON_AMM_ROUTERS.has(router)) return "rfq_external";
  return "unknown";
}
export const UNKNOWN_ROUTER_CAVEAT =
  "Router is not on the known AMM allowlist; route steps are not interpreted as AMM pools.";
export const NON_AMM_CAVEAT =
  "Filled by an RFQ/external router: route steps do not describe AMM pools, so venue counts here are not pool fragmentation.";

export interface LadderRungResult extends ExitQuoteRung {
  /** true only when the router is on the AMM allowlist (metis). Unknown routers are false. */
  ammRoute: boolean;
  routerKind: RouterKind;
  /** outUSDC / notionalUsd: share of reference value the quote returns. */
  valueRetention: number | null;
  /** 1 - effectivePrice_k / effectivePrice_firstQuoted. */
  degradationVsFirst: number | null;
  distinctVenues: string[];
  intermediateMints: string[];
  failureReason: string | null;
}

export type LadderResult = Omit<ExitLadder, "rungs"> & { rungs: Evidence<LadderRungResult>[] };

export async function buildExitLadder(args: {
  mint: string;
  decimals: number | null;
  referencePrice: ReferencePrice | null;
  jupiter: Pick<JupiterClient, "order">;
  rungsUsd?: readonly number[];
  slippageBps?: number;
  now?: () => Date;
}): Promise<LadderResult> {
  const now = args.now ?? (() => new Date());
  const rungsUsd = args.rungsUsd ?? DEFAULT_RUNGS_USD;
  const slippageBps = args.slippageBps ?? 50;
  const gaps: Unresolved[] = [];
  const base = { inputMint: args.mint, outputMint: USDC_MINT };

  if (args.decimals === null) {
    gaps.push(unresolved("ladder", "Mint decimals unknown", "Verified mint account via RPC"));
    return { mode: "screening_only", ...base, rungs: [], unresolved: gaps };
  }
  const ref = args.referencePrice;
  if (!ref || ref.mint !== args.mint || !(ref.priceUsd > 0)) {
    gaps.push(unresolved("ladder", "No verified mint-specific USD reference price (D8); no quotes requested", "CoinGecko onchain token price_usd for this mint"));
    return { mode: "screening_only", ...base, rungs: [], unresolved: gaps };
  }

  const rungs: Evidence<LadderRungResult>[] = [];
  let firstPrice: number | null = null;
  for (const notionalUsd of rungsUsd) {
    const inAmountRaw = usdToRaw(notionalUsd, ref.priceUsd, args.decimals);
    const quotedAt = now().toISOString();
    if (!inAmountRaw) {
      gaps.push(unresolved(`ladder.${notionalUsd}`, "Could not size rung from reference price"));
      continue;
    }
    const res = await args.jupiter.order({ inputMint: args.mint, outputMint: USDC_MINT, amountRaw: inAmountRaw, slippageBps });
    if (!res.ok) {
      const empty: LadderRungResult = {
        notionalUsd, inAmountRaw, outAmountRaw: null, minOutAmountRaw: null, effectivePrice: null, priceImpact: null,
        router: null, routeLabels: [], routeHops: 0, contextSlot: null, requestId: null, quotedAt, ammRoute: false, routerKind: "unknown",
        valueRetention: null, degradationVsFirst: null, distinctVenues: [], intermediateMints: [], failureReason: res.reason,
      };
      rungs.push(evidence(empty, "unresolved", [], [...RUNG_CAVEATS, `No quote: ${res.reason}`]));
      continue;
    }
    const parsed = parseOrder(res.body, { notionalUsd, inAmountRaw, quotedAt });
    const outUsdc = parsed.outAmountRaw ? rawToUnits(parsed.outAmountRaw, USDC_DECIMALS) : null;
    const inUnits = rawToUnits(parsed.inAmountRaw, args.decimals);
    const effectivePrice = outUsdc !== null && inUnits > 0 ? outUsdc / inUnits : null;
    if (firstPrice === null && effectivePrice !== null && effectivePrice > 0) firstPrice = effectivePrice;
    const steps = res.body.routePlan ?? [];
    const mids = new Set<string>();
    for (const s of steps as any[]) {
      for (const m of [s?.swapInfo?.inputMint, s?.swapInfo?.outputMint]) {
        if (typeof m === "string" && m !== args.mint && m !== USDC_MINT) mids.add(m);
      }
    }
    const routerKind = classifyRouter(parsed.router);
    const ammRoute = routerKind === "amm";
    const rung: LadderRungResult = {
      ...parsed,
      ammRoute,
      routerKind,
      effectivePrice,
      valueRetention: outUsdc !== null ? outUsdc / notionalUsd : null,
      degradationVsFirst: effectivePrice !== null && firstPrice ? 1 - effectivePrice / firstPrice : null,
      distinctVenues: [...new Set(parsed.routeLabels)],
      intermediateMints: [...mids],
      failureReason: null,
    };
    rungs.push(evidence(rung, "quote_observation", [res.provenance], routerKind === "amm" ? RUNG_CAVEATS : [...RUNG_CAVEATS, routerKind === "rfq_external" ? NON_AMM_CAVEAT : UNKNOWN_ROUTER_CAVEAT]));
  }

  const quoted = rungs.filter((r) => r.level === "quote_observation");
  if (quoted.length > 0 && quoted.every((r) => r.value.contextSlot === null)) {
    gaps.push(unresolved("ladder.contextSlot", "Jupiter V2 /order does not report a slot; state drift across rungs is bounded only by quote timestamps"));
  }
  return { mode: quoted.length > 0 ? "quoted" : "screening_only", ...base, rungs, unresolved: gaps };
}
