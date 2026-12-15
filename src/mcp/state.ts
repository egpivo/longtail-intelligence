/**
 * McpResearchState: the single Durable Object instance that executes remote MCP tool calls
 * (D28). One named instance (MCP_STATE_NAME) holds the limiter events and the evidence
 * journal in its SQLite KV, so budgets, rate limits, concurrency and dedupe are shared by
 * every Worker isolate. The Worker has already verified the caller; this object accepts
 * only internal calls through its binding (it has no public route) and re-validates the
 * principal shape and capabilities fail-closed before calling the shared ResearchProvider.
 * Execution traces (D29) live in the same DO KV under a separate `t:` namespace.
 */
import { JupiterV2QuoteAdapter } from "../routing/adapter.ts";
import { CoinGeckoClient } from "../sources/coingecko.ts";
import { parseCapabilities, type Principal } from "./capability.ts";
import { KvJournal, KvLimitStore, type SyncKv } from "./kvStore.ts";
import { ResourceLimiter } from "./limits.ts";
import { ResearchProvider } from "./provider.ts";
import { KvReceiptStore, KvTraceStore } from "./traces.ts";
import { HarnessGate } from "../harness/gate.ts";
import { POLICY } from "../harness/policy.ts";
import { HOST_RE } from "../harness/contracts.ts";
import { approvalWebConfig, KvHumanBackend, type ApprovalWebEnv, type HumanBackend, type LoginState, type Session } from "../harness/humanApproval.ts";

export const MCP_STATE_NAME = "mcp-research";

export interface McpStateEnv extends ApprovalWebEnv {
  COINGECKO_API_KEY?: string;
  COINGECKO_BASE_URL?: string;
  JUPITER_API_KEY?: string;
}

interface State {
  storage: { kv: SyncKv };
}

export interface StateCall {
  principal: { id: string; capabilities: string[]; host?: string };
  /** Server-derived public origin (handleMcp), for approval links. */
  origin?: string;
  tool: string;
  args: unknown;
}

const PRINCIPAL_RE = /^remote:[A-Za-z0-9._:@|-]{1,128}$/;

export class McpResearchState {
  private readonly provider: ResearchProvider | null;
  private readonly gate: HarnessGate;
  private readonly human: KvHumanBackend;
  constructor(state: State, env: McpStateEnv) {
    // D32: approvals, workflow runs and approval sessions share this object's KV (one backend, one store).
    this.gate = new HarnessGate({ kv: state.storage.kv, policy: POLICY, enabled: approvalWebConfig(env) !== null });
    this.human = new KvHumanBackend(state.storage.kv, this.gate.approvals);
    const gate = this.gate;
    this.provider = env.COINGECKO_API_KEY
      ? new ResearchProvider({
          deps: {
            cg: new CoinGeckoClient({ apiKey: env.COINGECKO_API_KEY, baseUrl: env.COINGECKO_BASE_URL }),
            quoteAdapter: () => new JupiterV2QuoteAdapter({ apiKey: env.JUPITER_API_KEY }),
          },
          journal: new KvJournal(state.storage.kv),
          limiter: new ResourceLimiter({}, Date.now, new KvLimitStore(state.storage.kv)),
          traces: new KvTraceStore(state.storage.kv),
          receipts: new KvReceiptStore(state.storage.kv),
          gate,
        })
      : null;
  }

  async fetch(req: Request): Promise<Response> {
    if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
    if (new URL(req.url).pathname === "/human") return this.humanOp(req);
    if (!this.provider) return Response.json({ ok: false, code: "internal", error: "research provider not configured" }, { status: 503 });
    let body: StateCall;
    try {
      body = (await req.json()) as StateCall;
    } catch {
      return new Response("bad request", { status: 400 });
    }
    const id = body?.principal?.id;
    if (typeof id !== "string" || !PRINCIPAL_RE.test(id) || !Array.isArray(body.principal.capabilities) || typeof body.tool !== "string") return new Response("bad request", { status: 400 });
    let principal: Principal;
    try {
      principal = { id, capabilities: parseCapabilities(body.principal.capabilities.join(",")), transport: "http" };
      const host = body.principal.host;
      if (typeof host === "string" && HOST_RE.test(host) && host.startsWith("client:")) principal.host = host;
      if (typeof body.origin === "string" && /^https:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(body.origin)) principal.origin = body.origin;
    } catch {
      return Response.json({ ok: false, tool: body.tool, code: "capability", error: "insufficient capabilities" });
    }
    return Response.json(await this.provider.call(principal, body.tool, body.args ?? {}));
  }

  /** Internal human-channel operations (only reachable through the binding, from handleApprovals). */
  private async humanOp(req: Request): Promise<Response> {
    let b: { op?: unknown; a?: unknown[] };
    try {
      b = (await req.json()) as typeof b;
    } catch {
      return new Response("bad request", { status: 400 });
    }
    const a = Array.isArray(b.a) ? b.a : [];
    const s = (i: number) => (typeof a[i] === "string" ? (a[i] as string) : "");
    switch (b.op) {
      case "beginLogin": {
        const l = a[1] as Partial<LoginState> | null;
        if (!l || typeof l.nonce !== "string" || typeof l.verifier !== "string" || typeof l.requestId !== "string" || typeof l.exp !== "number") return new Response("bad request", { status: 400 });
        return Response.json(await this.human.beginLogin(s(0), { nonce: l.nonce, verifier: l.verifier, requestId: l.requestId, exp: l.exp }));
      }
      case "takeLogin":
        return Response.json(await this.human.takeLogin(s(0)));
      case "putSession":
        return Response.json(await this.human.putSession(s(0), a[1] as Session) ?? null);
      case "getSession":
        return Response.json(await this.human.getSession(s(0)));
      case "deleteSession":
        return Response.json(await this.human.deleteSession(s(0)) ?? null);
      case "view":
        return Response.json(await this.human.view(s(0), s(1)));
      case "decide": {
        const d = s(2);
        if (d !== "approve" && d !== "reject" && d !== "revoke") return new Response("bad request", { status: 400 });
        return Response.json(await this.human.decide(s(0), s(1), d));
      }
      default:
        return new Response("bad request", { status: 400 });
    }
  }
}

/** HumanBackend that forwards to the McpResearchState Durable Object. */
export function stateHumanBackend(ns: { idFromName(name: string): unknown; get(id: unknown): { fetch(input: string, init?: RequestInit): Promise<Response> } }): HumanBackend {
  const call = async (op: string, ...a: unknown[]) => {
    const res = await ns.get(ns.idFromName(MCP_STATE_NAME)).fetch("https://mcp-state.internal/human", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ op, a }) });
    if (!res.ok) throw new Error(`approval state unavailable (${res.status})`);
    return res.json() as Promise<never>;
  };
  return {
    beginLogin: (h, s) => call("beginLogin", h, s),
    takeLogin: (h) => call("takeLogin", h),
    putSession: async (h, s) => void (await call("putSession", h, s)),
    getSession: (h) => call("getSession", h),
    deleteSession: async (h) => void (await call("deleteSession", h)),
    view: (id, who) => call("view", id, who),
    decide: (id, who, d) => call("decide", id, who, d),
  };
}
