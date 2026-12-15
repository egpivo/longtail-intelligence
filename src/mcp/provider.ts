/**
 * Host-independent research provider and tool registry (D27).
 * Transports (stdio MCP, a future remote HTTP MCP, CLI) all call ResearchProvider.call();
 * none of them contains research logic. The LLM never computes metrics: every number in a
 * result comes from the deterministic Research Engine (src/routing, src/radar).
 *
 * Every call: capability check (fail closed) → schema validation (bounded) → limits →
 * journal (dedupe) → engine. No tool accepts URLs, headers or arbitrary provider params.
 */
import { z } from "zod";
import { buildRadar, SORT_FIELDS, sortCandidates } from "../radar/scan.ts";
import type { QuoteAdapter } from "../routing/adapter.ts";
import { requestBudget } from "../routing/experiment.ts";
import { InputError, sellToUsdcInput } from "../routing/intent.ts";
import { buildReport, runExperiment } from "../routing/report.ts";
import { DEFAULT_CONFIG, DOCUMENTED_ROUTERS, type ExperimentConfig, type RawQuote } from "../routing/types.ts";
import type { CoinGeckoClient } from "../sources/coingecko.ts";
import type { Provenance } from "../evidence/types.ts";
import { assertAllowed, allowedTools, CapabilityError, requiredCapability, type Principal, type ToolName } from "./capability.ts";
import { canonical, sha256Hex, type Journal, type JournalRecord } from "./journal.ts";
import { buildReportPayload } from "../mcpApps/reportPayload.ts";
import { LimitError, type ResourceLimiter } from "./limits.ts";
import { probeBudget } from "./budget.ts";
import { resolve, ResolveInputSchema, type Resolution } from "../cordis/resolver.ts";
import { HarnessExecBindingSchema } from "../harness/contracts.ts";
import type { EvidenceRef } from "../harness/evidence.ts";
import { GetApprovalStatusInputSchema, RequestApprovalInputSchema, type GatePrincipal, type HarnessGate } from "../harness/gate.ts";
import { ERROR_CODES, ExecutionTraceSchema, MAX_TRACE_BYTES, MemoryReceiptStore, MemoryTraceStore, TRACE_ID_RE, type CallReceipt, type CallReceiptStore, RecordTraceInputSchema, redactTrace, sanitizeTraceInput, type ExecutionTrace, type ExecutionTraceStore, type RecordTraceInput } from "./traces.ts";

const MINT = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, "base58 Solana mint");
const RUN_ID = z.string().regex(/^run_[0-9a-f-]{8,64}$/);

export const TOOL_SCHEMAS = {
  discover_tokens: z
    .object({
      limit: z.number().int().min(1).max(10).default(10).describe("Candidates to enrich (≤ 10)."),
      sort: z.enum(SORT_FIELDS).optional().describe("Backend sort field; reorders the selected candidates only."),
      order: z.enum(["asc", "desc"]).default("desc"),
      traceId: z.string().regex(TRACE_ID_RE).optional().describe("Workflow binding: the traceId you will pass to record_execution_trace. Stored in this call's server receipt; not an execution parameter."),
    })
    .strict(),
  inspect_route_composition: z.object({ runId: RUN_ID, setId: z.string().regex(/^s[\d.]+-\d+$/).optional() }).strict(),
  get_research_evidence: z.object({ runId: RUN_ID, includeRaw: z.boolean().default(false) }).strict(),
  get_research_report: z.object({ runId: RUN_ID.describe("runId of one of your completed run_router_loo runs.") }).strict(),
  run_router_loo: z
    .object({
      mint: MINT.describe("Token to sell for USDC."),
      sizesUsd: z.array(z.number().min(10).max(100_000)).min(1).max(3).describe("Order sizes in USD (1–3)."),
      routers: z.array(z.enum(DOCUMENTED_ROUTERS)).min(1).max(4).default([...DOCUMENTED_ROUTERS]).describe("Routers to exclude one at a time."),
      observationsPerSize: z.number().int().min(1).max(2).default(1),
      seed: z.number().int().min(0).max(2 ** 31 - 1).default(DEFAULT_CONFIG.seed),
      maxDriftBps: z.number().min(0.5).max(50).default(DEFAULT_CONFIG.maxDriftBps),
      maxBracketSpanSec: z.number().min(5).max(60).default(DEFAULT_CONFIG.maxBracketSpanMs / 1000),
      idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional().describe("Same key + same args returns the existing run."),
      traceId: z.string().regex(TRACE_ID_RE).optional().describe("Workflow binding: the traceId you will pass to record_execution_trace. Stored in this call's server receipt; not an execution parameter."),
      harness: HarnessExecBindingSchema.optional().describe("D32 server-side approval binding (required for remote callers): workflowId, runId, toolCallId from request_approval and the single-use approvalToken from get_approval_status. Not an execution parameter."),
    })
    .strict()
    .refine((a) => new Set(a.routers).size === a.routers.length, "duplicate router")
    .refine((a) => new Set(a.sizesUsd).size === a.sizesUsd.length, "duplicate size"),
  resolve_capabilities: ResolveInputSchema,
  record_execution_trace: RecordTraceInputSchema,
  request_approval: RequestApprovalInputSchema,
  get_approval_status: GetApprovalStatusInputSchema,
} as const;

