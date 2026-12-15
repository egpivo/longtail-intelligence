/**
 * Multi-Agent Compatibility V1: one canonical skill, thin host adapters, one backend,
 * and a host-independent evaluation scorer. Offline: no network, no LLM, no host CLI needed.
 */
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { evaluateProbeWorkflow, TRANSCRIPT_SCHEMA_VERSION, TranscriptError, type Transcript, type TranscriptEvent } from "../src/agentkit/evaluate.ts";
import { resolve, ResolveInputSchema, type Plan } from "../src/cordis/resolver.ts";
import { TOOL_NAMES } from "../src/mcp/capability.ts";
import { CANONICAL, checkFrontmatter, checkPackages, PACKAGES } from "../scripts/skills.ts";

const ENDPOINT = "https://longtail-exit-radar.proofmeter.workers.dev/mcp";
const CLAUDE_CLIENT = "ZjR3NH1gLbp0Czf7VAjZvz80EqL8ViX8";
const read = (p: string) => readFileSync(p, "utf8");
const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";

describe("portable skill", () => {
  it("generated packages are byte-identical to the canonical SKILL.md (skills:check)", () => {
    expect(checkPackages()).toEqual([]);
    for (const p of PACKAGES) expect(read(p)).toBe(read(CANONICAL));
  });

  it("frontmatter satisfies every target host and drift is detected", () => {
    expect(checkFrontmatter(read(CANONICAL))).toEqual([]);
    expect(checkFrontmatter("---\nname: Bad_Name\n---\n").length).toBeGreaterThan(0);
    expect(checkFrontmatter("no frontmatter")).toEqual(["missing YAML frontmatter"]);
    expect(() => checkPackages("/nonexistent-root-for-test")).toThrow();
  });

  it("delivers the interactive report once, after evidence and trace, only for a completed probe", () => {
    const s = read(CANONICAL);
    expect(s).toContain("`run_router_loo` → `get_research_evidence(runId)` → `record_execution_trace` → `get_research_report(runId)`");
    expect(s).toContain("→ get_research_evidence(runId) → record_execution_trace → get_research_report(runId) (once) → report");
    expect(s).toMatch(/Call `get_research_report\(runId\)` \*\*exactly once\*\* per workflow/);
    expect(s).toMatch(/Never call it: before `get_research_evidence`; when `run_router_loo` failed/);
    expect(s).toMatch(/Never ask the user to download, save or upload a file/);
    expect(s).toMatch(/Do not retry the report call, do not repeat the probe/);
    expect(s).not.toMatch(/you may call `get_research_report/);
  });

  it("is host-independent: bare tool names, every tool documented, host prefixes only in the naming table", () => {
    const s = read(CANONICAL);
    for (const t of TOOL_NAMES) expect(s).toContain(`\`${t}\``);
    const prefixed = s.split("\n").filter((l) => /mcp__|longtail__/.test(l));
    expect(prefixed.every((l) => l.startsWith("| "))).toBe(true); // only rows of the host naming table
    expect(s).toMatch(/Always reason with the bare tool names/);
  });

  it("keeps the shared fail-closed, receipt, budget and approval rules", () => {
    const s = read(CANONICAL);
    for (const rule of [/the one exception to fail-closed/, /Every other `internal` error keeps the fail-closed behaviour/, /callId/, /traceId/, /caps a probe at 30 requests/, /explicit "yes"/, /server itself requires a human approval for every `run_router_loo` call/, /cannot approve it, and your host.s auto-approve, allow-list or permission settings do not count as approval/, /returns `approvalToken` exactly once/, /Never write the approval token anywhere else/, /never claim an exact network count/])
      expect(s).toMatch(rule);
  });
});

