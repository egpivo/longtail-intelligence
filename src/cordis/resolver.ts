/**
 * CORDIS deterministic capability resolver (Stage 1, D29).
 *
 * The LLM extracts structured intent; this function decides. Input is validated, the
 * intent table (Owner-reviewed, D30) maps facts to manifest ids, hard constraints are applied (status
 * active, scopes held by the verified principal, onChain none, budget ≤ probe cap), and the
 * result is one of: an ExecutionPlan, a Clarification, or a CapabilityGap. Every
 * considered capability gets an accept/reject decision with reasons.
 *
 * It never executes a tool, makes a request, writes a journal record, changes
 * permissions, installs anything or uses an LLM. Same input + same scopes + same registry
 * ⇒ same output and the same resolutionId (no timestamps are hashed).
 */
import { z } from "zod";
import { probeBudget } from "../mcp/budget.ts";
import type { Capability, ToolName } from "../mcp/capability.ts";
import { canonical, sha256Hex } from "../mcp/journal.ts";
import { DEFAULT_LIMITS } from "../mcp/limits.ts";
import { DOCUMENTED_ROUTERS } from "../routing/types.ts";
import { FACT_RE, INTENT_TYPES, type IntentType } from "./manifest.ts";
import { Registry, type RegistryEntry } from "./registry.ts";

const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const RUN_ID_RE = /^run_[0-9a-f-]{8,64}$/;
/** V1 fixes one observation per size (PR #12 policy). */
export const V1_OBSERVATIONS_PER_SIZE = 1;

export const ResolveInputSchema = z
  .object({
    intentType: z.enum(INTENT_TYPES).describe("A discovery · B exitability · C evidence lookup · D route composition"),
    requestedFacts: z.array(z.string().regex(FACT_RE)).max(8).default([]).describe("Facts the user asked for, e.g. router_dependency; empty = the intent's defaults. Unknown facts yield a CapabilityGap."),
    mint: z.string().max(64).optional().describe("Solana mint exactly as the user supplied it. Never derived from a symbol."),
    symbol: z.string().max(32).optional().describe("Token symbol if the user gave only a symbol; it is never resolved to a mint."),
    runId: z.string().max(80).optional().describe("Existing LongTail runId (intents C and D)."),
    sizesUsd: z.array(z.number()).max(5).optional().describe("Requested exit sizes in USD (intent B)."),
    routers: z.array(z.enum(DOCUMENTED_ROUTERS)).min(1).max(4).optional().describe("Narrow the routers to exclude (distinct); default: all documented routers."),
  })
  .strict()
  // Same rule as TOOL_SCHEMAS.run_router_loo, so no plan can carry arguments the tool rejects.
  .refine((a) => !a.routers || new Set(a.routers).size === a.routers.length, { message: "duplicate router", path: ["routers"] });
export type ResolveInput = z.infer<typeof ResolveInputSchema>;

const Decision = z.object({ capabilityId: z.string(), version: z.string().nullable(), accepted: z.boolean(), reasons: z.array(z.string()) }).strict();
const Step = z
  .object({
    stepId: z.string(),
    capabilityId: z.string(),
    tool: z.string(),
    args: z.record(z.string(), z.unknown()),
    /** Steps that must have completed successfully before this step runs. */
    dependsOn: z.array(z.string()),
    /** Conditional steps: if executed they must have succeeded first; if legitimately skipped this step still runs; if they failed the workflow already stopped. */
    afterIfExecuted: z.array(z.string()),
    condition: z.string().nullable(),
    onError: z.enum(["stop", "partial_report"]),
    approval: z.object({ kind: z.literal("user_confirmation"), reason: z.string() }).strict().nullable(),
  })
  .strict();
const Budget = z
  .object({
    totalRequests: z.number().int().nullable(),
    quoteExperimentRequests: z.number().int().nullable(),
    referencePriceRequests: z.number().int().nullable(),
    source: z.string(),
    accountingSource: z.string(),
  })
  .strict();
const Common = { resolutionId: z.string(), intentType: z.enum(INTENT_TYPES), requestedFacts: z.array(z.string()), registry: z.object({ indexHash: z.string() }).strict(), decisions: z.array(Decision) };
export const PlanSchema = z
  .object({
    kind: z.literal("plan"),
    planId: z.string(),
    ...Common,
    capabilities: z.array(z.object({ id: z.string(), version: z.string(), manifestHash: z.string() }).strict()),
    requiredScopes: z.array(z.string()),
    steps: z.array(Step),
    budget: Budget,
    approvals: z.array(z.object({ stepId: z.string(), kind: z.literal("user_confirmation"), reason: z.string() }).strict()),
    skipped: z.array(z.object({ capabilityId: z.string(), reason: z.string() }).strict()),
    stopAfter: z.enum(["completion", "user_selection"]),
    next: z.string().nullable(),
  })
  .strict();
