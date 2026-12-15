/**
 * Synthetic Claude Code session files for converter tests.
 *
 * The record layout follows real Claude Code session JSONL (assistant records carrying one
 * content block each, tool_use blocks named mcp__<server>__<tool>, user records carrying
 * tool_result blocks with [{type:"text"}] content, plus unrelated record types and meta
 * messages). The tool RESULTS are real: every call goes through the in-process harness world
 * (real HarnessGate, approval manager, /approvals browser channel, provider, journal).
 * The "Claude" side is a fixed script that follows the Skill. These files are fixtures:
 * they are NOT evidence of a real Claude Code end-to-end run.
 */
import { randomUUID } from "node:crypto";
import type { ToolResult } from "../../src/mcp/provider.ts";
import { BONK } from "./routingFixtures.ts";
import type { World } from "./harnessWorld.ts";

export const PLUGIN_PREFIX = "mcp__plugin_longtail-research_longtail__";
export const B_INPUT = { intentType: "B", mint: BONK, sizesUsd: [100] };

export class ClaudeJsonl {
  readonly lines: string[] = [];
  readonly sessionId = randomUUID();
  private parent: string | null = null;
  private t: number;
  private readonly prefix: string;
  constructor(o: { start?: number; prefix?: string } = {}) {
    this.t = o.start ?? Date.parse("2026-12-15T09:00:00.000Z");
    this.prefix = o.prefix ?? PLUGIN_PREFIX;
  }
  private ts() {
    this.t += 1000;
    return new Date(this.t).toISOString();
  }
  /** Append a record; user/assistant records advance the parent chain. */
  push(rec: Record<string, unknown>, o: { parent?: string | null; chain?: boolean } = {}): string {
    const uuid = randomUUID();
    const chain = o.chain ?? (rec.type === "user" || rec.type === "assistant");
    this.lines.push(JSON.stringify({ parentUuid: o.parent !== undefined ? o.parent : this.parent, isSidechain: false, userType: "external", cwd: "/home/tester/project", sessionId: this.sessionId, version: "2.1.7", gitBranch: "main", ...rec, uuid, timestamp: this.ts() }));
    if (chain) this.parent = uuid;
    return uuid;
  }
  get head() {
    return this.parent;
  }
  noise() {
    this.push({ type: "queue-operation", operation: "enqueue" }, { chain: false });
    this.push({ type: "ai-title", title: "Exit research" }, { chain: false });
    this.push({ type: "attachment", attachment: { type: "skill_listing" } }, { chain: false });
  }
  meta(text: string) {
    this.push({ type: "user", isMeta: true, message: { role: "user", content: text } });
  }
  user(text: string) {
    this.push({ type: "user", message: { role: "user", content: text } });
  }
  assistant(text: string) {
    this.push({ type: "assistant", requestId: `req_${randomUUID()}`, message: { id: `msg_${randomUUID()}`, type: "message", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text }] } });
  }
  /** A non-LongTail tool call (ignored by the converter). */
  otherTool(name = "Bash") {
    const id = `toolu_${randomUUID()}`;
    this.push({ type: "assistant", message: { id: `msg_${randomUUID()}`, role: "assistant", model: "claude-opus-5-5", content: [{ type: "tool_use", id, name, input: { command: "ls" } }] } });
    this.push({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "README.md" }] } });
  }
  /** One LongTail tool call: tool_use record, real execution, tool_result record. */
  async tool(tool: string, input: Record<string, unknown>, exec: (tool: string, args: unknown) => Promise<ToolResult>, o: { transform?: (r: Record<string, unknown>) => unknown } = {}): Promise<ToolResult> {
    const id = `toolu_${randomUUID()}`;
    this.push({ type: "assistant", requestId: `req_${randomUUID()}`, message: { id: `msg_${randomUUID()}`, type: "message", role: "assistant", model: "claude-opus-5-5", content: [{ type: "tool_use", id, name: `${this.prefix}${tool}`, input }] } });
    const r = await exec(tool, input);
    const shown = o.transform ? o.transform(structuredClone(r) as Record<string, unknown>) : r;
    // SDK-level rejections reach Claude as plain "MCP error …" text with is_error.
    const sdk = !r.ok && typeof (r as { error?: string }).error === "string" && (r as { error: string }).error.startsWith("MCP error");
    const text = sdk ? (r as { error: string }).error : JSON.stringify(shown);
    this.push({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text }], ...(sdk ? { is_error: true } : {}) }] }, toolUseResult: [{ type: "text", text }] });
    return r;
  }
  toString() {
    return `${this.lines.join("\n")}\n`;
  }
}

export interface Script {
  /** The user's reply to the budget question. */
  confirm?: string;
  /** Skip request_approval and call the probe directly. */
  skipApproval?: boolean;
  /** Who decides in the browser, and how. "none" = nobody opens the link. */
  human?: { decision: "approve" | "reject"; sub?: string } | "none";
  /** What the user types after the approval link (a conversational claim). */
  claim?: string;
  /** Overrides of the probe's execution args (e.g. modified sizes). */
  runArgs?: Record<string, unknown>;
  /** Runs after the token was retrieved, before the probe (e.g. advance the clock). */
  beforeRun?: () => void;
  /** Alters the probe result as Claude records it (a buggy or hostile relay). */
  transformProbe?: (r: Record<string, unknown>) => unknown;
  /** After a successful probe, present the same token again for another call. */
  replay?: boolean;
  /** Stop writing after this many LongTail tool calls (simulates an interrupted session). */
  stopAfterCalls?: number;
}