export const TOOL_DESCRIPTIONS: Record<ToolName, string> = {
  discover_tokens: "Discover Solana long-tail tokens from CoinGecko trending/new pools with independent reported metrics (no score). Effects: consumes CoinGecko API quota (bounded radar budget) and writes a discovery evidence record to the caller's local journal. No on-chain effect.",
  inspect_route_composition: "Show routers, venues, intermediate mints and partial-allocation steps recorded in a previous routing run. Reads the local journal only; no live requests.",
  get_research_evidence: "Return the journal record of a previous run (routing experiment or discovery): args, config, budget, requests issued, timestamps, provenance, derived metrics, validation, unresolved fields. Reads the local journal only.",
  get_research_report:
    "Interactive research report (MCP Apps) for one of your completed run_router_loo runs: conclusion, findings with evidence references, router leave-one-out and fallback by size, matched-set quality and the source quote observations. Hosts that support MCP Apps render it in the conversation; others get the text summary. Reads your own journal only: no live requests, no budget, no approval.",
  resolve_capabilities:
    "CORDIS control plane: deterministically resolve structured intent (intentType A–D, requestedFacts, mint, runId, sizesUsd) into an ExecutionPlan, a Clarification or a CapabilityGap, using only the local capability registry (Owner-reviewed manifests) and your verified scopes. Explains every accepted or rejected capability. Executes no tool, makes no upstream request and writes no research or trace data (only the per-user rate-limit counter). Never resolves a symbol to a mint.",
  record_execution_trace:
    "CORDIS: persist the execution trace of a finished workflow in your private trace store. The server re-resolves resolverInput and checks resolutionId, verifies every runId against your own journal and derives run summaries and request totals from it (client accounting is not accepted). Idempotent by traceId. Effects: writes your own execution metadata only; no upstream request, no on-chain effect.",
  request_approval:
    "Harness (D32): ask the human to approve one run_router_loo call. Pass the exact args you will execute. The server validates them, starts or continues a harness run, allocates the toolCallId, records the request with a server-written description and returns approvalUrl. The user must open approvalUrl in a browser and sign in; you cannot approve, and your access token is not accepted there. Effects: writes an approval request; no upstream request.",
  get_approval_status:
    "Harness (D32): status of one of your approval requests. After the human approved it, the first call returns a single-use approvalToken (shown once, short expiry); later calls return the status only. Never write the token to files or traces. Effects: may issue the token; no upstream request.",
  run_router_loo:
    "LIVE: matched router leave-one-out quote experiment (A1 → exclude each router in seeded random order → A2) on Jupiter V2 /order without taker. Computes LOO bps and fallback ratio deterministically. Quote-stage dependency only. Effects: consumes Jupiter and CoinGecko API quota (up to the stated request budget, counted against the caller's probe limits) and writes an evidence record to the caller's local journal. No transaction is built, signed or sent; no on-chain state changes.",
};

/** MCP tool annotations. readOnlyHint is false where a call consumes provider quota or writes a journal record. */
export const TOOL_ANNOTATIONS: Record<ToolName, { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean }> = {
  discover_tokens: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  inspect_route_composition: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  get_research_evidence: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  get_research_report: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  run_router_loo: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  resolve_capabilities: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  record_execution_trace: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  request_approval: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  get_approval_status: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
};

export interface EngineDeps {
  cg: Pick<CoinGeckoClient, "discoverPools" | "tokensMulti" | "tokenPools" | "token">;
  /** Fresh adapter per probe. */
  quoteAdapter: () => QuoteAdapter;
}

export type ToolResult = { ok: true; tool: ToolName; runId: string | null; duplicateOf?: string; callId?: string; data: unknown; evidence?: EvidenceRef } | { ok: false; tool: string; error: string; code: (typeof ERROR_CODES)[number]; retryAfterSec?: number | null };

/**
 * Wraps an adapter so no request is sent after the deadline or beyond the reserved budget, and
 * forwards `signal` so an in-flight request is aborted when the deadline fires. `sent` counts every
 * request handed to the transport, whether it then succeeded, failed or was aborted.
 */
export function boundedAdapter(inner: QuoteAdapter, deadline: number, maxRequests: number, now: () => number, signal?: AbortSignal): QuoteAdapter & { readonly sent: number } {
  let sent = 0;
  return {
    name: inner.name,
    supportsRouterExclusion: inner.supportsRouterExclusion,
    get sent() {
      return sent;
    },
    async quote(arm, req): Promise<RawQuote> {
      const stop = signal?.aborted || now() > deadline ? "timeout: probe deadline exceeded; request not sent" : sent >= maxRequests ? "request budget exhausted; request not sent" : null;
      if (stop) return { arm, request: req, requestedAt: new Date(now()).toISOString(), respondedAt: null, httpStatus: null, ok: false, failureReason: stop, apiMode: null, selectedRouter: null, inAmountRaw: null, outAmountRaw: null, priceImpactPoints: null, requestId: null, routePlan: [], provenance: null };
      sent++;
      return inner.quote(arm, req, signal);
    },
  };
}

/** Tools visible to a principal: exactly those its capabilities allow (no engine needed). */
export function toolsFor(p: Principal) {
  return allowedTools(p.capabilities).map((name) => ({ name, capability: requiredCapability(name), description: TOOL_DESCRIPTIONS[name], annotations: TOOL_ANNOTATIONS[name], schema: TOOL_SCHEMAS[name] }));
}

