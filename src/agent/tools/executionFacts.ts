/**
 * Execution evidence sheet (proposal stage, D25): turns Tool A/B results into
 * facts the existing validator (validateModelReport) can check, so MiniMax could
 * only interpret deterministic tool output. Not wired to any endpoint yet.
 *
 * Every fact carries the endpoints and fetch time of the records it rests on
 * (RPC, CoinGecko or Jupiter, as Token Detail recorded them). Facts derived from
 * several rungs cite all of those rungs. A fact with no source record has empty
 * sources and fetchedAt null, and its level says so; nothing is invented.
 */
import type { Provenance } from "../../evidence/types.ts";
import type { Fact } from "../facts.ts";
import { at, fmtInt, fmtUsd, srcs } from "../facts.ts";
import type { MarketSurface, Stage } from "./marketSurface.ts";
import type { QuoteAudit } from "./quoteAudit.ts";

const NA = "unavailable";

/**
 * Percent display that never shows a non-zero value as zero: 2 decimals when
 * |x| ≥ 0.01 percentage points, otherwise enough decimals for 2 significant digits.
 */
export function pctDisplay(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return NA;
  const x = v * 100;
  if (x === 0) return "0.00%";
  const digits = Math.abs(x) >= 0.01 ? 2 : Math.min(12, Math.max(2, 1 - Math.floor(Math.log10(Math.abs(x)))));
  return `${x.toFixed(digits)}%`;
}

const stageLevel = (s: Stage<string, unknown>): Fact["level"] => (s.level === "not_requested" ? "structural" : s.level);

export function buildExecutionFacts(audit: QuoteAudit, surface: MarketSurface, startId = 1): Fact[] {
  const facts: Fact[] = [];
  const add = (f: Pick<Fact, "label" | "value" | "display" | "level">, prov: Provenance[]) =>
    facts.push({ id: `E${startId + facts.length}`, section: "execution", sources: srcs(prov), fetchedAt: at(prov), ...f });
  const stage = (label: string, s: Stage<string, unknown>, display = s.status) => add({ label, value: s.status, display, level: stageLevel(s) }, s.provenance);

  stage("Mint identity stage (RPC)", surface.mintIdentity);
  stage("Public pool surface stage", surface.poolSurface);
  stage("Historical activity stage (reported)", surface.historicalActivity);
  stage("Execution access stage (router quotes)", surface.executionAccess);
  stage("Settlement stage", surface.settlement, "not requested");

  const quoted = audit.rungs.filter((r) => r.status === "quoted");
  const ladderProv = audit.rungs.flatMap((r) => r.provenance);
  const quotedProv = quoted.flatMap((r) => r.provenance);
  const base = audit.rungs.find((r) => r.status === "quoted" && r.notionalUsd === audit.baselineNotionalUsd);

  add({ label: "Quoted rungs", value: audit.quotedCount, display: fmtInt(audit.quotedCount), level: audit.rungs.length ? "derived" : "unresolved" }, ladderProv);
  add({ label: "Failed rungs (no interpolation)", value: audit.failedCount, display: fmtInt(audit.failedCount), level: audit.rungs.length ? "derived" : "unresolved" }, ladderProv);
  add({ label: "Baseline rung for deterioration", value: audit.baselineNotionalUsd, display: audit.baselineNotionalUsd === null ? NA : fmtUsd(audit.baselineNotionalUsd), level: base ? "derived" : "unresolved" }, base?.provenance ?? []);
  for (const r of audit.rungs) {
    const u = fmtUsd(r.notionalUsd);
    if (r.status === "failed") {
      add({ label: `Rung ${u}: quote failed`, value: null, display: NA, level: "unresolved" }, r.provenance);
      continue;
    }
    const detProv = [...(base?.provenance ?? []), ...r.provenance];
    add({ label: `Rung ${u}: output-rate deterioration vs baseline (raw integers)`, value: r.deteriorationVsBaseline, display: pctDisplay(r.deteriorationVsBaseline), level: r.deteriorationVsBaseline === null ? "unresolved" : "derived" }, detProv);
    add({ label: `Rung ${u}: API priceImpact as reported (negative = seller receives less)`, value: r.apiPriceImpact, display: pctDisplay(r.apiPriceImpact), level: r.apiPriceImpact === null ? "unresolved" : "quote_observation" }, r.provenance);
    add({ label: `Rung ${u}: route hops`, value: r.routeHops, display: fmtInt(r.routeHops), level: "quote_observation" }, r.provenance);
  }
  const qLevel: Fact["level"] = quoted.length ? "derived" : "unresolved";
  add({ label: "Rungs where API impact and derived deterioration disagree in direction", value: audit.directionMismatches.length, display: fmtInt(audit.directionMismatches.length), level: qLevel }, quotedProv);
  add({ label: "Route changes across sizes", value: audit.routeComplexity.changesBySize.length, display: fmtInt(audit.routeComplexity.changesBySize.length), level: qLevel }, quotedProv);
  add({ label: "Maximum route hops", value: audit.routeComplexity.maxRouteHops, display: audit.routeComplexity.maxRouteHops === null ? NA : fmtInt(audit.routeComplexity.maxRouteHops), level: audit.routeComplexity.maxRouteHops === null ? "unresolved" : "derived" }, quotedProv);
  add({ label: "Quote time span across rungs (ms)", value: audit.timing.spanMs, display: audit.timing.spanMs === null ? NA : fmtInt(audit.timing.spanMs), level: audit.timing.spanMs === null ? "unresolved" : "derived" }, quotedProv);
  add({ label: "Same-state comparison available (all rungs report a slot)", value: audit.timing.slotsAvailable, display: audit.timing.slotsAvailable ? "yes" : "no", level: "structural" }, quotedProv);
  return facts;
}
