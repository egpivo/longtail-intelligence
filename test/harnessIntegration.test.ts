/**
 * D32 integration: a SIMULATED host adapter drives the shared harness through the one remote MCP
 * backend (handleMcp + Auth0Verifier with a test-only issuer) and a simulated human uses the real
 * /approvals browser channel. This is not a Claude Code, Codex or Grok end-to-end test.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { redactTranscript, runGatedProbe, verifiedSuccess, type GatedRunOutcome, type HostToolResult } from "../src/harness/hostAdapter.ts";
import { HARNESS_EVENT_TYPES, RESERVED_EVENT_TYPES, parseTranscript, TRANSCRIPT_SCHEMA_VERSION, TranscriptError, type TranscriptEvent } from "../src/harness/transcript.ts";
import { EVIDENCE_SCHEMA_VERSION } from "../src/harness/evidence.ts";

import { APPROVAL_ENV, MCP_CLIENT, PROBE_ARGS, SimulatedHostAdapter, makeWorld, type World } from "./helpers/harnessWorld.ts";
import { McpResearchState, stateHumanBackend } from "../src/mcp/state.ts";
import { MemoryKv } from "../src/harness/contracts.ts";

const B_INPUT = { intentType: "B" as const, mint: PROBE_ARGS.mint, sizesUsd: [100] };

describe("D32 integration (simulated host adapter)", () => {
  it("I1. resolve → server approval via browser → gated probe → evidence → trace; workflow completes and the receipt backs the trace", async () => {
    const w = await makeWorld();
    const host = new SimulatedHostAdapter(w, await w.accessToken());
    const plan = (await host.invoke("resolve_capabilities", B_INPUT)) as { ok: true; data: { kind: string; resolutionId: string; steps: { stepId: string; args: Record<string, unknown>; approval: unknown }[] } };
    expect(plan.data.kind).toBe("plan");
    const s1 = plan.data.steps.find((s) => s.stepId === "s1")!;
    expect(s1.approval).not.toBeNull();
    const traceId = "trace_1a2b3c4d-0001";
    const out = await runGatedProbe(host, s1.args, async (url, description) => {
      host.present(`Open ${url} to approve: ${description}`);
      const id = url.split("/").pop()!;
      expect((await w.humanDecides(id)).status).toBe(200);
    }, { traceId });
    expect(out.status).toBe("executed");
    if (out.status !== "executed" || !out.result.ok) throw new Error("not executed");
    expect(w.workflowState({ runId: out.runId })).toBe("completed");
    const runId = out.result.runId!;
    expect((await host.invoke("get_research_evidence", { runId })).ok).toBe(true);
    const trace = await host.invoke("record_execution_trace", {
      traceId,
      resolverInput: B_INPUT,
      resolutionId: plan.data.resolutionId,
      runIds: [runId],
      steps: [{ stepId: "s1", tool: "run_router_loo", status: "ok", runId, callId: out.result.callId }, { stepId: "s2", tool: "inspect_route_composition", status: "skipped" }, { stepId: "s3", tool: "get_research_evidence", status: "ok", runId }],
      status: "completed",
    });
    expect(trace.ok).toBe(true);
    expect(host.presented[0]).toMatch(/Live router leave-one-out quote experiment/);
  });

  it("I2. host auto-approve cannot bypass approval: an auto-approving host calling the probe directly is refused", async () => {
    const w = await makeWorld();
    const host = new SimulatedHostAdapter(w, await w.accessToken(), { autoApprove: true });
    expect(host.autoApprove).toBe(true);
    const r = await host.invoke("run_router_loo", PROBE_ARGS);
    expect(r).toMatchObject({ ok: false, code: "approval_required" });
    // …and it cannot invent its own approval either: a request without a human decision yields no token
    const out = await runGatedProbe(host, PROBE_ARGS, async () => {});
    expect(out).toMatchObject({ status: "not_approved", approvalStatus: "PENDING" });
    expect(w.quoteAdapters).toHaveLength(0);
  });

  it("I3. host identity is server-derived from the verified azp, not from adapter-supplied identity", async () => {
    const w = await makeWorld();
    const host = new SimulatedHostAdapter(w, await w.accessToken());
    const r = (await host.invoke("request_approval", { tool: "run_router_loo", args: PROBE_ARGS })) as { ok: true; data: { host: string; approvalUrl: string } };
    expect(r.data.host).toBe(`client:${MCP_CLIENT}`);
    expect(r.data.approvalUrl).toMatch(/^https:\/\/radar\.test\/approvals\/apr_[0-9a-f]{32}$/);
    expect(host.identity().kind).toBe("simulated");
    // a client-supplied host field is not part of the contract
    expect((await host.invoke("request_approval", { tool: "run_router_loo", args: PROBE_ARGS, host: "client:spoofed" })).ok).toBe(false);
  });

  it("I4. transcripts: the token appears in the raw host transcript only; core redaction removes it before storage or evaluation", async () => {
    const w = await makeWorld();
    const host = new SimulatedHostAdapter(w, await w.accessToken());
    const out = await runGatedProbe(host, PROBE_ARGS, async (url) => void (await w.humanDecides(url.split("/").pop()!)));
    expect(out.status).toBe("executed");
    const raw = JSON.stringify(host.transcript);
    const tok = /lta_[A-Za-z0-9_-]{43}/.exec(raw)![0];
    const clean = redactTranscript(host.transcript);
    expect(JSON.stringify(clean)).not.toContain(tok);
    expect(JSON.stringify(clean)).toMatch(/\[redacted/);
    // the shared contract refuses the unredacted transcript and accepts the redacted one
    const doc = (events: TranscriptEvent[]) => ({ schemaVersion: TRANSCRIPT_SCHEMA_VERSION, host: "simulated", provenance: "simulated" as const, resolverInput: {}, events });
    expect(() => parseTranscript(doc(host.transcript))).toThrow(TranscriptError);
    expect(() => parseTranscript(doc(host.transcript))).toThrow(/unredacted credential/);
    expect(parseTranscript(doc(clean)).events).toHaveLength(clean.length);
    // a token pasted into a trace note is redacted by the server before storage
    const t = await host.invoke("record_execution_trace", { traceId: "trace_1a2b3c4d-0009", resolverInput: { intentType: "C", runId: "run_00000000-0000" }, resolutionId: "res_x", steps: [], status: "failed", unresolved: [`token ${tok}`] });
    expect(JSON.stringify(t)).not.toContain(tok);
  });


  it("I6. one shared transcript contract: the core emits harness events with fixed meaning, the server links evidence (longtail.evidence/v1)", async () => {
    const w = await makeWorld();
    const host = new SimulatedHostAdapter(w, await w.accessToken());
    const harness: TranscriptEvent[] = [];
    const out = await runGatedProbe(host, PROBE_ARGS, async (url) => void (await w.humanDecides(url.split("/").pop()!)), { record: (e) => harness.push(e), idempotencyKey: "retry-key-0001" });
    if (out.status !== "executed" || !out.result.ok) throw new Error("not executed");
    // harness events come from the core, in lifecycle order, and never carry the token
    expect(harness.map((e) => e.type)).toEqual(["approval_requested", "approval_presented", "approval_status", "token_issued", "execution_started", "execution_finished", "evidence_collected"]);
    for (const e of harness) expect(HARNESS_EVENT_TYPES).toContain(e.type);
    expect(JSON.stringify(harness)).not.toMatch(/lta_[A-Za-z0-9_-]{43}/);
    // the adapter produced only host-native events
    expect(new Set(host.transcript.map((e) => e.type))).toEqual(new Set(["call"]));
    // a full transcript (host-native + core events) validates against the one schema
    const t = parseTranscript({ schemaVersion: TRANSCRIPT_SCHEMA_VERSION, host: "simulated", provenance: "simulated", resolverInput: { intentType: "B" }, events: [...redactTranscript(host.transcript), ...harness] });
    expect(t.events.length).toBe(host.transcript.length + harness.length);
    // the client records the server's EvidenceRef exactly (same object as on the run record)
    const ev = harness.find((e) => e.type === "evidence_collected") as Extract<TranscriptEvent, { type: "evidence_collected" }>;
    expect(ev.evidence).toMatchObject({ schemaVersion: EVIDENCE_SCHEMA_VERSION, kind: "journal_run", journalRunId: out.result.runId, toolCallId: out.toolCallId, harnessRunId: out.runId, workflowId: out.workflowId });
    const run = w.gate.workflow.get("remote:auth0|alice", out.runId)!;
    expect(run.state).toBe("completed");
    expect(run.evidence).toEqual([ev.evidence]);
    // unversioned or foreign-version transcripts are refused
    expect(() => parseTranscript({ host: "simulated", provenance: "simulated", resolverInput: {}, events: [] })).toThrow(/schemaVersion/);
    expect(() => parseTranscript({ schemaVersion: "longtail.transcript/v0", host: "x", provenance: "fixture", resolverInput: {}, events: [] })).toThrow(/schemaVersion/);
    // a token_issued event cannot carry the token (strict schema), nor can an unknown event type pass
    expect(() => parseTranscript({ ...t, events: [{ type: "token_issued", requestId: "apr_" + "0".repeat(32), tokenExpiresAt: null, token: "[redacted]" }] })).toThrow(TranscriptError);
    expect(() => parseTranscript({ ...t, events: [{ type: "approve", requestId: "apr_" + "0".repeat(32) }] })).toThrow(TranscriptError);
  });

  it("I8. evidence is server-authoritative: with skewed clocks the client records the exact server EvidenceRef, and an exact retry returns the same one", async () => {
    const SERVER_NOW = Date.now(); // frozen server clock (fresh sign-in checks use real auth_time)
    const CLIENT_NOW = SERVER_NOW + 7 * 3600_000 + 123; // client clock 7 h ahead
    const w = await makeWorld({ now: () => SERVER_NOW });
    const host = new SimulatedHostAdapter(w, await w.accessToken());
    const harness: TranscriptEvent[] = [];
    const out = await runGatedProbe(host, PROBE_ARGS, async (url) => void (await w.humanDecides(url.split("/").pop()!)), { record: (e) => harness.push(e), now: () => CLIENT_NOW });
    if (out.status !== "executed" || !out.result.ok) throw new Error("not executed");
    const server = w.gate.workflow.get("remote:auth0|alice", out.runId)!.evidence![0]!;
    expect(server.recordedAt).toBe(new Date(SERVER_NOW).toISOString());
    // the tool result carries the server object; the client records that exact object
    expect(out.result.evidence).toEqual(server);
    const ev = harness.find((e) => e.type === "evidence_collected") as Extract<TranscriptEvent, { type: "evidence_collected" }>;
    expect(ev.evidence).toEqual(server);
    expect(ev.evidence.recordedAt).not.toBe(new Date(CLIENT_NOW).toISOString());
    expect(ev.at).toBe(new Date(CLIENT_NOW).toISOString()); // only the event time is the client's
    // journal and receipt references are preserved
    expect(ev.evidence.journalRunId).toBe(out.result.runId);
    expect(ev.evidence.receiptCallId).toBe(out.result.callId);
    expect(w.gate.approvals.get(server.requestId!, "remote:auth0|alice")!.status).toBe("CONSUMED");
    // no credential in evidence: exactly the contract fields, no token or token hash
    expect(Object.keys(ev.evidence).sort()).toEqual(["argsHash", "duplicateOf", "harnessRunId", "journalRunId", "kind", "receiptCallId", "recordedAt", "requestId", "schemaVersion", "tool", "toolCallId", "workflowId"]);
    const rec = w.gate.approvals.get(server.requestId!, "remote:auth0|alice")!;
    expect(JSON.stringify(ev.evidence)).not.toMatch(/lta_[A-Za-z0-9_-]{43}/);
    expect(JSON.stringify(ev.evidence)).not.toContain(rec.tokenHash!);
    // an exact retry (same token, same toolCallId) later returns the recorded result with the same EvidenceRef
    const probeCall = host.transcript.find((e) => e.type === "call" && e.tool === "run_router_loo") as Extract<TranscriptEvent, { type: "call" }>;
    const retry = await host.invoke("run_router_loo", probeCall.args);
    expect(retry.ok && retry.evidence).toEqual(server);
    // a forged or foreign evidence object in a result is never recorded as evidence
    const forged: TranscriptEvent[] = [];
    const fake = { ...host, invoke: async (t: string, a: unknown) => { const r = await host.invoke(t, a); return t === "run_router_loo" && r.ok ? { ...r, evidence: { ...server, toolCallId: "tc_00000000-0000-4000-8000-000000000000" } } : r; } } as unknown as SimulatedHostAdapter;
    await runGatedProbe(fake, { ...PROBE_ARGS, sizesUsd: [300] }, async (url) => void (await w.humanDecides(url.split("/").pop()!)), { record: (e) => forged.push(e) });
    expect(forged.some((e) => e.type === "evidence_collected")).toBe(false);
    expect(forged.at(-1)).toMatchObject({ type: "error", code: "internal" });
  });

  describe("I9. evidence integrity: the client verifies every binding field of the server's EvidenceRef", () => {
    /** Simulated host whose run_router_loo result is altered after the real server answered (a buggy or hostile relay). */
    class TamperingHost extends SimulatedHostAdapter {
      tamper: ((r: Extract<HostToolResult, { ok: true }>) => Extract<HostToolResult, { ok: true }>) | null = null;
      override async invoke(tool: string, args: unknown): Promise<HostToolResult> {
        const r = await super.invoke(tool, args);
        return tool === "run_router_loo" && r.ok && this.tamper ? this.tamper(structuredClone(r)) : r;
      }
    }
    type Ev = Record<string, unknown>;
    const withEv = (f: (e: Ev) => void) => (r: Extract<HostToolResult, { ok: true }>) => {
      f(r.evidence as Ev);
      return r;
    };
    let size = 1000;
    async function probe(w: World, host: TamperingHost, sink = true, args: Record<string, unknown> = { ...PROBE_ARGS, sizesUsd: [size++] }) {
      const events: TranscriptEvent[] = [];
      const out = await runGatedProbe(host, args, async (url) => void (await w.humanDecides(url.split("/").pop()!)), sink ? { record: (e) => events.push(e) } : {});
      return { out, events };
    }
    /** The execution succeeded and is reported as such; only the evidence failed verification. */
    function expectIntegrityFailure(out: GatedRunOutcome, events: TranscriptEvent[], status: "missing" | "invalid", reason: RegExp) {
      if (out.status !== "executed") throw new Error(`expected executed, got ${out.status}`);
      expect(out.result.ok).toBe(true); // execution success is not misrepresented
      expect(out.evidence).toMatchObject({ status, reason: expect.stringMatching(reason) });
      expect(verifiedSuccess(out)).toBe(false);
      expect(events.some((e) => e.type === "evidence_collected")).toBe(false);
      expect(events.find((e) => e.type === "execution_finished")).toMatchObject({ ok: true });
      expect(events.filter((e) => e.type === "error")).toEqual([expect.objectContaining({ code: "internal", tool: "run_router_loo", message: expect.stringMatching(/^evidence integrity .*executed successfully/) })]);
    }
    let w: World;
    let host: TamperingHost;
    beforeEach(async () => {
      w = await makeWorld();
      host = new TamperingHost(w, await w.accessToken());
    });

    it("valid evidence is verified and recorded exactly, including a genuine duplicateOf", async () => {
      const args = { ...PROBE_ARGS, sizesUsd: [777] };
      const a = await probe(w, host, true, args);
      if (a.out.status !== "executed") throw new Error("not executed");
      expect(a.out.evidence.status).toBe("verified");
      expect(verifiedSuccess(a.out)).toBe(true);
      expect(a.events.filter((e) => e.type === "error")).toEqual([]);
      expect(a.events.find((e) => e.type === "evidence_collected")).toMatchObject({ evidence: a.out.result.ok ? a.out.result.evidence : null });
      // same args again → the provider's dedupe returns the earlier run with duplicateOf; evidence agrees
      const b = await probe(w, host, true, args);
      if (b.out.status !== "executed" || !b.out.result.ok) throw new Error("not executed");
      expect(b.out.result.duplicateOf).toBeDefined();
      expect(b.out.evidence).toMatchObject({ status: "verified", ref: { duplicateOf: b.out.result.duplicateOf } });
    });

    it("missing evidence", async () => {
      host.tamper = (r) => {
        delete r.evidence;
        return r;
      };
      const { out, events } = await probe(w, host);
      expectIntegrityFailure(out, events, "missing", /no evidence reference/);
    });

    it("malformed evidence and a foreign schema version", async () => {
      host.tamper = withEv((e) => void (e.extra = "x"));
      let r = await probe(w, host);
      expectIntegrityFailure(r.out, r.events, "invalid", /malformed/);
      host.tamper = withEv((e) => void (e.schemaVersion = "longtail.evidence/v0"));
      r = await probe(w, host);
      expectIntegrityFailure(r.out, r.events, "invalid", /schemaVersion/);
    });

    const cases: [string, (e: Ev, r: Extract<HostToolResult, { ok: true }>) => void, RegExp][] = [
      ["wrong argsHash", (e) => void (e.argsHash = `sha256:${"1".repeat(64)}`), /argsHash/],
      ["wrong tool", (e) => void (e.tool = "discover_tokens"), /\btool\b/],
      ["wrong receiptCallId", (e) => void (e.receiptCallId = "call_00000000-0000-4000-8000-000000000999"), /receiptCallId/],
      ["receiptCallId null while the result has a receipt", (e) => void (e.receiptCallId = null), /receiptCallId/],
      ["wrong duplicateOf (set while the result has none)", (e) => void (e.duplicateOf = "run_00000000-0000-4000-8000-000000000999"), /duplicateOf/],
      ["duplicateOf null while the result reports one", (_e, r) => void (r.duplicateOf = "run_00000000-0000-4000-8000-000000000998"), /duplicateOf/],
      ["wrong journalRunId", (e) => void (e.journalRunId = "run_00000000-0000-4000-8000-000000000997"), /journalRunId/],
      ["wrong requestId", (e) => void (e.requestId = `apr_${"f".repeat(32)}`), /requestId/],
      ["wrong workflowId", (e) => void (e.workflowId = "wf_00000000-0000-4000-8000-000000000999"), /workflowId/],
      ["wrong harnessRunId", (e) => void (e.harnessRunId = "hrun_00000000-0000-4000-8000-000000000999"), /harnessRunId/],
      ["wrong toolCallId", (e) => void (e.toolCallId = "tc_00000000-0000-4000-8000-000000000999"), /toolCallId/],
    ];
    for (const [name, mutate, reason] of cases)
      it(`${name}: ids alone are not enough, the reference is refused`, async () => {
        host.tamper = (r) => {
          mutate(r.evidence as Ev, r);
          return r;
        };
        const { out, events } = await probe(w, host);
        expectIntegrityFailure(out, events, "invalid", reason);
      });

    it("the evidence-integrity failure is observable in the outcome without a transcript sink", async () => {
      host.tamper = withEv((e) => void (e.argsHash = `sha256:${"2".repeat(64)}`));
      const { out } = await probe(w, host, false);
      if (out.status !== "executed") throw new Error("not executed");
      expect(out.result.ok).toBe(true);
      expect(out.evidence).toMatchObject({ status: "invalid", reason: expect.stringMatching(/argsHash/) });
      expect(verifiedSuccess(out)).toBe(false);
    });

    it("a real execution failure stays an execution failure, with evidence not_applicable", async () => {
      const x = await makeWorld();
      const h = new TamperingHost(x, await x.accessToken());
      // a tool error after approval: break the upstream token lookup for this world
      // (replace this world's own deps.cg object; the shared fixture is not mutated)
      (x.provider as unknown as { deps: { cg: unknown } }).deps.cg = {
        token: async () => {
          throw new Error("upstream down");
        },
      };
      const events: TranscriptEvent[] = [];
      const out = await runGatedProbe(h, PROBE_ARGS, async (url) => void (await x.humanDecides(url.split("/").pop()!)), { record: (e) => events.push(e) });
      if (out.status !== "executed") throw new Error("not executed");
      expect(out.result.ok).toBe(false);
      expect(out.evidence).toEqual({ status: "not_applicable" });
      expect(events.find((e) => e.type === "execution_finished")).toMatchObject({ ok: false });
      expect(events.some((e) => e.type === "error" && /evidence integrity/.test(e.message))).toBe(false);
    });
  });

  it("I7. server-side facts are reserved, not recorded: policy_decision, workflow_transition and workflow_recovered are refused in v1", async () => {
    // the client core never emits them (it cannot observe them) …
    for (const r of RESERVED_EVENT_TYPES) expect(HARNESS_EVENT_TYPES as readonly string[]).not.toContain(r);
    const w = await makeWorld();
    const host = new SimulatedHostAdapter(w, await w.accessToken());
    const harness: TranscriptEvent[] = [];
    await runGatedProbe(host, PROBE_ARGS, async (url) => void (await w.humanDecides(url.split("/").pop()!)), { record: (e) => harness.push(e) });
    const rejected: TranscriptEvent[] = [];
    await runGatedProbe(host, { ...PROBE_ARGS, sizesUsd: [200] }, async (url) => void (await w.humanDecides(url.split("/").pop()!, "reject")), { record: (e) => rejected.push(e) });
    for (const e of [...harness, ...rejected]) expect(RESERVED_EVENT_TYPES as readonly string[]).not.toContain(e.type);
    // … and no transcript can claim them, even well-formed
    const base = { schemaVersion: TRANSCRIPT_SCHEMA_VERSION, host: "simulated", provenance: "simulated" as const, resolverInput: {} };
    const fabricated = [
      { type: "policy_decision", tool: "run_router_loo", decision: "allow" },
      { type: "workflow_transition", runId: "hrun_00000000-0000-4000-8000-000000000001", from: "waiting_approval", to: "executing" },
      { type: "workflow_recovered", runId: "hrun_00000000-0000-4000-8000-000000000001", reason: "interrupted" },
    ];
    for (const e of fabricated) expect(() => parseTranscript({ ...base, events: [e] })).toThrow(/reserved event type/);
    // the authoritative record stays server-side
    const run = [...w.kv.list({ prefix: "h:run:" })].map(([, r]) => r as { state: string; history: unknown[] });
    expect(run.map((r) => r.state).sort()).toEqual(["completed", "rejected"]);
    expect(run.every((r) => r.history.length > 0)).toBe(true);
  });
});