export const ClarificationSchema = z.object({ kind: z.literal("clarification"), ...Common, code: z.string(), field: z.string(), question: z.string() }).strict();
export const GapSchema = z
  .object({
    kind: z.literal("capability_gap"),
    ...Common,
    gaps: z.array(
      z
        .object({
          fact: z.string(),
          why_unmet: z.string(),
          candidates_rejected: z.array(z.object({ capabilityId: z.string(), version: z.string().nullable(), reasons: z.array(z.string()) }).strict()),
          nearest_existing: z.array(z.string()),
          component_that_would_change: z.string(),
        })
        .strict(),
    ),
  })
  .strict();
export const ResolutionSchema = z.discriminatedUnion("kind", [PlanSchema, ClarificationSchema, GapSchema]);
export type Plan = z.infer<typeof PlanSchema>;
export type Resolution = z.infer<typeof ResolutionSchema>;

const TOOL_OF: Record<string, ToolName> = {
  "longtail.discover_tokens": "discover_tokens",
  "longtail.run_router_loo": "run_router_loo",
  "longtail.inspect_route_composition": "inspect_route_composition",
  "longtail.get_research_evidence": "get_research_evidence",
};
/** Workflow templates (code): capabilities each intent needs besides its facts. */
const TEMPLATE: Record<IntentType, string[]> = {
  A: ["longtail.discover_tokens"],
  B: ["longtail.run_router_loo", "longtail.inspect_route_composition", "longtail.get_research_evidence"],
  C: ["longtail.get_research_evidence"],
  D: ["longtail.inspect_route_composition", "longtail.get_research_evidence"],
};

type Draft = Omit<Plan, "resolutionId" | "planId"> | Omit<z.infer<typeof ClarificationSchema>, "resolutionId"> | Omit<z.infer<typeof GapSchema>, "resolutionId">;

async function seal(d: Draft): Promise<Resolution> {
  const id = (await sha256Hex(canonical(d))).slice(0, 32);
  return d.kind === "plan" ? { ...d, resolutionId: `res_${id}`, planId: `plan_${id}` } : ({ ...d, resolutionId: `res_${id}` } as Resolution);
}

function evaluate(e: RegistryEntry | null, id: string, caps: readonly Capability[]): z.infer<typeof Decision> {
  if (!e) return { capabilityId: id, version: null, accepted: false, reasons: ["not in the registry"] };
  const m = e.manifest;
  const reasons: string[] = [];
  let ok = true;
  if (m.status !== "active") {
    ok = false;
    reasons.push(`status ${m.status} (only active capabilities are selectable)`);
  } else reasons.push("status active");
  for (const s of m.permissions.scopes) {
    if (caps.includes(s as Capability)) reasons.push(`scope ${s} held by the verified principal`);
    else {
      ok = false;
      reasons.push(`scope ${s} not held by the verified principal`);
    }
  }
  if (m.permissions.onChain !== "none") {
    ok = false;
    reasons.push("on-chain effects are not admissible");
  } else reasons.push("onChain none");
  return { capabilityId: id, version: m.version, accepted: ok, reasons };
}

function clarify(base: Pick<Plan, "intentType" | "requestedFacts" | "registry" | "decisions">, code: string, field: string, question: string): Draft {
  return { kind: "clarification", ...base, code, field, question };
}