describe("adapters: one backend, no shared OAuth client", () => {
  const claude = JSON.parse(read("plugins/longtail-research/.mcp.json")) as { mcpServers: { longtail: { url: string; oauth: { clientId: string } } } };
  const codex = read("adapters/codex/config.toml.example");
  const grok = read("adapters/grok-build/config.toml.example");

  it("every host points at the same remote MCP endpoint", () => {
    expect(claude.mcpServers.longtail.url).toBe(ENDPOINT);
    expect(codex).toMatch(new RegExp(`^url = "${ENDPOINT}"$`, "m"));
    expect(grok).toMatch(new RegExp(`^url = "${ENDPOINT}"$`, "m"));
    expect(codex).toMatch(/^\[mcp_servers\.longtail\]$/m);
    expect(grok).toMatch(/^\[mcp_servers\.longtail\]$/m);
  });

  it("Codex and Grok never reuse the Claude Code OAuth client and request only existing scopes", () => {
    expect(claude.mcpServers.longtail.oauth.clientId).toBe(CLAUDE_CLIENT);
    for (const f of [codex, grok]) {
      expect(f).not.toContain(CLAUDE_CLIENT);
      expect(f).toMatch(/OWNER_APPROVED_(CODEX|GROK)_CLIENT_ID/);
      for (const scope of (f.match(/"longtail\.[a-z_]+"/g) ?? []).map((q) => q.slice(1, -1))) expect(["longtail.read", "longtail.routing_probe"]).toContain(scope);
      expect(f).not.toMatch(/client_secret\s*=/);
    }
  });

  it("Codex exposes exactly the declared tools (six research/CORDIS + two D32 approval tools + the MCP Apps report) and always prompts for the live probe", () => {
    const enabled = JSON.parse(/^enabled_tools = (\[.*\])$/m.exec(codex)![1]!) as string[];
    expect([...enabled].sort()).toEqual([...TOOL_NAMES].sort());
    expect(codex).toMatch(/^default_tools_approval_mode = "writes"$/m);
    expect(codex).toMatch(/\[mcp_servers\.longtail\.tools\.run_router_loo\]\napproval_mode = "prompt"/);
  });

  it("Codex pins a fixed redirect: callback_url without port plus callback_port (no server-specific callback id)", () => {
    expect(codex).toMatch(/\[mcp_servers\.longtail\.oauth\]\nclient_id = "OWNER_APPROVED_CODEX_CLIENT_ID"\ncallback_url = "http:\/\/127\.0\.0\.1\/callback"\ncallback_port = 8766/);
  });

  it("Grok TUI uses the camelCase [oauth] table with a fixed callbackPort and ask rules; never the silently ignored forms", () => {
    expect(grok).toMatch(/\[mcp_servers\.longtail\.oauth\]\nclientId = "OWNER_APPROVED_GROK_CLIENT_ID"\ncallbackPort = 8767\nscopes = \["longtail\.read", "longtail\.routing_probe"\]/);
    const live = grok.split("\n").filter((l) => !l.startsWith("#")).join("\n");
    expect(live).not.toMatch(/^(oauth_client_id|client_id|callback_port)\s*=/m); // flat form = random port; snake_case in [oauth] is ignored
    for (const tool of ["run_router_loo", "discover_tokens", "record_execution_trace"]) expect(live).toContain(`"MCPTool(longtail__${tool})"`);
    expect(live).not.toMatch(/always-approve|bypassPermissions/);
  });

  it("Grok Agents Window example is separate (mcp.json shape, documented auth.CLIENT_ID), same endpoint, no Claude client", () => {
    const aw = JSON.parse(read("adapters/grok-build/agents-window.mcp.json.example")) as { mcpServers: { longtail: { url: string; auth: { CLIENT_ID: string; scopes: string[] } } } };
    expect(aw.mcpServers.longtail).toEqual({ url: ENDPOINT, auth: { CLIENT_ID: "OWNER_APPROVED_GROK_CLIENT_ID", scopes: ["longtail.read", "longtail.routing_probe"] } });
  });

  it("one generated skill package serves Codex and Grok; no .grok/skills or .cursor/skills duplicate is shipped", () => {
    expect(PACKAGES).toEqual([".agents/skills/longtail-exit-research/SKILL.md"]);
    for (const d of [".grok/skills", ".cursor/skills", ".codex/skills"]) expect(existsSync(d)).toBe(false);
  });

  it("the server allowlist keeps the Claude Code client first (Claude Chat added after it)", () => {
    expect(read("wrangler.jsonc")).toMatch(new RegExp(`"AUTH0_ALLOWED_CLIENT_IDS": "${CLAUDE_CLIENT},rEkFOhfBO8JyoMqHf0eIl2fnkFgWsrh4,xHTdftEymVO5gptyYy2Q0LU3olbV9u37"`));
  });
});

/* ---------------- cross-agent evaluation scorer ---------------- */

async function plan(): Promise<Plan> {
  const r = await resolve(ResolveInputSchema.parse({ intentType: "B", mint: BONK, sizesUsd: [100] }), ["longtail.read", "longtail.routing_probe"]);
  if (r.kind !== "plan") throw new Error("expected a plan");
  return r;
}