export class ResearchProvider {
  private readonly deps: EngineDeps;
  private readonly journal: Journal;
  private readonly limiter: ResourceLimiter;
  private readonly now: () => number;
  private readonly dedupeWindowMs: number;
  private readonly traces: ExecutionTraceStore;
  private readonly receipts: CallReceiptStore;
  private readonly gate: HarnessGate | null;
  /** `traces` defaults to an in-memory store (tests); the DO and stdio hosts pass a persistent one. */
  constructor(o: { deps: EngineDeps; journal: Journal; limiter: ResourceLimiter; traces?: ExecutionTraceStore; receipts?: CallReceiptStore; now?: () => number; dedupeWindowMs?: number; gate?: HarnessGate | null }) {
    this.deps = o.deps;
    this.gate = o.gate ?? null;
    this.traces = o.traces ?? new MemoryTraceStore();
    this.receipts = o.receipts ?? new MemoryReceiptStore();
    this.journal = o.journal;
    this.limiter = o.limiter;
    this.now = o.now ?? Date.now;
    this.dedupeWindowMs = o.dedupeWindowMs ?? 600_000;
  }

  listTools(p: Principal) {
    return toolsFor(p);
  }

  async call(p: Principal, tool: string, rawArgs: unknown): Promise<ToolResult> {
    try {
      assertAllowed(p.capabilities, tool);
    } catch (e) {
      return { ok: false, tool, code: "capability", error: (e as Error).message };
    }
    const parsed = TOOL_SCHEMAS[tool].safeParse(rawArgs ?? {});
    if (!parsed.success) return { ok: false, tool, code: "invalid_args", error: parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ") };
    try {
      switch (tool) {
        case "discover_tokens":
          return await this.discover(p, parsed.data as z.infer<(typeof TOOL_SCHEMAS)["discover_tokens"]>);
        case "inspect_route_composition":
          return this.inspect(p, parsed.data as z.infer<(typeof TOOL_SCHEMAS)["inspect_route_composition"]>);
        case "get_research_evidence":
          return this.evidence(p, parsed.data as z.infer<(typeof TOOL_SCHEMAS)["get_research_evidence"]>);
        case "get_research_report":
          return this.researchReport(p, parsed.data as z.infer<(typeof TOOL_SCHEMAS)["get_research_report"]>);
        case "run_router_loo":
          return await this.gatedLoo(p, parsed.data as z.infer<(typeof TOOL_SCHEMAS)["run_router_loo"]>);
        case "request_approval":
          return await this.requestApproval(p, parsed.data as z.infer<typeof RequestApprovalInputSchema>);
        case "get_approval_status":
          return await this.approvalStatus(p, parsed.data as z.infer<typeof GetApprovalStatusInputSchema>);
        case "resolve_capabilities":
          this.limiter.admitRead(p.id);
          return { ok: true, tool: "resolve_capabilities", runId: null, data: await resolve(parsed.data as z.infer<typeof ResolveInputSchema>, p.capabilities) };
        case "record_execution_trace":
          return await this.recordTrace(p, parsed.data as RecordTraceInput);
      }
    } catch (e) {
      if (e instanceof LimitError) return { ok: false, tool, code: "limit", error: e.message, retryAfterSec: e.retryAfterSec };
      if (e instanceof CapabilityError) return { ok: false, tool, code: "capability", error: e.message };
      if (e instanceof InputError) return { ok: false, tool, code: "upstream", error: e.message };
      return { ok: false, tool, code: "internal", error: "internal error" };
    }
  }

  private iso = () => new Date(this.now()).toISOString();

  /**
   * D32 enforcement boundary. Remote (http) principals always go through the HarnessGate: policy
   * per_call → a consumed server-side approval token bound to this exact call. No gate configured →
   * fail closed. Local stdio principals are the operator at their own terminal (launch config) and
   * keep the pre-D32 behaviour; see docs/SHARED_AGENT_HARNESS_V1.md "Scope".
   */
  private async gatedLoo(p: Principal, input: z.infer<(typeof TOOL_SCHEMAS)["run_router_loo"]>): Promise<ToolResult> {
    if (p.transport === "stdio") return this.loo(p, input);
    const gp = this.gatePrincipal(p);
    if (!this.gate || !gp) return this.harnessErr("run_router_loo", "approval_unavailable", "server-side approval is not available for this caller (fail closed)");
    const { harness, traceId: _t, ...exec } = input;
    const r = await this.gate.execute(gp, "run_router_loo", exec, harness, () => this.loo(p, input));
    if (!r.ok) return this.harnessErr("run_router_loo", r.code, r.error);
    return (r as { result: ToolResult }).result;
  }

  private gatePrincipal(p: Principal): GatePrincipal | null {
    return p.transport === "http" && p.host ? { id: p.id, capabilities: p.capabilities, host: p.host, ...(p.origin ? { origin: p.origin } : {}) } : null;
  }

  private harnessErr(tool: string, code: (typeof ERROR_CODES)[number], error: string): ToolResult {
    return { ok: false, tool, code, error };
  }

  private async requestApproval(p: Principal, input: z.infer<typeof RequestApprovalInputSchema>): Promise<ToolResult> {
    this.limiter.admitRead(p.id);
    const gp = this.gatePrincipal(p);
    if (!this.gate || !gp) return this.harnessErr("request_approval", "approval_unavailable", "server-side approval is only available to remote callers on a configured server (fail closed)");
    const parsed = TOOL_SCHEMAS.run_router_loo.safeParse(input.args);
    if (!parsed.success) return { ok: false, tool: "request_approval", code: "invalid_args", error: parsed.error.issues.map((i) => `args.${i.path.join(".") || "(root)"}: ${i.message}`).join("; ") };
    if (parsed.data.harness || parsed.data.traceId) return { ok: false, tool: "request_approval", code: "invalid_args", error: "args must not contain harness or traceId (binding fields, not execution arguments)" };
    const { harness: _h, traceId: _t, ...exec } = parsed.data;
    const r = await this.gate.requestApproval(gp, input, exec, this.describeProbe(exec));
    return r.ok ? { ok: true, tool: "request_approval", runId: null, data: r.data } : this.harnessErr("request_approval", r.code, r.error);
  }

  private async approvalStatus(p: Principal, input: z.infer<typeof GetApprovalStatusInputSchema>): Promise<ToolResult> {
    this.limiter.admitRead(p.id);
    const gp = this.gatePrincipal(p);
    if (!this.gate || !gp) return this.harnessErr("get_approval_status", "approval_unavailable", "server-side approval is only available to remote callers on a configured server (fail closed)");
    const r = await this.gate.approvalStatus(gp, input.requestId);
    return r.ok ? { ok: true, tool: "get_approval_status", runId: null, data: r.data } : this.harnessErr("get_approval_status", r.code, r.error);
  }

  /** Server-written, human-readable description of a probe; built only from validated args. */
  private describeProbe(a: Omit<z.infer<(typeof TOOL_SCHEMAS)["run_router_loo"]>, "harness" | "traceId">): string {
    const b = probeBudget({ routers: a.routers, sizesUsd: a.sizesUsd, observationsPerSize: a.observationsPerSize });
    return `Live router leave-one-out quote experiment (quote stage only; no transaction is built, signed or sent). Token mint ${a.mint}; sizes ${a.sizesUsd.map((s) => `$${s}`).join(", ")} sold for USDC; routers excluded one at a time: ${a.routers.join(", ")}; ${a.observationsPerSize} observation(s) per size. Uses up to ${b.totalRequests} upstream requests of operator quota (${b.quoteExperimentRequests} Jupiter + ${b.referencePriceRequests} CoinGecko).`;
  }

  /** Issue the server-side receipt for one run_router_loo call (D29): what this call did, not what an agent says it did. */
  /**
   * Receipt for a call whose run is already journaled as completed. A receipt write failure is a
   * bookkeeping failure, not a research failure: it must not reach the run's catch block, which would
   * mark the completed journal record failed and defeat dedupe (an identical retry would re-issue the
   * upstream requests). The completed record stays; the caller gets an error naming the run.
   */
  private receiptAfterCompletion(p: Principal, tool: CallReceipt["tool"], runId: string, traceId: string | undefined): string | ToolResult {
    try {
      return this.receipt(p, tool, runId, "executed", traceId);
    } catch {
      const retry = tool === "run_router_loo" ? "an identical retry within the dedupe window returns this run (duplicateOf) without new requests" : "get_research_evidence returns its evidence";
      return { ok: false, tool, code: "internal", error: `run ${runId} completed and is journaled, but its call receipt could not be stored; ${retry}` };
    }
  }

  private receipt(p: Principal, tool: CallReceipt["tool"], runId: string, kind: CallReceipt["kind"], traceId: string | undefined): string {
    const callId = `call_${crypto.randomUUID()}`;
    this.receipts.put({ callId, principalId: p.id, tool, runId, kind, traceId: traceId ?? null, at: this.iso(), consumedBy: null });
    return callId;
  }

  private async recordTrace(p: Principal, input: RecordTraceInput): Promise<ToolResult> {
    this.limiter.admitRead(p.id);
    const bad = (error: string, code: "invalid_args" | "not_found" | "conflict" = "invalid_args"): ToolResult => ({ ok: false, tool: "record_execution_trace", code, error });
    // Sanitize untrusted free text first; the content hash and everything stored derive from the sanitized input only.
    const a = sanitizeTraceInput(input);
    const contentHash = `sha256:${await sha256Hex(canonical(a))}`;
    const existing = (prev: ExecutionTrace): ToolResult => (prev.contentHash === contentHash ? { ok: true, tool: "record_execution_trace", runId: null, duplicateOf: prev.traceId, data: prev } : bad(`trace ${a.traceId} already exists with different content`, "conflict"));
    const early = this.traces.get(p.id, a.traceId); // optimization only; re-checked before the write
    if (early) return existing(early);

    // Plan integrity: re-resolve server-side with this principal's scopes; the snapshot stored is the server's.
    const resolution: Resolution = await resolve(a.resolverInput, p.capabilities);
    if (resolution.resolutionId !== a.resolutionId) return bad("resolutionId does not match the server's resolution of resolverInput for this principal");
    if (new Set(a.runIds).size !== a.runIds.length) return bad("duplicate runIds");
    if (resolution.kind !== "plan" && a.runIds.length) return bad(`a ${resolution.kind} resolution executes no tool; runIds must be empty`);
    // 1. Step structure: every plan step exactly once, in plan order; non-plan resolutions carry no steps.
    const plan = resolution.kind === "plan" ? resolution.steps : [];
    if (resolution.kind !== "plan") {
      if (a.steps.length) return bad(`a ${resolution.kind} resolution executes no tool; steps must be empty`);
      const want = resolution.kind === "clarification" ? "clarification" : "capability_gap";
      if (a.status !== want) return bad(`a ${resolution.kind} resolution must be recorded with status ${want}`);
    } else {
      if (a.steps.length !== plan.length || a.steps.some((st, i) => st.stepId !== plan[i]!.stepId || st.tool !== plan[i]!.tool)) {
        return bad(`steps must list every plan step exactly once, in plan order: ${plan.map((s) => `${s.stepId}:${s.tool}`).join(", ")}`);
      }
    }
    for (const st of a.steps) if (st.runId && !a.runIds.includes(st.runId)) return bad(`step ${st.stepId} references runId ${st.runId} not listed in runIds`);
    for (const r of a.runIds) if (!a.steps.some((st) => st.runId === r)) return bad(`runId ${r} is not referenced by any step`);

    // 2. Intent-aware source verification against THIS principal's journal (another principal's run is not found).
    const it = a.resolverInput.intentType;
    const runs: ExecutionTrace["verified"]["runs"] = [];
    let receipt: CallReceipt | null = null;
    let compositionIsArray = false;
    if (resolution.kind === "plan") {
      const sourceRunId = it === "C" || it === "D" ? a.resolverInput.runId! : null;
      if (sourceRunId && a.runIds.some((r) => r !== sourceRunId)) return bad(`intent ${it}: the only admissible runId is the source run ${sourceRunId}`);
      if (it === "A" && a.runIds.length > 1) return bad("intent A executes one discovery; at most one runId");
      if (it === "B" && a.runIds.length > 1) return bad("intent B executes one probe; at most one runId");
      for (const runId of a.runIds) {
        const r = this.journal.get(p.id, runId);
        if (!r) return bad(`run ${runId} not found in your journal`, "not_found");
        if (it === "A" && r.tool !== "discover_tokens") return bad(`run ${runId} was produced by ${r.tool}; intent A requires discover_tokens`);
        if (it === "B") {
          if (r.tool !== "run_router_loo") return bad(`run ${runId} was produced by ${r.tool}; intent B requires run_router_loo`);
          if (!sameProbeArgs(plan[0]!.args, r.args)) return bad(`run ${runId} was not executed with the plan's parameters (mint, sizes, routers, observations, thresholds)`);
        }
        if (it === "C" && r.tool !== "discover_tokens" && r.tool !== "run_router_loo") return bad(`run ${runId} was produced by ${r.tool}, which writes no evidence record`);
        if (it === "D" && r.tool !== "run_router_loo") return bad(`run ${runId} was produced by ${r.tool}; route composition requires a run_router_loo record`);
        compositionIsArray = Array.isArray((r.result as { composition?: unknown } | null)?.composition);
        let role: "executed" | "reused" | "source" = it === "C" || it === "D" ? "source" : "executed";
        if (it === "A" || it === "B") {
          // Whether THIS workflow's call executed or reused the run is server evidence (call receipt), never an agent flag.
          // The receipt is bound to the workflow by the traceId declared on the call, and backs only that trace.
          const tool = it === "A" ? "discover_tokens" : "run_router_loo";
          const callId = a.steps[0]!.callId;
          if (!callId) return bad(`intent ${it}: step s1 must carry the callId returned by ${tool}`);
          receipt = this.receipts.get(p.id, callId);
          if (!receipt || receipt.tool !== tool || receipt.runId !== runId) return bad(`call ${callId} is not a ${tool} call of yours that returned ${runId}`, "not_found");
          if (receipt.traceId !== a.traceId) return bad(`call ${callId} was not bound to this workflow: call ${tool} with traceId ${a.traceId}`, "conflict");
          if (receipt.consumedBy && receipt.consumedBy !== a.traceId) return bad(`call ${callId} is already recorded by trace ${receipt.consumedBy}`, "conflict");
          role = receipt.kind;
        }
        runs.push({ runId: r.runId, role, tool: r.tool, status: r.status, outcome: r.outcome, createdAt: r.createdAt, finishedAt: r.finishedAt, requestBudget: r.requestBudget, requestsIssued: r.requestsIssued });
      }
      if (a.steps.some((st, i) => st.callId && (i > 0 || (it !== "A" && it !== "B")))) return bad("callId applies only to step s1 of intents A and B");
      // A step reported as ok that needs a run must point at the verified run; a lookup that failed carries no run.
      const expected = sourceRunId ?? runs[0]?.runId ?? null;
      for (const st of a.steps) {
        if (st.status !== "ok") continue;
        if (!st.runId) return bad(`step ${st.stepId} is reported ok but references no verified runId`);
        if (st.runId !== expected) return bad(`step ${st.stepId} references ${st.runId}, not the plan's run ${expected}`);
      }

      // 3. Step semantics (plan order): dependencies, stop-on-error, conditional skip; then the one consistent status.
      const byId = new Map<string, (typeof a.steps)[number]>();
      let halted = false;
      for (const [i, st] of a.steps.entries()) {
        const ps = plan[i]!;
        const depsOk = ps.dependsOn.every((d) => byId.get(d)?.status === "ok");
        const afterOk = ps.afterIfExecuted.every((d) => byId.get(d)?.status !== "error");
        const skippable = ps.condition?.startsWith("only if") ?? false;
        byId.set(st.stepId, st);
        if (halted || !depsOk || !afterOk) {
          if (st.status !== "not_reached") return bad(`step ${st.stepId} cannot have run after an earlier stop or unmet dependency; it must be not_reached`);
          halted = true;
          continue;
        }
        if (skippable) {
          if (compositionIsArray && st.status !== "skipped") return bad(`step ${st.stepId} is conditional and its condition is not met (the run's composition is present); it must be skipped`);
          if (!compositionIsArray && st.status === "skipped") return bad(`step ${st.stepId} cannot be skipped: the run's composition is missing or malformed`);
        } else if (st.status === "skipped") return bad(`step ${st.stepId} is unconditional; it cannot be skipped`);
        if (st.status === "not_reached") {
          if (a.status !== "stopped") return bad(`step ${st.stepId} is not_reached although nothing stopped the workflow; record status stopped if the agent stopped`);
          halted = true;
        }
        if (st.status === "error" && ps.onError === "stop") halted = true;
      }
      const errs = a.steps.map((st, i) => (st.status === "error" ? plan[i]!.onError : null));
      const want = errs.includes("stop")
        ? "failed"
        : errs.includes("partial_report")
          ? "partial"
          : a.steps.some((st) => st.status === "not_reached")
            ? "stopped"
            : resolution.stopAfter === "user_selection"
              ? "awaiting_user"
              : "completed";
      if (a.status !== want) return bad(`status ${a.status} contradicts the steps; the plan and steps imply ${want}`);
    }
    const executed = runs.filter((r) => r.role === "executed");
    const trace: ExecutionTrace = redactTrace({
      traceVersion: "cordis.trace/v1",
      traceId: a.traceId,
      principalId: p.id,
      createdAt: this.iso(),
      contentHash,
      resolution,
      verified: {
        source: "journal",
        runs,
        totals: { requestsIssued: executed.reduce((n, r) => n + r.requestsIssued, 0), requestBudget: executed.some((r) => r.requestBudget === null) ? null : executed.reduce((n, r) => n + (r.requestBudget ?? 0), 0) },
        note: "Totals count only requests newly issued in this workflow: runs with role executed. Role is server evidence: for intent B it comes from the server-issued call receipt (executed = this call ran the probe; reused = this call returned an existing duplicateOf record and issued 0 requests). Reused and source runs are shown with their original historical totals and are not counted. Totals are conservative provider-accounted call counts (CoinGecko client method calls including cache hits; Jupiter quotes handed to the transport), not guaranteed exact wire-level HTTP request counts.",
      },
      reported: { label: "agent-reported; not verified by the server", status: a.status, steps: a.steps, unresolved: a.unresolved },
    });
    ExecutionTraceSchema.parse(trace);
    if (new TextEncoder().encode(JSON.stringify(trace)).length > MAX_TRACE_BYTES) return bad(`trace exceeds ${MAX_TRACE_BYTES} bytes`);
    // Final check and write with no await in between: a concurrent call that stored this traceId first wins,
    // and this call returns the duplicate or a conflict instead of overwriting it.
    const final = this.traces.get(p.id, a.traceId);
    if (final) return existing(final);
    if (receipt) {
      const fresh = this.receipts.get(p.id, receipt.callId);
      if (!fresh || (fresh.consumedBy && fresh.consumedBy !== a.traceId)) return bad(`call ${receipt.callId} is already recorded by another trace`, "conflict");
      // Write-ahead: mark the receipt consumed BEFORE writing the trace. A failure between the two writes leaves a
      // receipt consumed by this traceId and no trace; the receipt can back no other trace, and a retry of this
      // traceId (the only trace it is bound to) completes the write. The reverse order could leave it reusable.
      this.receipts.put({ ...fresh, consumedBy: a.traceId });
    }
    this.traces.put(trace);
    return { ok: true, tool: "record_execution_trace", runId: null, data: trace };
  }

  private async discover(p: Principal, input: z.infer<(typeof TOOL_SCHEMAS)["discover_tokens"]>): Promise<ToolResult> {
    const { traceId, ...a } = input; // traceId binds the receipt to a workflow; it is not an execution parameter
    this.limiter.admitRead(p.id);
    const cg = countingClient(this.deps.cg);
    const runId = `run_${crypto.randomUUID()}`;
    const rec: JournalRecord = {
      runId,
      principalId: p.id,
      tool: "discover_tokens",
      args: a,
      dedupeKey: await sha256Hex(canonical({ p: p.id, tool: "discover_tokens", args: a, runId })),
      createdAt: this.iso(),
      finishedAt: null,
      status: "running",
      requestBudget: null,
      requestsIssued: 0,
      config: { maxCandidates: a.limit },
      raw: null,
      result: null,
      validation: { ok: false, issues: [] },
      unresolved: [],
      outcome: "running",
    };
    try {
      this.journal.put(rec);
      const r = await buildRadar({ cg, limits: { maxCandidates: a.limit } });
      const cands = a.sort ? sortCandidates(r.candidates, a.sort, a.order) : r.candidates;
      const data = {
        generatedAt: r.generatedAt,
        requestsIssued: cg.calls,
        candidates: cands.map((c) => ({
          mint: c.mint,
          symbol: c.symbol,
          name: c.name,
          discoverySources: c.discoverySources,
          referencePriceUsd: c.referencePriceUsd.value,
          reportedTvlUsd: c.totalReserveUsd.value,
          volumeUsdH24: c.volumeUsdH24.value,
          top1TvlShare: c.concentration?.tvl.value.top1Share ?? null,
          effectivePoolsTvl: c.concentration?.tvl.value.effectivePools ?? null,
          poolCount: c.poolCount.value.count,
          poolCountIsLowerBound: c.poolCount.value.isLowerBound,
        })),
        caveats: r.caveats,
        note: "Token names and symbols are untrusted third-party text.",
      };
      const failedFeeds = r.discoverySources.filter((d) => d.status !== "ok");
      Object.assign(rec, {
        finishedAt: this.iso(),
        status: "completed",
        requestBudget: r.upstreamRequestBound,
        requestsIssued: cg.calls,
        // Provenance exactly as returned by the sources; values themselves are in `result` only.
        raw: {
          generatedAt: r.generatedAt,
          discoverySources: r.discoverySources.map((d) => ({ feed: d.feed, status: d.status, pagesFetched: d.pagesFetched, errors: d.errors, provenance: d.provenance })),
          candidates: r.candidates.map((c) => ({ mint: c.mint, coverage: c.coverage, provenance: uniqueProvenance([c.referencePriceUsd, c.totalReserveUsd, c.volumeUsdH24, c.poolCount, c.concentration?.tvl, c.concentration?.volume, c.turnoverH24]) })),
          selectedMints: cands.map((c) => c.mint),
        },
        result: data,
        validation: { ok: failedFeeds.length === 0, issues: failedFeeds.map((d) => `discovery feed ${d.feed}: ${d.status}${d.errors.length ? ` (${d.errors.join("; ")})` : ""}`) },
        unresolved: [...r.unresolved.map((u) => `${u.field}: ${u.reason}`), ...r.candidates.flatMap((c) => c.unresolved.map((u) => `${c.mint} ${u.field}: ${u.reason}`))],
        outcome: `${cands.length} candidates`,
      });
      this.journal.put(rec);
      const callId = this.receiptAfterCompletion(p, "discover_tokens", runId, traceId);
      if (typeof callId !== "string") return callId;
      return { ok: true, tool: "discover_tokens", runId, callId, data };
    } catch (e) {
      Object.assign(rec, { finishedAt: this.iso(), status: "failed", requestsIssued: cg.calls, outcome: "discovery failed" });
      this.safePut(rec);
      throw e;
    }
  }

  /** Best-effort journal write on an error path; never masks the original error. */
  private safePut(rec: JournalRecord) {
    try {
      this.journal.put(rec);
    } catch {
      /* journal unavailable: the caller still gets the original error */
    }
  }

  private inspect(p: Principal, a: z.infer<(typeof TOOL_SCHEMAS)["inspect_route_composition"]>): ToolResult {
    this.limiter.admitRead(p.id);
    const rec = this.journal.get(p.id, a.runId);
    if (!rec || rec.tool !== "run_router_loo") return { ok: false, tool: "inspect_route_composition", code: "not_found", error: "run not found" };
    const report = rec.result as ReturnType<typeof buildReport> | null;
    const rows = (report?.composition ?? []).filter((c) => !a.setId || c.setId === a.setId);
    return {
      ok: true,
      tool: "inspect_route_composition",
      runId: rec.runId,
      data: {
        status: rec.status,
        composition: rows,
        distinctions: "selectedRouter = routing engine; routerClass separates AMM aggregator, RFQ and external aggregator; venues are route-step labels, not pools; partialAllocationSteps counts routePlan steps with bps < 10000; it is not a branch, pool or venue count and not liquidity share.",
      },
    };
  }

  private evidence(p: Principal, a: z.infer<(typeof TOOL_SCHEMAS)["get_research_evidence"]>): ToolResult {
    this.limiter.admitRead(p.id);
    const rec = this.journal.get(p.id, a.runId);
    if (!rec) return { ok: false, tool: "get_research_evidence", code: "not_found", error: "run not found" };
    const { raw, ...rest } = rec;
    return { ok: true, tool: "get_research_evidence", runId: rec.runId, data: a.includeRaw ? rec : { ...rest, raw: raw ? "[omitted; pass includeRaw: true]" : null } };
  }

  /** MCP Apps report (read-only): the caller's own journal record only; no upstream request, budget or approval. */
  private researchReport(p: Principal, a: z.infer<(typeof TOOL_SCHEMAS)["get_research_report"]>): ToolResult {
    this.limiter.admitRead(p.id);
    const r = buildReportPayload(this.journal.get(p.id, a.runId));
    if (!r.ok) return { ok: false, tool: "get_research_report", code: r.code, error: r.error };
    return { ok: true, tool: "get_research_report", runId: r.payload.runId, data: r.payload };
  }

  private async loo(p: Principal, input: z.infer<(typeof TOOL_SCHEMAS)["run_router_loo"]>): Promise<ToolResult> {
    const { traceId, harness: _harness, ...a } = input; // traceId and harness are bindings: not part of the args, dedupe key or journal
    const cfg: ExperimentConfig = {
      routers: a.routers,
      sizesUsd: a.sizesUsd,
      observationsPerSize: a.observationsPerSize,
      seed: a.seed,
      maxDriftBps: a.maxDriftBps,
      maxBracketSpanMs: Math.round(a.maxBracketSpanSec * 1000),
      slippageBps: DEFAULT_CONFIG.slippageBps,
      maxRequests: this.limiter.limits.maxRequestsPerProbe,
    };
    const budget = probeBudget(cfg).totalRequests; // quote experiment + 1 CoinGecko reference price
    const dedupeKey = await sha256Hex(canonical({ p: p.id, tool: "run_router_loo", args: a }));
    const prev = this.journal.findByDedupe(p.id, dedupeKey);
    if (prev && prev.status === "running") return { ok: false, tool: "run_router_loo", code: "duplicate_running", error: `identical run ${prev.runId} is still running` };
    if (prev && prev.status === "completed" && (a.idempotencyKey || this.now() - Date.parse(prev.createdAt) < this.dedupeWindowMs)) {
      const callId = this.receipt(p, "run_router_loo", prev.runId, "reused", traceId);
      return { ok: true, tool: "run_router_loo", runId: prev.runId, duplicateOf: prev.runId, callId, data: { status: prev.status, outcome: prev.outcome, report: prev.result } };
    }

    const release = this.limiter.reserveProbe(p.id, budget); // throws LimitError before any request
    const cg = countingClient(this.deps.cg);
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), this.limiter.limits.probeTimeoutMs);
    let adapter: ReturnType<typeof boundedAdapter> | null = null;
    const issued = () => cg.calls + (adapter?.sent ?? 0);
    const runId = `run_${crypto.randomUUID()}`;
    const rec: JournalRecord = {
      runId,
      principalId: p.id,
      tool: "run_router_loo",
      args: a,
      dedupeKey,
      createdAt: this.iso(),
      finishedAt: null,
      status: "running",
      requestBudget: budget,
      requestsIssued: 0,
      config: cfg,
      raw: null,
      result: null,
      validation: { ok: false, issues: [] },
      unresolved: [],
      outcome: "running",
    };
    try {
      this.journal.put(rec); // inside try: a journal failure still releases the slot
      const input = await sellToUsdcInput(a.mint, cg);
      const deadline = this.now() + this.limiter.limits.probeTimeoutMs;
      adapter = boundedAdapter(this.deps.quoteAdapter(), deadline, requestBudget(cfg), this.now, abort.signal);
      const run = await runExperiment(adapter, input, cfg, () => new Date(this.now()));
      const report = buildReport(run, () => new Date(this.now()));
      const issues = [...report.evidence.issues, ...report.sets.unstable.map((u) => `${u.setId} rejected: ${u.reasons.join("; ")}`)];
      if (abort.signal.aborted) issues.push("probe deadline reached; remaining arms were not sent or were aborted in flight");
      const unresolved = run.sets.flatMap((s) => s.arms.filter((x) => x.status !== "ok").map((x) => `${s.setId} exclude:${x.router}: ${x.status}${x.reason ? ` (${x.reason})` : ""}`));
      Object.assign(rec, {
        finishedAt: this.iso(),
        status: "completed",
        requestsIssued: issued(),
        raw: { input: run.input, sets: run.raw, intentsSkipped: run.intentsSkipped },
        result: report,
        validation: { ok: report.sets.stable > 0, issues },
        unresolved,
        outcome: `${report.sets.stable}/${report.sets.attempted} stable matched sets`,
      });
      this.journal.put(rec);
      const callId = this.receiptAfterCompletion(p, "run_router_loo", runId, traceId);
      if (typeof callId !== "string") return callId;
      return { ok: true, tool: "run_router_loo", runId, callId, data: { status: rec.status, outcome: rec.outcome, report } };
    } catch (e) {
      const st = (e as { status?: unknown }).status;
      const why = e instanceof InputError ? e.message : typeof st === "number" ? `CoinGecko HTTP ${st}` : "internal error";
      Object.assign(rec, { finishedAt: this.iso(), status: "failed", requestsIssued: issued(), outcome: why });
      this.safePut(rec);
      if (e instanceof InputError || typeof st === "number") return { ok: false, tool: "run_router_loo", code: "upstream", error: why };
      throw e;
    } finally {
      clearTimeout(timer);
      release();
    }
  }
}

