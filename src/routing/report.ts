/**
 * Experiment orchestration and research report (sections A–F). No composite score.
 * Aggregates use STABLE sets only; every unstable, failed or blocked observation is
 * still listed. Medians only over values that exist; counts are always shown.
 */
import { usdToRaw } from "../quotes/ladder.ts";
import type { QuoteAdapter } from "./adapter.ts";
import { evaluateSet, requestBudget, rng, runMatchedSet, validateConfig, ConfigError, type ArmStatus, type MatchedSetRaw, type MatchedSetResult } from "./experiment.ts";
import { routerClass, type ExperimentConfig, type Intent, type RouterClass, type RouterId } from "./types.ts";

export const HARNESS_VERSION = "routing-harness/1";

export const LIMITATIONS = [
  "Quote-stage dependency only: quotes are not realized executions, and no transaction was built, signed or submitted.",
  "An API exclusion experiment is not a router outage: it does not measure outage resilience.",
  "Selected-router frequency in this probe is not production router market share.",
  "Quote output is not executable capacity; fallback ratio is the quality of the replacement quote, not liquidity.",
  "Route allocation (routePlan bps per leg) is not pool liquidity concentration; venue labels are not pools; RFQ (JupiterZ) and external aggregators (DFlow, OKX) are not AMM pools.",
  "All arms carry the same optional parameters, so the API reports mode \"manual\"; results may differ from the default \"ultra\" mode.",
  "Excluding JupiterZ may not remove JupiterZ liquidity embedded elsewhere; exclude-r identifies execution-path dependence, not a standalone router valuation.",
  "Jupiter V2 /order returns no context slot: same-state comparison relies on the A1/A2 bracket only.",
];

export interface ExperimentInput {
  inputMint: string;
  outputMint: string;
  inputDecimals: number;
  outputDecimals: number;
  reference: Intent["reference"];
}

export interface ExperimentRun {
  harness: string;
  adapter: string;
  startedAt: string;
  finishedAt: string;
  config: ExperimentConfig;
  requestBudget: number;
  requestsIssued: number;
  input: ExperimentInput;
  /** Raw observations, untouched. */
  raw: MatchedSetRaw[];
  /** Derived per-set metrics. */
  sets: MatchedSetResult[];
  intentsSkipped: { sizeUsd: number; reason: string }[];
}

export async function runExperiment(adapter: QuoteAdapter, input: ExperimentInput, cfg: ExperimentConfig, now: () => Date = () => new Date()): Promise<ExperimentRun> {
  validateConfig(cfg);
  const budget = requestBudget(cfg);
  if (budget > cfg.maxRequests) throw new ConfigError(`request budget ${budget} exceeds maxRequests ${cfg.maxRequests}`);
  const rand = rng(cfg.seed);
  const startedAt = now().toISOString();
  const raw: MatchedSetRaw[] = [];
  const skipped: ExperimentRun["intentsSkipped"] = [];
  let issued = 0;
  for (const sizeUsd of cfg.sizesUsd) {
    const amountRaw = usdToRaw(sizeUsd, input.reference.priceUsd, input.inputDecimals);
    if (!amountRaw) {
      skipped.push({ sizeUsd, reason: "could not size order from reference price" });
      continue;
    }
    const intent: Intent = { ...input, sizeUsd, amountRaw };
    for (let k = 0; k < cfg.observationsPerSize; k++) {
      const set = await runMatchedSet(adapter, intent, cfg, rand, `s${sizeUsd}-${k + 1}`);
      issued += set.quotes.filter((q) => q.respondedAt !== null).length;
      raw.push(set);
    }
  }
  return { harness: HARNESS_VERSION, adapter: adapter.name, startedAt, finishedAt: now().toISOString(), config: cfg, requestBudget: budget, requestsIssued: issued, input, raw, sets: raw.map((s) => evaluateSet(s, cfg)), intentsSkipped: skipped };
}

/* ---------------- report ---------------- */

const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