describe("D32 Durable Object wiring (McpResearchState, in-memory KV, no network)", () => {
  const doCall = (s: McpResearchState, body: unknown) => s.fetch(new Request("https://mcp-state.internal/call", { method: "POST", body: JSON.stringify(body) }));
  const principal = { id: "remote:auth0|alice", capabilities: ["longtail.read", "longtail.routing_probe"], host: `client:${MCP_CLIENT}` };

  it("I5. with the approval channel configured, the DO issues requests and serves the human backend; unconfigured, it fails closed", async () => {
    const on = new McpResearchState({ storage: { kv: new MemoryKv() } }, { COINGECKO_API_KEY: "test-only", ...APPROVAL_ENV });
    const r = (await (await doCall(on, { principal, origin: "https://radar.test", tool: "request_approval", args: { tool: "run_router_loo", args: PROBE_ARGS } })).json()) as { ok: boolean; data: { requestId: string; approvalUrl: string } };
    expect(r.ok).toBe(true);
    expect(r.data.approvalUrl).toBe(`https://radar.test/approvals/${r.data.requestId}`);
    const ns = { idFromName: () => "id", get: () => ({ fetch: (u: string, init?: RequestInit) => on.fetch(new Request(u, init)) }) };
    const backend = stateHumanBackend(ns);
    expect((await backend.view(r.data.requestId, "remote:auth0|alice"))!.status).toBe("PENDING");
    expect(await backend.view(r.data.requestId, "remote:auth0|mallory")).toBeNull();
    const d = await backend.decide(r.data.requestId, "remote:auth0|alice", "approve");
    expect(d.ok).toBe(true);
    // a spoofed host or non-https origin in the internal call is dropped → no host → unavailable
    const spoof = (await (await doCall(on, { principal: { ...principal, host: "claude-code" }, origin: "https://radar.test", tool: "request_approval", args: { tool: "run_router_loo", args: PROBE_ARGS } })).json()) as { code: string };
    expect(spoof.code).toBe("approval_unavailable");
    const off = new McpResearchState({ storage: { kv: new MemoryKv() } }, { COINGECKO_API_KEY: "test-only" });
    const o = (await (await doCall(off, { principal, origin: "https://radar.test", tool: "run_router_loo", args: PROBE_ARGS })).json()) as { code: string };
    expect(o.code).toBe("approval_unavailable");
  });
});