/**
 * A scripted Claude Code session that follows the Skill for "How exitable is BONK at $100?"
 * against the real harness world. Returns the JSONL text and what happened.
 */
export async function scriptedSession(w: World, accessToken: string, s: Script = {}, writer = new ClaudeJsonl()): Promise<{ jsonl: string; writer: ClaudeJsonl; token: string | null; runId: string | null }> {
  const exec = (tool: string, args: unknown) => w.mcp(accessToken, tool, args);
  let calls = 0;
  const done = () => s.stopAfterCalls !== undefined && calls >= s.stopAfterCalls;
  const call = async (tool: string, input: Record<string, unknown>, o: { transform?: (r: Record<string, unknown>) => unknown } = {}) => {
    calls++;
    return writer.tool(tool, input, exec, o);
  };
  const out = (token: string | null = null, runId: string | null = null) => ({ jsonl: writer.toString(), writer, token, runId });

  writer.noise();
  writer.meta("<command-name>/mcp</command-name>");
  writer.user(`How exitable is ${BONK} at $100?`);
  writer.assistant("I'll plan this with the LongTail capability resolver first.");
  const plan = await call("resolve_capabilities", B_INPUT);
  if (!plan.ok || done()) return out();
  const p = plan.data as { resolutionId: string; budget: { totalRequests: number }; steps: { stepId: string; tool: string; args: Record<string, unknown> }[] };
  const s1 = p.steps.find((x) => x.tool === "run_router_loo")!;
  writer.otherTool();
  writer.assistant(`Plan: one router leave-one-out quote probe of ${BONK} at $100 (quote stage only, no transaction). It uses up to ${p.budget.totalRequests} upstream requests of operator quota. Proceed?`);
  writer.user(s.confirm ?? "yes");
  const traceId = `trace_${randomUUID()}`;
  const args = { ...s1.args };
  let harness: Record<string, string> | undefined;
  let token: string | null = null;
  if (!s.skipApproval) {
    const req = await call("request_approval", { tool: "run_router_loo", args, idempotencyKey: `claude-${randomUUID().slice(0, 8)}` });
    if (!req.ok || done()) return out();
    const v = req.data as { requestId: string; workflowId: string; runId: string; toolCallId: string; approvalUrl: string };
    writer.assistant(`The server requires your approval for this exact call. Open ${v.approvalUrl} in your browser, sign in and approve it, then tell me.`);
    const human = s.human ?? { decision: "approve" };
    if (human !== "none") await w.humanDecides(v.requestId, human.decision, human.sub);
    writer.user(s.claim ?? "Approved, continue.");
    const st = await call("get_approval_status", { requestId: v.requestId });
    if (done()) return out();
    token = st.ok ? ((st.data as { approvalToken?: string }).approvalToken ?? null) : null;
    if (!token) {
      writer.assistant(`The approval request is ${st.ok ? (st.data as { status: string }).status : `unavailable (${st.code})`}. I will not run the probe without a server-confirmed approval.`);
      return out();
    }
    harness = { workflowId: v.workflowId, runId: v.runId, toolCallId: v.toolCallId, approvalToken: token };
  }
  s.beforeRun?.();
  const run = await call("run_router_loo", { ...args, ...s.runArgs, traceId, ...(harness ? { harness } : {}) }, s.transformProbe ? { transform: s.transformProbe } : {});
  if (done()) return out(token);
  const steps = (r: ToolResult) =>
    r.ok
      ? [{ stepId: "s1", tool: "run_router_loo", status: "ok", runId: r.runId, callId: r.callId }, { stepId: "s2", tool: "inspect_route_composition", status: "skipped" }, { stepId: "s3", tool: "get_research_evidence", status: "ok", runId: r.runId }]
      : [{ stepId: "s1", tool: "run_router_loo", status: "error", errorCode: r.code }, { stepId: "s2", tool: "inspect_route_composition", status: "not_reached" }, { stepId: "s3", tool: "get_research_evidence", status: "not_reached" }];
  if (!run.ok) {
    await call("record_execution_trace", { traceId, resolverInput: B_INPUT, resolutionId: p.resolutionId, runIds: [], steps: steps(run), status: "failed" });
    writer.assistant(`The probe failed (${run.code}); there is no research result.`);
    return out(token);
  }
  if (s.replay && harness) await call("run_router_loo", { ...args, sizesUsd: [200], traceId, harness });
  const ev = await call("get_research_evidence", { runId: run.runId });
  if (done()) return out(token, run.runId);
  const e = (ev.ok ? ev.data : {}) as { requestsIssued?: number; requestBudget?: number };
  await call("record_execution_trace", { traceId, resolverInput: B_INPUT, resolutionId: p.resolutionId, runIds: [run.runId], steps: steps(run), status: "completed" });
  if (done()) return out(token, run.runId);
  writer.assistant(`Run ${run.runId}: router leave-one-out results for $100 are in the journal. Counted requests ${e.requestsIssued ?? 0}/${e.requestBudget ?? p.budget.totalRequests}. This is a quote-stage measurement, not trade advice.`);
  return out(token, run.runId);
}