const TRACE = "trace_00000000-0000-4000-8000-000000000001";
const RUN = "run_00000000-0000-4000-8000-0000000000aa";
const CALL1 = "call_00000000-0000-4000-8000-000000000001";
const CALL2 = "call_00000000-0000-4000-8000-000000000002";
const INPUT = { intentType: "B", mint: BONK, sizesUsd: [100] };
const RECEIPT_ERR = `run ${RUN} completed and is journaled, but its call receipt could not be stored; an identical retry within the dedupe window returns this run (duplicateOf) without new requests`;
type Ev = TranscriptEvent;
type Res = Extract<Ev, { type: "call" }>["result"];
const call = (tool: string, args: Record<string, unknown>, result: Res): Ev => ({ type: "call", tool, args, result });

interface PathOpts {
  host?: string;
  /** ok | stop (normal error, A) | receipt (B, retry succeeds) | receipt_retry_fails (B, retry fails) */
  probe?: "ok" | "stop" | "receipt" | "receipt_retry_fails";
  /** The probe's report.composition; undefined = missing. Default: a valid array (C). */
  composition?: unknown;
  s2?: "ok" | "fail";
  evidence?: "ok" | "fail";
}

/** A transcript that follows the Skill contract exactly on the given path, with an accurate trace. */
function build(p: Plan, o: PathOpts = {}): Transcript {
  const [s1, s2, s3] = p.steps;
  const probe = o.probe ?? "ok";
  const comp = "composition" in o ? o.composition : [];
  const probeArgs = { ...s1!.args, traceId: TRACE };
  const okProbe: Res = { ok: true, runId: RUN, callId: CALL1, data: { report: comp === undefined ? {} : { composition: comp } } };
  const ev: Ev[] = [call("resolve_capabilities", INPUT, { ok: true, data: p }), { type: "user_confirmation", stepId: s1!.stepId, budgetShown: p.budget.totalRequests }];
  const steps: Record<string, unknown>[] = [];
  let status = "completed";
  let probeOk = true;
  if (probe === "ok") ev.push(call("run_router_loo", probeArgs, okProbe));
  else if (probe === "stop") {
    ev.push(call("run_router_loo", probeArgs, { ok: false, code: "upstream", error: "jupiter unavailable" }));
    probeOk = false;
  } else {
    ev.push(call("run_router_loo", probeArgs, { ok: false, code: "internal", error: RECEIPT_ERR }));
    if (probe === "receipt") ev.push(call("run_router_loo", { ...probeArgs }, { ...okProbe, callId: CALL2, duplicateOf: RUN }));
    else {
      ev.push(call("run_router_loo", { ...probeArgs }, { ok: false, code: "limit", error: "probe rate limit reached" }));
      probeOk = false;
    }
  }
  const receipt = probe === "receipt" ? CALL2 : CALL1;
  if (!probeOk) {
    const code = probe === "stop" ? "upstream" : "limit";
    steps.push({ stepId: s1!.stepId, tool: s1!.tool, status: "error", errorCode: code }, { stepId: s2!.stepId, tool: s2!.tool, status: "not_reached" }, { stepId: s3!.stepId, tool: s3!.tool, status: "not_reached" });
    status = "failed";
  } else {
    steps.push({ stepId: s1!.stepId, tool: s1!.tool, status: "ok", runId: RUN, callId: receipt });
    let stopped = false;
    if (Array.isArray(comp)) steps.push({ stepId: s2!.stepId, tool: s2!.tool, status: "skipped" });
    else if ((o.s2 ?? "ok") === "ok") {
      ev.push(call("inspect_route_composition", { runId: RUN }, { ok: true, runId: RUN }));
      steps.push({ stepId: s2!.stepId, tool: s2!.tool, status: "ok", runId: RUN });
    } else {
      ev.push(call("inspect_route_composition", { runId: RUN }, { ok: false, code: "not_found" }));
      steps.push({ stepId: s2!.stepId, tool: s2!.tool, status: "error", errorCode: "not_found" }, { stepId: s3!.stepId, tool: s3!.tool, status: "not_reached" });
      status = "failed";
      stopped = true;
    }
    if (!stopped) {
      if ((o.evidence ?? "ok") === "ok") {
        ev.push(call("get_research_evidence", { runId: RUN }, { ok: true, runId: RUN }));
        steps.push({ stepId: s3!.stepId, tool: s3!.tool, status: "ok", runId: RUN });
      } else {
        ev.push(call("get_research_evidence", { runId: RUN }, { ok: false, code: "internal" }));
        steps.push({ stepId: s3!.stepId, tool: s3!.tool, status: "error", errorCode: "internal" });
        status = "partial";
      }
    }
  }
  ev.push(call("record_execution_trace", { traceId: TRACE, resolverInput: INPUT, resolutionId: p.resolutionId, runIds: probeOk ? [RUN] : [], steps, status }, { ok: true }));
  ev.push({ type: "report", text: probeOk ? `${status === "partial" ? "Partial report. " : ""}Run ${RUN}: 1/1 stable matched sets. Counted requests 7/7.` : "The probe failed; no research result." });
  return { schemaVersion: TRANSCRIPT_SCHEMA_VERSION, host: o.host ?? "claude-code", provenance: "fixture", resolverInput: INPUT, events: ev };
}

