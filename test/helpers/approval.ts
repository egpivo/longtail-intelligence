/**
 * Test fixture for tests whose subject is NOT the approval boundary (journals, traces, receipts,
 * dedupe, evaluation) but which execute run_router_loo as a remote (http) principal.
 *
 * Since D32 such a call needs a server-side human approval. This fixture performs the real
 * protocol against the real HarnessGate: request_approval (gate.requestApproval) → the human's
 * decision through the same backend operation the browser channel uses (KvHumanBackend.decide,
 * after which the browser-layer checks are covered separately in test/harness*.test.ts) →
 * get_approval_status (one-time token) → run_router_loo with harness binding → atomic consume.
 * It never bypasses the gate and it is not available to production code.
 */
import { HarnessGate } from "../../src/harness/gate.ts";
import { MemoryKv } from "../../src/harness/contracts.ts";
import { KvHumanBackend } from "../../src/harness/humanApproval.ts";
import { POLICY } from "../../src/harness/policy.ts";
import type { Principal } from "../../src/mcp/capability.ts";
import { ResearchProvider, TOOL_SCHEMAS, type ToolResult } from "../../src/mcp/provider.ts";

export const TEST_HOST = "client:test-host";
export const TEST_ORIGIN = "https://approvals.test";

type Opts = ConstructorParameters<typeof ResearchProvider>[0];

export class ApprovingProvider extends ResearchProvider {
  readonly gateUnderTest: HarnessGate;
  readonly kv: MemoryKv;
  readonly human: KvHumanBackend;
  approvalsRun = 0;
  constructor(o: Omit<Opts, "gate">) {
    const kv = new MemoryKv();
    const gate = new HarnessGate({ kv, policy: POLICY, enabled: true });
    super({ ...o, gate });
    this.kv = kv;
    this.gateUnderTest = gate;
    this.human = new KvHumanBackend(kv, gate.approvals);
  }

  override async call(p: Principal, tool: string, rawArgs: unknown): Promise<ToolResult> {
    const pp: Principal = p.transport === "http" ? { ...p, host: p.host ?? TEST_HOST, origin: p.origin ?? TEST_ORIGIN } : p;
    const args = (rawArgs ?? {}) as Record<string, unknown>;
    if (tool !== "run_router_loo" || pp.transport !== "http" || args.harness !== undefined || !pp.capabilities.includes("longtail.routing_probe")) return super.call(pp, tool, rawArgs);
    const { traceId: _t, ...exec } = args;
    const parsed = TOOL_SCHEMAS.run_router_loo.safeParse(exec);
    if (!parsed.success) return super.call(pp, tool, rawArgs); // invalid args: the provider reports invalid_args
    const { harness: _h, traceId: _t2, ...normalized } = parsed.data;
    const gp = { id: pp.id, capabilities: pp.capabilities, host: pp.host!, origin: pp.origin! };
    const req = await this.gateUnderTest.requestApproval(gp, { tool: "run_router_loo", args: exec }, normalized, "test");
    if (!req.ok) throw new Error(`fixture: request_approval failed: ${req.code} ${req.error}`);
    const v = req.data as { requestId: string; workflowId: string; runId: string; toolCallId: string };
    const d = await this.human.decide(v.requestId, pp.id, "approve");
    if (!d.ok) throw new Error(`fixture: human decision failed: ${d.code}`);
    const st = await this.gateUnderTest.approvalStatus(gp, v.requestId);
    const token = st.ok ? (st.data as { approvalToken?: string }).approvalToken : undefined;
    if (!token) throw new Error("fixture: no approval token");
    this.approvalsRun++;
    return super.call(pp, tool, { ...args, harness: { workflowId: v.workflowId, runId: v.runId, toolCallId: v.toolCallId, approvalToken: token } });
  }
}