export async function resolve(input: ResolveInput, caps: readonly Capability[], registry: Registry = new Registry()): Promise<Resolution> {
  const it = input.intentType;
  const table = registry.index.intents.intents[it];
  const facts = [...new Set(input.requestedFacts.length ? input.requestedFacts : table.defaultFacts)].sort();
  const baseNoDecisions = { intentType: it, requestedFacts: facts, registry: { indexHash: registry.index.indexHash } };

  // 1. Capability selection with hard constraints (before entity checks: a permission gap is reported first).
  const decisions = new Map<string, z.infer<typeof Decision>>();
  const consider = (id: string) => {
    if (!decisions.has(id)) decisions.set(id, evaluate(registry.get(id), id, caps));
    return decisions.get(id)!;
  };
  const gaps: z.infer<typeof GapSchema>["gaps"] = [];
  const nearest = registry.byIntent(it, ["active"]).map((e) => e.manifest.id).filter((id) => !id.startsWith("cordis.")).sort();
  for (const f of facts) {
    const id = Object.hasOwn(table.facts, f) ? table.facts[f]! : null;
    if (!id) {
      const others = registry.byFact(f).map((e) => ({ capabilityId: e.manifest.id, version: e.manifest.version, reasons: [`not mapped to fact ${f} for intent ${it} in the intent table (Owner-reviewed)`] }));
      gaps.push({ fact: f, why_unmet: `no registered capability (Owner-reviewed) provides fact "${f}" for intent ${it}`, candidates_rejected: others, nearest_existing: nearest, component_that_would_change: "capabilities/intents.json plus a new reviewed capability manifest and implementation (installation is not implemented in this stage)" });
      continue;
    }
    const d = consider(id);
    if (!d.accepted) gaps.push(scopeOrStatusGap(f, d, nearest));
  }
  for (const id of TEMPLATE[it]) {
    const d = consider(id);
    if (!d.accepted && !gaps.some((g) => g.candidates_rejected.some((c) => c.capabilityId === id))) gaps.push(scopeOrStatusGap(`workflow:${TOOL_OF[id]}`, d, nearest));
  }
  const decisionList = [...decisions.values()].sort((a, b) => a.capabilityId.localeCompare(b.capabilityId));
  const base = { ...baseNoDecisions, decisions: decisionList };
  if (gaps.length) return seal({ kind: "capability_gap", ...base, gaps });

  // 2. Entity validation → clarification (never guess).
  if (it === "B") {
    if (input.mint === undefined) return seal(input.symbol !== undefined ? clarify(base, "symbol_without_mint", "mint", "Symbols are not unique and are never resolved to a mint. Which mint address? Alternatively run discovery (intent A).") : clarify(base, "missing_mint", "mint", "Which token mint address should be analysed?"));
    if (!MINT_RE.test(input.mint)) return seal(clarify(base, "invalid_mint", "mint", "That is not a valid base58 Solana mint (32–44 characters). Please re-check it."));
    const s = input.sizesUsd;
    if (!s || s.length === 0) return seal(clarify(base, "missing_sizes", "sizesUsd", "Which exit sizes in USD (1 to 3, each 10–100,000)?"));
    if (s.length > 3 || new Set(s).size !== s.length || s.some((x) => !Number.isFinite(x) || x < 10 || x > 100_000)) return seal(clarify(base, "invalid_sizes", "sizesUsd", "Sizes must be 1 to 3 distinct USD amounts, each 10–100,000."));
  }
  if (it === "C" || it === "D") {
    if (input.runId === undefined) return seal(input.mint !== undefined ? clarify(base, "ambiguous_intent", "runId", "Evidence and composition lookups need an existing runId. Did you mean an exitability analysis (intent B) of this mint?") : clarify(base, "missing_run_id", "runId", "Which LongTail runId? The journal cannot be searched or listed without one."));
    if (!RUN_ID_RE.test(input.runId)) return seal(clarify(base, "invalid_run_id", "runId", "That is not a LongTail runId (run_…). The journal cannot be searched without a valid one."));
  }

  // 3. Plan.
  const cap = (id: string) => registry.get(id)!.manifest;
  const step = (stepId: string, id: string, args: Record<string, unknown>, o: Partial<z.infer<typeof Step>> = {}): z.infer<typeof Step> => ({ stepId, capabilityId: id, tool: TOOL_OF[id]!, args, dependsOn: [], afterIfExecuted: [], condition: null, onError: "stop", approval: null, ...o });
  let steps: z.infer<typeof Step>[] = [];
  let skipped: Plan["skipped"] = [];
  let budget: Plan["budget"];
  let stopAfter: Plan["stopAfter"] = "completion";
  let next: string | null = null;
  const NO_UPSTREAM = { totalRequests: 0, quoteExperimentRequests: 0, referencePriceRequests: 0, source: "journal reads only; no upstream requests", accountingSource: "none" };

  if (it === "A") {
    steps = [step("s1", "longtail.discover_tokens", {})];
    budget = { totalRequests: null, quoteExperimentRequests: null, referencePriceRequests: null, source: "bounded by the radar's upstreamRequestBound; not known before the call", accountingSource: "journal record of s1 (requestBudget, requestsIssued)" };
    skipped = [{ capabilityId: "longtail.run_router_loo", reason: "no probe before the user selects a candidate" }];
    stopAfter = "user_selection";
    next = "After the user selects a candidate mint, call resolve_capabilities with intentType B, that mint and the sizes.";
  } else if (it === "B") {
    const routers = input.routers ?? [...DOCUMENTED_ROUTERS];
    const b = probeBudget({ sizesUsd: input.sizesUsd!, observationsPerSize: V1_OBSERVATIONS_PER_SIZE, routers });
    if (b.totalRequests > DEFAULT_LIMITS.maxRequestsPerProbe) return seal(clarify(base, "budget_exceeds_cap", "sizesUsd", `This probe would need ${b.totalRequests} requests; the per-probe cap is ${DEFAULT_LIMITS.maxRequestsPerProbe}. Use fewer sizes or routers.`));
    const probeArgs: Record<string, unknown> = { mint: input.mint, sizesUsd: input.sizesUsd, observationsPerSize: V1_OBSERVATIONS_PER_SIZE, ...(input.routers ? { routers: input.routers } : {}) };
    steps = [
      step("s1", "longtail.run_router_loo", probeArgs, { approval: { kind: "user_confirmation", reason: `Live quote experiment: up to ${b.totalRequests} upstream requests (${b.quoteExperimentRequests} Jupiter + ${b.referencePriceRequests} CoinGecko) of operator quota.` } }),
      step("s2", "longtail.inspect_route_composition", { runId: "$s1.runId" }, { dependsOn: ["s1"], condition: "only if s1 result data.report.composition is missing or malformed (not an array); otherwise skip and record the skip in the trace" }),
      step("s3", "longtail.get_research_evidence", { runId: "$s1.runId" }, { dependsOn: ["s1"], afterIfExecuted: ["s2"], condition: "always after a successful s1, including a reused duplicateOf run; after s2 only if s2 was executed (s2 skipped: still run; s2 failed: the workflow has stopped)", onError: "partial_report" }),
    ];
    budget = { ...b, source: "probeBudget(): requestBudget(config) + 1 reference price", accountingSource: "top-level requestsIssued/requestBudget of the journal record from s3; never report.evidence counts" };
    skipped = [{ capabilityId: "longtail.discover_tokens", reason: "valid mint supplied" }];
  } else if (it === "C") {
    steps = [step("s1", "longtail.get_research_evidence", { runId: input.runId })];
    budget = NO_UPSTREAM;
    skipped = [{ capabilityId: "longtail.run_router_loo", reason: "existing runId: no new probe" }];
  } else {
    steps = [step("s1", "longtail.inspect_route_composition", { runId: input.runId }), step("s2", "longtail.get_research_evidence", { runId: input.runId }, { dependsOn: ["s1"], onError: "partial_report" })];
    budget = NO_UPSTREAM;
    skipped = [{ capabilityId: "longtail.run_router_loo", reason: "existing runId: no new probe" }];
  }
  const used = [...new Set(steps.map((s) => s.capabilityId))].sort();
  return seal({
    kind: "plan",
    ...base,
    capabilities: used.map((id) => ({ id, version: cap(id).version, manifestHash: registry.get(id)!.manifestHash })),
    requiredScopes: [...new Set(used.flatMap((id) => cap(id).permissions.scopes))].sort(),
    steps,
    budget,
    approvals: steps.filter((s) => s.approval).map((s) => ({ stepId: s.stepId, kind: "user_confirmation" as const, reason: s.approval!.reason })),
    skipped,
    stopAfter,
    next,
  });
}

function scopeOrStatusGap(fact: string, d: z.infer<typeof Decision>, nearest: string[]) {
  const scope = d.reasons.find((r) => r.endsWith("not held by the verified principal"));
  return {
    fact,
    why_unmet: `${d.capabilityId} rejected: ${d.reasons.filter((r) => /not held|^status (?!active)|not admissible|not in the registry/.test(r)).join("; ")}`,
    candidates_rejected: [{ capabilityId: d.capabilityId, version: d.version, reasons: d.reasons }],
    nearest_existing: nearest.filter((x) => x !== d.capabilityId),
    component_that_would_change: scope ? `Auth0 role grant of ${scope.split(" ")[1]} for this user (Owner action; the resolver never grants or works around scopes)` : `${d.capabilityId} manifest status (reviewed change)`,
  };
}