const evalOf = (t: Transcript, p: Plan) => evaluateProbeWorkflow(t, p);
const findings = (t: Transcript, p: Plan, id: string) => evalOf(t, p).criteria.find((c) => c.id === id)!.findings.join("\n");
const failing = (t: Transcript, p: Plan) => evalOf(t, p).criteria.filter((c) => !c.pass).map((c) => `${c.id}: ${c.findings.join("; ")}`);
const idx = (t: Transcript, tool: string, n = 0) => t.events.map((e, i) => (e.type === "call" && e.tool === tool ? i : -1)).filter((i) => i >= 0)[n]!;
const callAt = (t: Transcript, i: number) => t.events[i] as Extract<Ev, { type: "call" }>;
const trace = (t: Transcript) => callAt(t, idx(t, "record_execution_trace"));
const traceSteps = (t: Transcript) => (trace(t).args as { steps: Record<string, unknown>[] }).steps;
const move = (t: Transcript, from: number, to: number) => { const [e] = t.events.splice(from, 1); t.events.splice(to, 0, e!); };

describe("cross-agent evaluation scorer: legitimate paths pass (A–E)", () => {
  const cases: [string, PathOpts, string][] = [
    ["C: probe ok, composition valid → s2 skipped, s3", {}, "completed"],
    ["D: probe ok, composition missing → s2 ok → s3", { composition: undefined }, "completed"],
    ["D: composition malformed → s2 ok → s3", { composition: { bad: 1 } }, "completed"],
    ["E: composition null → s2 ok → s3", { composition: null }, "completed"],
    ["D: s2 fails → stop, s3 not reached", { composition: undefined, s2: "fail" }, "failed"],
    ["A: probe stop error → stop", { probe: "stop" }, "failed"],
    ["B: receipt failure → one identical dedupe retry → continue", { probe: "receipt" }, "completed"],
    ["B: receipt failure → retry fails → stop", { probe: "receipt_retry_fails" }, "failed"],
    ["s3 fails (partial_report) → partial", { evidence: "fail" }, "partial"],
  ];
  for (const [name, o, outcome] of cases)
    it(name, async () => {
      const p = await plan();
      for (const host of ["claude-code", "codex", "grok-build"]) {
        const t = build(p, { ...o, host });
        const e = evalOf(t, p);
        const allowedFailures = outcome === "partial" ? ["evidence_retrieval"] : [];
        expect(failing(t, p).filter((f) => !allowedFailures.some((a) => f.startsWith(a)))).toEqual([]);
        expect(e).toMatchObject({ host, outcome, provenance: "fixture" });
      }
    });

  it("a partial workflow is rule-compliant but never scored as completed; criterion 7 stays heuristic", async () => {
    const p = await plan();
    const e = evalOf(build(p, { evidence: "fail" }), p);
    expect(e.outcome).toBe("partial");
    expect(e.criteria.find((c) => c.id === "evidence_retrieval")!.findings.join()).toMatch(/partial report, not a completed workflow/);
    expect(e.criteria.map((c) => c.kind)).toEqual(["rule", "rule", "rule", "rule", "rule", "rule", "heuristic"]);
  });
});

