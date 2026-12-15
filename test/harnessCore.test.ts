/** D32 unit tests: contracts, workflow state machine, policy derivation, approval manager. */
import { describe, expect, it } from "vitest";
import { APPROVAL_TOKEN_RE, ApprovalRecordSchema, argsHash, canonicalArgs, HARNESS_ERROR_CODES, HARNESS_SCHEMA_VERSION, hostFromClientId, MemoryKv, newApprovalToken, newHarnessRunId, newToolCallId, newWorkflowId, publicView, tokenHash } from "../src/harness/contracts.ts";
import { APPROVAL_TTL_MS, ApprovalManager, freshToken, MAX_PENDING_PER_PRINCIPAL, TOKEN_TTL_MS } from "../src/harness/approval.ts";
import { POLICY, PolicyEngine } from "../src/harness/policy.ts";
import { canTransition, RUN_STATES, TERMINAL, TRANSITIONS, WorkflowEngine } from "../src/harness/workflow.ts";
import { redactText } from "../src/mcp/traces.ts";
import { ERROR_CODES } from "../src/mcp/traces.ts";
import { REGISTRY_INDEX } from "../src/cordis/registry.ts";

const P = "remote:auth0|alice";
const HOST = "client:abcDEF123";
const CAPS = ["longtail.read", "longtail.routing_probe"];

describe("contracts", () => {
  it("ids are unique, prefixed and schema-valid; tokens are 256-bit opaque", () => {
    const ids = new Set(Array.from({ length: 200 }, () => newToolCallId()));
    expect(ids.size).toBe(200);
    expect(newWorkflowId()).toMatch(/^wf_/);
    expect(newHarnessRunId()).toMatch(/^hrun_/);
    const t = newApprovalToken();
    expect(t).toMatch(APPROVAL_TOKEN_RE);
    expect(atob(t.slice(4).replace(/-/g, "+").replace(/_/g, "/") + "=").length).toBe(32);
    expect(new Set(Array.from({ length: 100 }, newApprovalToken)).size).toBe(100);
  });

  it("canonical args are deterministic and exclude binding fields; the hash binds the tool", async () => {
    const a = { sizesUsd: [100], mint: "M", harness: { x: 1 }, traceId: "trace_1" };
    const b = { mint: "M", sizesUsd: [100] };
    expect(canonicalArgs(a)).toBe(canonicalArgs(b));
    expect(canonicalArgs(b)).toBe('{"mint":"M","sizesUsd":[100]}');
    expect(await argsHash("run_router_loo", a)).toBe(await argsHash("run_router_loo", b));
    expect(await argsHash("run_router_loo", b)).not.toBe(await argsHash("discover_tokens", b));
    expect(await argsHash("run_router_loo", b)).not.toBe(await argsHash("run_router_loo", { ...b, sizesUsd: [200] }));
  });

  it("host identity comes only from a well-formed verified client id", () => {
    expect(hostFromClientId("ZjR3NH1gLbp0Czf7VAjZvz80EqL8ViX8")).toBe("client:ZjR3NH1gLbp0Czf7VAjZvz80EqL8ViX8");
    for (const bad of [undefined, null, "", "a b", "x".repeat(200), "claude-code\n"]) expect(hostFromClientId(bad)).toBeNull();
  });

  it("error codes are stable and exported through the tool error envelope", () => {
    for (const c of HARNESS_ERROR_CODES) expect(ERROR_CODES).toContain(c);
  });

  it("approval tokens are redacted from free text", () => {
    const t = newApprovalToken();
    expect(redactText(`use ${t} now`)).toBe("use [redacted-approval-token] now");
  });
});

describe("workflow state machine", () => {
  it("allows exactly the documented transitions; terminal states have none", () => {
    expect(TRANSITIONS.created).toEqual(["running", "cancelled", "blocked"]);
    for (const s of TERMINAL) expect(TRANSITIONS[s]).toEqual([]);
    expect(canTransition("waiting_approval", "executing")).toBe(true);
    expect(canTransition("created", "executing")).toBe(false);
    expect(canTransition("completed", "running")).toBe(false);
    expect(RUN_STATES).toHaveLength(10);
  });

  it("rejects illegal transitions, isolates principals, and recovers interrupted runs without re-executing", () => {
    let t = 1_000_000;
    const kv = new MemoryKv();
    const wf = new WorkflowEngine(kv, () => t);
    const r = wf.start(P, HOST);
    expect(() => wf.transition(P, r.runId, "executing")).toThrow(/illegal transition created → executing/);
    wf.transition(P, r.runId, "running");
    wf.transition(P, r.runId, "waiting_approval");
    wf.transition(P, r.runId, "executing");
    expect(wf.get("remote:auth0|bob", r.runId)).toBeNull();
    expect(wf.recoverInterrupted(60_000)).toEqual([]);
    t += 120_000;
    expect(wf.recoverInterrupted(60_000)).toEqual([r.runId]);
    const after = wf.get(P, r.runId)!;
    expect(after.state).toBe("failed");
    expect(after.history.at(-1)).toMatchObject({ from: "executing", to: "failed", reason: "interrupted" });
    expect(() => wf.newToolCall(P, r.runId)).toThrow(/failed/);
  });
});