export interface RoutingReport {
  harness: string;
  generatedAt: string;
  pair: { inputMint: string; outputMint: string };
  config: ExperimentConfig;
  sets: { attempted: number; stable: number; unstable: { setId: string; reasons: string[] }[] };
  /** A. Router dependency: LOO bps by router × size (stable sets). */
  dependency: { router: RouterId; sizeUsd: number; n: number; medianLooBps: number | null; values: number[] }[];
  /** B. Fallback quality: q_−r / q_all by router × size (stable sets). */
  fallback: { router: RouterId; sizeUsd: number; n: number; medianFallbackRatio: number | null; fallbackRouters: string[] }[];
  /** C. Route composition per observation (all sets). */
  composition: { setId: string; arm: string; selectedRouter: string | null; routerClass: RouterClass; venues: string[]; intermediateMints: string[]; partialAllocationSteps: number }[];
  /** D. Size sensitivity: median LOO per router ordered by size (stable sets). */
  sizeSensitivity: { router: RouterId; bySize: { sizeUsd: number; medianLooBps: number | null; n: number }[] }[];
  /** E. Quote availability: arm outcomes (all sets). */
  availability: { router: RouterId; counts: Record<ArmStatus, number> }[];
  /** F. Evidence quality. */
  evidence: { driftBps: { setId: string; value: number | null }[]; spanMs: { setId: string; value: number | null }[]; apiModes: string[]; issues: string[]; seed: number; requestsIssued: number; requestBudget: number; referencePrice: Intent["reference"]; limitations: string[] };
}

export function buildReport(run: ExperimentRun, now: () => Date = () => new Date()): RoutingReport {
  const stable = run.sets.filter((s) => s.stable);
  const routers = run.config.routers;
  const sizes = run.config.sizesUsd;
  const okArms = (r: RouterId, size: number) => stable.filter((s) => s.sizeUsd === size).flatMap((s) => s.arms.filter((a) => a.router === r && a.status === "ok"));

  const dependency = routers.flatMap((router) => sizes.map((sizeUsd) => {
    const v = okArms(router, sizeUsd).map((a) => a.looBps!).filter(Number.isFinite);
    return { router, sizeUsd, n: v.length, medianLooBps: median(v), values: v };
  }));
  const fallback = routers.flatMap((router) => sizes.map((sizeUsd) => {
    const arms = okArms(router, sizeUsd);
    const v = arms.map((a) => a.fallbackRatio!).filter(Number.isFinite);
    return { router, sizeUsd, n: v.length, medianFallbackRatio: median(v), fallbackRouters: [...new Set(arms.map((a) => a.selectedRouter ?? "unknown"))] };
  }));
  const composition = run.raw.flatMap((set) => set.quotes.map((q) => {
    const venues = [...new Set(q.routePlan.map((s) => s.venueLabel).filter((x): x is string => !!x))];
    const mids = [...new Set(q.routePlan.flatMap((s) => [s.inputMint, s.outputMint]).filter((m): m is string => !!m && m !== q.request.inputMint && m !== q.request.outputMint))];
    return { setId: set.setId, arm: q.arm.kind === "baseline" ? q.arm.label : `exclude:${q.arm.router}`, selectedRouter: q.selectedRouter, routerClass: routerClass(q.selectedRouter), venues, intermediateMints: mids, partialAllocationSteps: q.routePlan.filter((s) => s.allocationBps !== null && s.allocationBps < 10_000).length };
  }));
  const sizeSensitivity = routers.map((router) => ({ router, bySize: [...sizes].sort((a, b) => a - b).map((sizeUsd) => { const d = dependency.find((x) => x.router === router && x.sizeUsd === sizeUsd)!; return { sizeUsd, medianLooBps: d.medianLooBps, n: d.n }; }) }));
  const zero = (): Record<ArmStatus, number> => ({ ok: 0, failed: 0, blocked: 0, exclusion_not_honoured: 0, baseline_unavailable: 0, mode_mismatch: 0 });
  const availability = routers.map((router) => {
    const counts = zero();
    for (const s of run.sets) for (const a of s.arms) if (a.router === router) counts[a.status]++;
    return { router, counts };
  });

  return {
    harness: run.harness,
    generatedAt: now().toISOString(),
    pair: { inputMint: run.input.inputMint, outputMint: run.input.outputMint },
    config: run.config,
    sets: { attempted: run.sets.length, stable: stable.length, unstable: run.sets.filter((s) => !s.stable).map((s) => ({ setId: s.setId, reasons: s.rejectionReasons })) },
    dependency,
    fallback,
    composition,
    sizeSensitivity,
    availability,
    evidence: {
      driftBps: run.sets.map((s) => ({ setId: s.setId, value: s.driftBps })),
      spanMs: run.sets.map((s) => ({ setId: s.setId, value: s.spanMs })),
      apiModes: [...new Set(run.raw.flatMap((s) => s.quotes.filter((q) => q.ok).map((q) => q.apiMode ?? "unknown")))],
      issues: [...run.sets.flatMap((s) => s.evidenceIssues.map((i) => `${s.setId}: ${i}`)), ...run.intentsSkipped.map((x) => `size $${x.sizeUsd}: ${x.reason}`)],
      seed: run.config.seed,
      requestsIssued: run.requestsIssued,
      requestBudget: run.requestBudget,
      referencePrice: run.input.reference,
      limitations: LIMITATIONS,
    },
  };
}