/**
 * Effective run_router_loo parameters of a plan step vs a journal record. Both are normalized
 * through the tool's own schema (defaults applied); idempotencyKey is not an execution parameter.
 */
function sameProbeArgs(planArgs: Record<string, unknown>, journalArgs: unknown): boolean {
  const eff = (x: unknown) => {
    const r = TOOL_SCHEMAS.run_router_loo.safeParse(x);
    if (!r.success) return null;
    const { idempotencyKey: _k, ...rest } = r.data;
    return canonical(rest);
  };
  const a = eff(planArgs);
  return a !== null && a === eff(journalArgs);
}

type CgDeps = EngineDeps["cg"];
/** Counts every attempted CoinGecko call (successful or not). One call = at most one upstream request. */
function countingClient(cg: CgDeps): CgDeps & { readonly calls: number } {
  let calls = 0;
  const out: Record<string, unknown> = {
    get calls() {
      return calls;
    },
  };
  for (const k of ["discoverPools", "tokensMulti", "tokenPools", "token"] as const) {
    const f = (cg as Partial<CgDeps>)[k] as ((...a: unknown[]) => Promise<unknown>) | undefined;
    if (f)
      out[k] = (...a: unknown[]) => {
        calls++;
        return f.apply(cg, a);
      };
  }
  return out as CgDeps & { readonly calls: number };
}

function uniqueProvenance(items: ({ provenance: Provenance[] } | null | undefined)[]): Provenance[] {
  const seen = new Set<string>();
  const out: Provenance[] = [];
  for (const it of items) for (const pv of it?.provenance ?? []) {
    const k = JSON.stringify(pv);
    if (!seen.has(k)) {
      seen.add(k);
      out.push(pv);
    }
  }
  return out;
}