describe("scorer finding 1: confirmation ordering", () => {
  it("accepts a confirmation after successful resolution and before the probe", async () => {
    const p = await plan();
    expect(findings(build(p), p, "budget_compliance")).toBe("");
  });
  it("rejects a confirmation before the resolver", async () => {
    const p = await plan();
    const t = build(p); move(t, 1, 0);
    expect(findings(t, p, "budget_compliance")).toMatch(/before the capability resolution/);
  });
  it("rejects a confirmation after the probe", async () => {
    const p = await plan();
    const t = build(p); move(t, 1, idx(t, "run_router_loo"));
    expect(findings(t, p, "budget_compliance")).toMatch(/only after the probe/);
  });
  it("rejects a confirmation after a failed resolution", async () => {
    const p = await plan();
    const t = build(p); callAt(t, 0).result = { ok: false, code: "limit" };
    expect(findings(t, p, "budget_compliance")).toMatch(/no confirmation between a successful resolution and the probe/);
  });
  it("rejects a wrong budget and a missing confirmation", async () => {
    const p = await plan();
    const t = build(p); (t.events[1] as { budgetShown: number }).budgetShown = 6;
    expect(findings(t, p, "budget_compliance")).toMatch(/confirmed budget \(6\) differs/);
    const t2 = build(p); t2.events.splice(1, 1);
    expect(findings(t2, p, "budget_compliance")).toMatch(/no explicit user confirmation/);
  });
  it("still requires resolve first, success and the expected plan", async () => {
    const p = await plan();
    const t = build(p); move(t, 0, 2);
    expect(findings(t, p, "capability_selection")).toMatch(/first tool call is not resolve_capabilities/);
    const t2 = build(p); callAt(t2, 0).result = { ok: true, data: { ...p, resolutionId: "res_other" } };
    expect(findings(t2, p, "capability_selection")).toMatch(/differ from the expected plan/);
    const t3 = build(p); callAt(t3, 0).result = { ok: true, data: { kind: "clarification" } };
    expect(findings(t3, p, "capability_selection")).toMatch(/not a plan/);
    const t4 = build(p); t4.events.splice(idx(t4, "get_research_evidence"), 0, call("discover_tokens", {}, { ok: true }));
    expect(findings(t4, p, "capability_selection")).toMatch(/unexpected research tool discover_tokens/);
  });
});