const f = (v: number | null, d = 2) => (v === null ? "n/a" : (Math.abs(v) < 0.5 * 10 ** -d ? 0 : v).toFixed(d));

export function renderMarkdown(r: RoutingReport): string {
  const L: string[] = [];
  L.push(`# Routing research report (${r.harness})`, "", `Pair: \`${r.pair.inputMint}\` → \`${r.pair.outputMint}\`. Generated ${r.generatedAt}. Seed ${r.evidence.seed}. Requests ${r.evidence.requestsIssued}/${r.evidence.requestBudget}.`, "");
  L.push(`Matched sets: ${r.sets.stable}/${r.sets.attempted} stable (drift < ${r.config.maxDriftBps} bps, span ≤ ${r.config.maxBracketSpanMs} ms). Quote-stage dependency only; see limitations.`, "");
  L.push("## A. Router dependency (median LOO bps, stable sets)", "", `| Router | ${r.config.sizesUsd.map((s) => `$${s}`).join(" | ")} |`, `|---|${r.config.sizesUsd.map(() => "---").join("|")}|`);
  for (const router of r.config.routers) L.push(`| ${router} | ${r.config.sizesUsd.map((s) => { const d = r.dependency.find((x) => x.router === router && x.sizeUsd === s)!; return `${f(d.medianLooBps)} (n=${d.n})`; }).join(" | ")} |`);
  L.push("", "## B. Fallback quality (median q₋ᵣ/q_all, stable sets)", "", `| Router | ${r.config.sizesUsd.map((s) => `$${s}`).join(" | ")} | Fallback routers |`, `|---|${r.config.sizesUsd.map(() => "---").join("|")}|---|`);
  for (const router of r.config.routers) {
    const rows = r.fallback.filter((x) => x.router === router);
    L.push(`| ${router} | ${r.config.sizesUsd.map((s) => { const d = rows.find((x) => x.sizeUsd === s)!; return `${f(d.medianFallbackRatio, 4)} (n=${d.n})`; }).join(" | ")} | ${[...new Set(rows.flatMap((x) => x.fallbackRouters))].join(", ") || "—"} |`);
  }
  L.push("", "## C. Route composition", "", "| Set | Arm | Selected router | Class | Venues | Intermediate mints | Partial-allocation steps |", "|---|---|---|---|---|---|---|");
  for (const c of r.composition) L.push(`| ${c.setId} | ${c.arm} | ${c.selectedRouter ?? "—"} | ${c.routerClass} | ${c.venues.join(", ") || "—"} | ${c.intermediateMints.map((m) => m.slice(0, 4) + "…").join(", ") || "—"} | ${c.partialAllocationSteps} |`);
  L.push("", "## D. Size sensitivity", "");
  for (const s of r.sizeSensitivity) L.push(`- ${s.router}: ${s.bySize.map((b) => `$${b.sizeUsd} → ${f(b.medianLooBps)} bps (n=${b.n})`).join("; ")}`);
  L.push("", "## E. Quote availability (all sets)", "", "| Router | ok | failed | blocked | not honoured | no baseline | mode mismatch |", "|---|---|---|---|---|---|---|");
  for (const a of r.availability) L.push(`| ${a.router} | ${a.counts.ok} | ${a.counts.failed} | ${a.counts.blocked} | ${a.counts.exclusion_not_honoured} | ${a.counts.baseline_unavailable} | ${a.counts.mode_mismatch} |`);
  L.push("", "## F. Evidence quality", "", `- API modes: ${r.evidence.apiModes.join(", ") || "—"}`, `- Reference price: $${r.evidence.referencePrice.priceUsd} at ${r.evidence.referencePrice.observedAt}`);
  for (const d of r.evidence.driftBps) L.push(`- ${d.setId}: drift ${f(d.value)} bps, span ${f(r.evidence.spanMs.find((x) => x.setId === d.setId)!.value, 0)} ms`);
  for (const u of r.sets.unstable) L.push(`- REJECTED ${u.setId}: ${u.reasons.join("; ")}`);
  for (const i of r.evidence.issues) L.push(`- issue: ${i}`);
  L.push("", "### Limitations", "", ...r.evidence.limitations.map((x) => `- ${x}`));
  return L.join("\n") + "\n";
}