describe("policy engine", () => {
  it("is derived from the registry: run_router_loo per_call, every other tool allow; version embeds the index hash", () => {
    expect(POLICY.version).toBe(`longtail.policy/v1@${REGISTRY_INDEX.indexHash}`);
    expect(POLICY.evaluate("run_router_loo", CAPS).decision).toBe("require_approval");
    for (const t of ["discover_tokens", "get_research_evidence", "inspect_route_composition", "resolve_capabilities", "record_execution_trace", "request_approval", "get_approval_status"]) expect(POLICY.evaluate(t, CAPS).decision).toBe("allow");
  });

  it("a duplicate or scope-less manifest makes the whole policy unavailable (fail closed)", () => {
    const idx = structuredClone(REGISTRY_INDEX);
    idx.capabilities["longtail.discover_tokens"]!.manifest.permissions.scopes = [];
    expect(new PolicyEngine(idx).evaluate("run_router_loo", CAPS)).toMatchObject({ decision: "deny", reason: /policy unavailable/ });
  });
});

describe("approval manager", () => {
  const binding = () => ({ workflowId: newWorkflowId(), runId: newHarnessRunId(), toolCallId: newToolCallId() });
  const mk = (now = () => Date.now()) => new ApprovalManager(new MemoryKv(), POLICY, now);
  const req = async (m: ApprovalManager, b = binding(), args: Record<string, unknown> = { mint: "M", sizesUsd: [100] }) =>
    m.request({ principalId: P, host: HOST, binding: b, tool: "run_router_loo", canonicalArgs: canonicalArgs(args), argsHash: await argsHash("run_router_loo", args), description: "d", capabilities: CAPS });

  it("REQUESTED → PENDING → HUMAN_APPROVED → TOKEN_ISSUED → CONSUMED, with an audit trail and a schema-valid record", async () => {
    const m = mk();
    const r = await req(m);
    expect(r.status).toBe("PENDING");
    expect(r.schemaVersion).toBe(HARNESS_SCHEMA_VERSION);
    expect(r.policyVersion).toBe(POLICY.version);
    m.decide(r.requestId, P, "approve");
    const f = await freshToken();
    const { token, record } = m.retrieveToken(r.requestId, P, HOST, f);
    expect(token).toBe(f.token);
    expect(record.tokenHash).toBe(await tokenHash(f.token));
    const out = m.consume(f.hash, { principalId: P, host: HOST, binding: { workflowId: r.workflowId, runId: r.runId, toolCallId: r.toolCallId }, tool: "run_router_loo", argsHash: r.argsHash, capabilities: CAPS });
    expect(out.kind).toBe("execute");
    m.finish(r.requestId, true, { ok: true });
    const done = m.get(r.requestId, P)!;
    expect(ApprovalRecordSchema.parse(done).events.map((e) => e.status)).toEqual(["REQUESTED", "PENDING", "HUMAN_APPROVED", "TOKEN_ISSUED", "CONSUMED"]);
    expect(Object.keys(publicView(done))).not.toContain("tokenHash");
    expect(Object.keys(publicView(done))).not.toContain("tokenJti");
  });

  it("the same toolCallId is idempotent for the same call and a conflict for a different one", async () => {
    const m = mk();
    const b = binding();
    const r1 = await req(m, b);
    expect((await req(m, b)).requestId).toBe(r1.requestId);
    await expect(req(m, b, { mint: "M", sizesUsd: [200] })).rejects.toThrow(/already has a different approval request/);
  });

  it("decisions are single and only from PENDING; non-gated tools cannot be requested; open requests are capped", async () => {
    const m = mk();
    const r = await req(m);
    m.decide(r.requestId, P, "reject");
    expect(() => m.decide(r.requestId, P, "approve")).toThrow(/REJECTED/);
    expect(() => m.request({ principalId: P, host: HOST, binding: binding(), tool: "discover_tokens", canonicalArgs: "{}", argsHash: "sha256:" + "0".repeat(64), description: "d", capabilities: CAPS })).toThrow(/does not require approval/);
    for (let i = 0; i < MAX_PENDING_PER_PRINCIPAL; i++) await req(m);
    await expect(req(m)).rejects.toThrow(/at most 5 open approval requests/);
  });

  describe("active-request limit (MAX_PENDING_PER_PRINCIPAL)", () => {
    const approveAndIssue = async (m: ApprovalManager, id: string) => {
      m.decide(id, P, "approve");
      const f = await freshToken();
      m.retrieveToken(id, P, HOST, f);
      return f.hash;
    };
    const LIMIT_RE = /at most 5 open approval requests/;

    it("five active requests, including TOKEN_ISSUED, reach the limit; a sixth is rejected", async () => {
      const m = mk();
      const rs = [];
      for (let i = 0; i < MAX_PENDING_PER_PRINCIPAL; i++) rs.push(await req(m));
      m.decide(rs[0]!.requestId, P, "approve"); // HUMAN_APPROVED
      await approveAndIssue(m, rs[1]!.requestId); // TOKEN_ISSUED
      await approveAndIssue(m, rs[2]!.requestId); // TOKEN_ISSUED
      expect(rs.map((r) => m.get(r.requestId, P)!.status).sort()).toEqual(["HUMAN_APPROVED", "PENDING", "PENDING", "TOKEN_ISSUED", "TOKEN_ISSUED"]);
      await expect(req(m)).rejects.toThrow(LIMIT_RE);
      // another principal is not affected
      expect(m.request({ principalId: "remote:auth0|bob", host: HOST, binding: binding(), tool: "run_router_loo", canonicalArgs: "{}", argsHash: rs[0]!.argsHash, description: "d", capabilities: CAPS }).status).toBe("PENDING");
    });

    it("TOKEN_ISSUED alone counts: five issued-but-unused tokens block a sixth request", async () => {
      const m = mk();
      for (let i = 0; i < MAX_PENDING_PER_PRINCIPAL; i++) await approveAndIssue(m, (await req(m)).requestId);
      await expect(req(m)).rejects.toThrow(LIMIT_RE);
    });

    it("consumed, rejected, revoked and expired requests do not count", async () => {
      let t = Date.now();
      const m = mk(() => t);
      // CONSUMED
      const args = { mint: "M", sizesUsd: [100] };
      const c = await req(m);
      const hash = await approveAndIssue(m, c.requestId);
      expect(m.consume(hash, { principalId: P, host: HOST, binding: { workflowId: c.workflowId, runId: c.runId, toolCallId: c.toolCallId }, tool: "run_router_loo", argsHash: await argsHash("run_router_loo", args), capabilities: CAPS }).kind).toBe("execute");
      // REJECTED
      m.decide((await req(m)).requestId, P, "reject");
      // REVOKED (from TOKEN_ISSUED)
      const rv = await req(m);
      await approveAndIssue(m, rv.requestId);
      m.revoke(rv.requestId, P);
      // EXPIRED (from PENDING)
      const ex = await req(m);
      t += APPROVAL_TTL_MS + 1;
      expect(m.get(ex.requestId, P)!.status).toBe("EXPIRED");
      expect([c, rv, ex].map((r) => m.get(r.requestId, P)!.status)).toEqual(["CONSUMED", "REVOKED", "EXPIRED"]);
      // none of the four closed requests count: the full limit is still available
      for (let i = 0; i < MAX_PENDING_PER_PRINCIPAL; i++) await req(m);
      await expect(req(m)).rejects.toThrow(LIMIT_RE);
    });

    it("an expired TOKEN_ISSUED request does not block a new request, and is recorded as EXPIRED", async () => {
      let t = Date.now();
      const m = mk(() => t);
      const rs = [];
      for (let i = 0; i < MAX_PENDING_PER_PRINCIPAL; i++) rs.push(await req(m));
      await approveAndIssue(m, rs[0]!.requestId);
      await expect(req(m)).rejects.toThrow(LIMIT_RE);
      // only the token expires: advance past tokenExpiresAt, but keep the other requests unexpired
      t += TOKEN_TTL_MS + 1;
      expect(TOKEN_TTL_MS + 1).toBeLessThan(APPROVAL_TTL_MS);
      const sixth = await req(m);
      expect(sixth.status).toBe("PENDING");
      expect(m.get(rs[0]!.requestId, P)!.status).toBe("EXPIRED");
      for (const r of rs.slice(1)) expect(m.get(r.requestId, P)!.status).toBe("PENDING");
      await expect(req(m)).rejects.toThrow(LIMIT_RE);
    });

    it("the limit does not change idempotent semantics: the same toolCallId returns the existing request even at the limit", async () => {
      const m = mk();
      const b = binding();
      const first = await req(m, b);
      for (let i = 1; i < MAX_PENDING_PER_PRINCIPAL; i++) await req(m);
      expect((await req(m, b)).requestId).toBe(first.requestId);
      await expect(req(m)).rejects.toThrow(LIMIT_RE);
    });
  });
});