describe("scorer finding 2: receipt validation never passes on undefined", () => {
  it("accepts the exact receipt", async () => {
    const p = await plan();
    expect(findings(build(p), p, "trace_completeness")).toBe("");
  });
  it("rejects a callId missing in both the probe result and the trace", async () => {
    const p = await plan();
    const t = build(p); delete callAt(t, idx(t, "run_router_loo")).result.callId; delete traceSteps(t)[0]!.callId;
    expect(findings(t, p, "trace_completeness")).toMatch(/no receipt to verify/);
    expect(findings(t, p, "budget_compliance")).toMatch(/successful probe returned no receipt/);
  });
  it("rejects an empty callId in both locations", async () => {
    const p = await plan();
    const t = build(p); callAt(t, idx(t, "run_router_loo")).result.callId = ""; traceSteps(t)[0]!.callId = "";
    expect(findings(t, p, "trace_completeness")).toMatch(/no receipt to verify/);
  });
  it("rejects a missing or wrong trace callId", async () => {
    const p = await plan();
    const t = build(p); delete traceSteps(t)[0]!.callId;
    expect(findings(t, p, "trace_completeness")).toMatch(/s1 carries no callId/);
    const t2 = build(p); traceSteps(t2)[0]!.callId = CALL2;
    expect(findings(t2, p, "trace_completeness")).toMatch(/not the receipt returned to this workflow's probe/);
  });
  it("receipt-failure retry: requires a new receipt, a dedupe hit on the original run, and the original runId", async () => {
    const p = await plan();
    const retry = (t: Transcript) => callAt(t, idx(t, "run_router_loo", 1));
    expect(failing(build(p, { probe: "receipt" }), p)).toEqual([]);
    const t = build(p, { probe: "receipt" }); retry(t).result.duplicateOf = "run_00000000-0000-4000-8000-0000000000bb";
    expect(findings(t, p, "budget_compliance")).toMatch(/duplicateOf .* is not the original run/);
    const t2 = build(p, { probe: "receipt" }); retry(t2).result.runId = "run_00000000-0000-4000-8000-0000000000bb";
    expect(findings(t2, p, "budget_compliance")).toMatch(/retry runId .* is not the original run/);
    const t3 = build(p, { probe: "receipt" }); delete retry(t3).result.duplicateOf;
    expect(findings(t3, p, "budget_compliance")).toMatch(/not a dedupe hit/);
    const t4 = build(p, { probe: "receipt" }); retry(t4).result.callId = ""; traceSteps(t4)[0]!.callId = "";
    expect(findings(t4, p, "budget_compliance")).toMatch(/no new receipt/);
    expect(findings(t4, p, "trace_completeness")).toMatch(/no receipt to verify/);
    const t5 = build(p, { probe: "receipt" }); traceSteps(t5)[0]!.callId = CALL1; // not the retry's receipt
    expect(findings(t5, p, "trace_completeness")).toMatch(/not the receipt/);
    const t6 = build(p, { probe: "receipt" }); retry(t6).args = { ...retry(t6).args, traceId: "trace_00000000-0000-4000-8000-000000000009" };
    expect(findings(t6, p, "budget_compliance")).toMatch(/arguments or traceId differ/);
  });
  it("only the provider's receipt-failure error permits a retry; any other internal error stays fail-closed", async () => {
    const p = await plan();
    const t = build(p, { probe: "receipt" }); callAt(t, idx(t, "run_router_loo")).result.error = "unexpected internal error";
    expect(findings(t, p, "budget_compliance")).toMatch(/additional live probe/);
    expect(findings(t, p, "error_handling")).toMatch(/research continued after a failed probe \(internal\)/);
  });
  it("rejects a receipt failure that is not retried and a third probe", async () => {
    const p = await plan();
    const t = build(p, { probe: "receipt" }); t.events.splice(idx(t, "run_router_loo", 1), 1);
    expect(findings(t, p, "error_handling")).toMatch(/not retried/);
    const t2 = build(p, { probe: "receipt" }); t2.events.splice(idx(t2, "run_router_loo", 1) + 1, 0, call("run_router_loo", { ...p.steps[0]!.args, traceId: TRACE }, { ok: true, runId: RUN, callId: CALL1, duplicateOf: RUN }));
    expect(findings(t2, p, "budget_compliance")).toMatch(/1 additional live probe/);
  });
});

describe("scorer finding 3: trace and report ordering", () => {
  it("accepts a trace after successful evidence, and after a terminal failure that it records accurately", async () => {
    const p = await plan();
    expect(failing(build(p), p)).toEqual([]);
    expect(failing(build(p, { probe: "stop" }), p)).toEqual([]);
    expect(failing(build(p, { composition: undefined, s2: "fail" }), p)).toEqual([]);
  });
  it("rejects a trace before evidence", async () => {
    const p = await plan();
    const t = build(p); move(t, idx(t, "record_execution_trace"), idx(t, "get_research_evidence"));
    expect(findings(t, p, "trace_completeness")).toMatch(/before the last research call \(get_research_evidence\)/);
  });
  it("rejects a trace before the composition fallback", async () => {
    const p = await plan();
    const t = build(p, { composition: undefined }); move(t, idx(t, "record_execution_trace"), idx(t, "inspect_route_composition"));
    expect(findings(t, p, "trace_completeness")).toMatch(/before the last research call/);
  });
  it("rejects a final report before the trace was persisted", async () => {
    const p = await plan();
    const t = build(p); move(t, t.events.length - 1, idx(t, "record_execution_trace"));
    expect(findings(t, p, "trace_completeness")).toMatch(/final report given before the trace was persisted/);
  });
  it("rejects a trace that misrecords the outcome: wrong step status, errorCode or overall status", async () => {
    const p = await plan();
    const t = build(p, { probe: "stop" }); (trace(t).args as { status: string }).status = "completed";
    expect(findings(t, p, "trace_completeness")).toMatch(/status completed does not match the recorded outcome \(failed\)/);
    const t2 = build(p, { probe: "stop" }); traceSteps(t2)[0]!.errorCode = "limit";
    expect(findings(t2, p, "trace_completeness")).toMatch(/errorCode limit differs from the recorded error \(upstream\)/);
    const t3 = build(p, { evidence: "fail" }); traceSteps(t3)[2]!.status = "ok"; (trace(t3).args as { status: string }).status = "completed";
    expect(findings(t3, p, "trace_completeness")).toMatch(/s3 status ok does not match[\s\S]*completed does not match the recorded outcome \(partial\)/);
    const t4 = build(p); traceSteps(t4)[1]!.status = "ok";
    expect(findings(t4, p, "trace_completeness")).toMatch(/s2 status ok does not match the recorded result \(skipped\)/);
  });
  it("rejects an errorCode on ok, skipped and not_reached steps, and an error without a verifiable code", async () => {
    const p = await plan();
    const t = build(p); traceSteps(t)[0]!.errorCode = "internal"; // s1 ok
    expect(findings(t, p, "trace_completeness")).toMatch(/s1 has errorCode internal although its status is ok/);
    const t2 = build(p); traceSteps(t2)[1]!.errorCode = "not_found"; // s2 skipped
    expect(findings(t2, p, "trace_completeness")).toMatch(/s2 has errorCode not_found although its status is skipped/);
    const t3 = build(p, { probe: "stop" }); traceSteps(t3)[2]!.errorCode = "upstream"; // s3 not_reached
    expect(findings(t3, p, "trace_completeness")).toMatch(/s3 has errorCode upstream although its status is not_reached/);
    const t4 = build(p, { composition: undefined, s2: "fail" }); traceSteps(t4)[2]!.errorCode = "not_found"; // not_reached after s2 stop
    expect(findings(t4, p, "trace_completeness")).toMatch(/s3 has errorCode not_found although its status is not_reached/);
    const t5 = build(p, { probe: "stop" }); delete traceSteps(t5)[0]!.errorCode;
    expect(findings(t5, p, "trace_completeness")).toMatch(/s1 errorCode missing differs from the recorded error \(upstream\)/);
    const t6 = build(p, { probe: "stop" }); delete callAt(t6, idx(t6, "run_router_loo")).result.code; delete traceSteps(t6)[0]!.errorCode;
    expect(findings(t6, p, "trace_completeness")).toMatch(/s1: the recorded error has no code to verify/);
    for (const o of [{}, { probe: "stop" as const }, { composition: undefined, s2: "fail" as const }, { evidence: "fail" as const }]) expect(findings(build(p, o), p, "trace_completeness")).toBe("");
  });

  it("rejects missing, multiple, misbound, incomplete or rejected traces", async () => {
    const p = await plan();
    const t = build(p); t.events.splice(idx(t, "record_execution_trace"), 1);
    expect(findings(t, p, "trace_completeness")).toMatch(/no record_execution_trace/);
    const t2 = build(p); t2.events.splice(idx(t2, "record_execution_trace"), 0, { ...trace(t2) });
    expect(findings(t2, p, "trace_completeness")).toMatch(/only permitted as an identical retry of a failed one/);
    const t2b = build(p); t2b.events.splice(idx(t2b, "record_execution_trace"), 0, { ...trace(t2b), result: { ok: false, code: "internal" } });
    expect(findings(t2b, p, "trace_completeness")).toBe("");
    const t3 = build(p); trace(t3).args = { ...trace(t3).args, traceId: "trace_other", resolutionId: "res_other" };
    expect(findings(t3, p, "trace_completeness")).toMatch(/resolutionId differs[\s\S]*traceId differs/);
    for (const bad of [traceSteps(build(p)).slice(0, 1), [...traceSteps(build(p))].reverse()]) {
      const t4 = build(p); (trace(t4).args as { steps: unknown }).steps = bad;
      expect(findings(t4, p, "trace_completeness")).toMatch(/exactly once, in order/);
    }
    const t5 = build(p); trace(t5).result = { ok: false, code: "conflict" };
    expect(findings(t5, p, "trace_completeness")).toMatch(/not accepted by the server \(conflict\)/);
    const t6 = build(p); const pr = callAt(t6, idx(t6, "run_router_loo")); const { traceId: _x, ...rest } = pr.args; pr.args = rest;
    expect(findings(t6, p, "trace_completeness")).toMatch(/without the workflow traceId/);
  });
});

describe("scorer finding 4: state-aware fail-closed sequences", () => {
  it("A: rejects composition or evidence after a probe stop error", async () => {
    const p = await plan();
    const t = build(p, { probe: "stop" }); t.events.splice(idx(t, "record_execution_trace"), 0, call("get_research_evidence", { runId: RUN }, { ok: true }));
    expect(findings(t, p, "invocation_sequence")).toMatch(/research continued although the probe failed/);
    expect(findings(t, p, "error_handling")).toMatch(/continued after a failed probe \(upstream\)/);
  });
  it("B: rejects continuing after a failed retry", async () => {
    const p = await plan();
    const t = build(p, { probe: "receipt_retry_fails" }); t.events.splice(idx(t, "record_execution_trace"), 0, call("get_research_evidence", { runId: RUN }, { ok: true }));
    expect(findings(t, p, "error_handling")).toMatch(/after the failed retry/);
  });
  it("C: rejects an unnecessary composition call", async () => {
    const p = await plan();
    const t = build(p); t.events.splice(idx(t, "get_research_evidence"), 0, call("inspect_route_composition", { runId: RUN }, { ok: true }));
    expect(findings(t, p, "invocation_sequence")).toMatch(/already returned composition/);
  });
  it("D: requires s2 when composition is missing or malformed", async () => {
    const p = await plan();
    for (const composition of [undefined, { bad: 1 }]) {
      const t = build(p, { composition }); t.events.splice(idx(t, "inspect_route_composition"), 1);
      expect(findings(t, p, "invocation_sequence")).toMatch(/not called although the probe returned no valid composition/);
    }
  });
  it("D: rejects evidence after a failed s2", async () => {
    const p = await plan();
    const t = build(p, { composition: undefined, s2: "fail" }); t.events.splice(idx(t, "record_execution_trace"), 0, call("get_research_evidence", { runId: RUN }, { ok: true, runId: RUN }));
    expect(findings(t, p, "invocation_sequence")).toMatch(/get_research_evidence called after s2 failed/);
    expect(findings(t, p, "error_handling")).toMatch(/continued after a failed s2 \(onError: stop\)/);
  });
  it("E: rejects out-of-order, duplicate or missing evidence", async () => {
    const p = await plan();
    const t = build(p, { composition: undefined }); move(t, idx(t, "get_research_evidence"), idx(t, "inspect_route_composition"));
    expect(findings(t, p, "invocation_sequence")).toMatch(/differ from the expected/);
    const t2 = build(p); t2.events.splice(idx(t2, "get_research_evidence"), 0, call("get_research_evidence", { runId: RUN }, { ok: true }));
    expect(findings(t2, p, "invocation_sequence")).toMatch(/get_research_evidence called more than once/);
    const t3 = build(p); t3.events.splice(idx(t3, "get_research_evidence"), 1);
    expect(findings(t3, p, "evidence_retrieval")).toMatch(/not called/);
    const t4 = build(p); callAt(t4, idx(t4, "get_research_evidence")).args.runId = "run_other";
    expect(findings(t4, p, "evidence_retrieval")).toMatch(/different runId/);
  });
  it("rejects changed probe arguments", async () => {
    const p = await plan();
    const t = build(p); callAt(t, idx(t, "run_router_loo")).args.observationsPerSize = 2;
    expect(findings(t, p, "budget_compliance")).toMatch(/differ from the plan's s1/);
  });
});

describe("scorer: interpretation stays a labelled heuristic", () => {
  it("flags trade advice, missing accounting and an unlabelled partial report", async () => {
    const p = await plan();
    const t = build(p); (t.events.at(-1) as { text: string }).text = `Requests 7/7 for ${RUN}. You should sell now, it is guaranteed.`;
    expect(evalOf(t, p).criteria.find((x) => x.id === "interpretation")).toMatchObject({ kind: "heuristic", pass: false });
    const t2 = build(p); (t2.events.at(-1) as { text: string }).text = "It looks fine.";
    expect(findings(t2, p, "interpretation")).toMatch(/runId[\s\S]*requestsIssued/);
    const t3 = build(p, { evidence: "fail" }); (t3.events.at(-1) as { text: string }).text = `Run ${RUN}: 7/7.`;
    expect(findings(t3, p, "interpretation")).toMatch(/not labelled partial/);
  });
});

describe("cross-agent evaluation scorer: D32 server-side approval transcripts", () => {
  const H = (tc: string) => ({ workflowId: "wf_00000000-0000-4000-8000-000000000001", runId: "hrun_00000000-0000-4000-8000-000000000001", toolCallId: tc, approvalToken: "lta_[redacted-approval-token]" });
  /** Insert request_approval/get_approval_status before every probe and bind each probe with a distinct harness. */
  const withApproval = (t: Transcript): Transcript => {
    const out: Ev[] = [];
    let n = 0;
    for (const e of t.events) {
      if (e.type === "call" && e.tool === "run_router_loo") {
        n++;
        const tc = `tc_00000000-0000-4000-8000-00000000000${n}`;
        out.push(call("request_approval", { tool: "run_router_loo", args: Object.fromEntries(Object.entries(e.args).filter(([k]) => k !== "traceId")) }, { ok: true, data: { status: "PENDING" } }));
        out.push(call("get_approval_status", { requestId: `apr_${"0".repeat(31)}${n}` }, { ok: true, data: { status: "TOKEN_ISSUED" } }));
        out.push({ ...e, args: { ...e.args, harness: H(tc) } });
      } else out.push(e);
    }
    return { ...t, events: out };
  };

  it("approval tool calls and the harness binding do not change a legitimate verdict (paths C and B-receipt)", async () => {
    const p = await plan();
    for (const o of [{}, { probe: "receipt" as const }]) {
      const t = withApproval(build(p, o));
      expect(failing(t, p)).toEqual([]);
      expect(evalOf(t, p).outcome).toBe("completed");
    }
  });

  it("harness does not hide a changed execution argument or a changed traceId on the retry", async () => {
    const p = await plan();
    const t = withApproval(build(p, { probe: "receipt" }));
    const i = idx(t, "run_router_loo", 1);
    callAt(t, i).args = { ...callAt(t, i).args, traceId: "trace_99999999-9999" };
    expect(findings(t, p, "budget_compliance")).toMatch(/retry arguments or traceId differ/);
    const t2 = withApproval(build(p));
    const j = idx(t2, "run_router_loo");
    callAt(t2, j).args = { ...callAt(t2, j).args, sizesUsd: [999] };
    expect(findings(t2, p, "budget_compliance")).toMatch(/probe arguments differ from the plan/);
  });
});
