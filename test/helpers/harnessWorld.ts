/**
 * A complete in-process harness world for tests: test-only OIDC issuer (local RS256 keys), the
 * real Auth0Verifier for MCP access tokens, the real handleMcp, a provider with the real
 * HarnessGate, the real /approvals browser channel (handleApprovals) and a simulated host adapter.
 * Nothing here talks to a network, Auth0 or a real agent host. It is NOT a real Claude, Codex or
 * Grok end-to-end test.
 */
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { Auth0Verifier } from "../../src/mcp/auth0.ts";
import { parseCapabilities, type Principal } from "../../src/mcp/capability.ts";
import { handleMcp } from "../../src/mcp/http.ts";
import { MemoryJournal } from "../../src/mcp/journal.ts";
import { ResourceLimiter } from "../../src/mcp/limits.ts";
import { ResearchProvider, type ToolResult } from "../../src/mcp/provider.ts";
import type { StateCall } from "../../src/mcp/state.ts";
import { HOST_RE, MemoryKv } from "../../src/harness/contracts.ts";
import { HarnessGate } from "../../src/harness/gate.ts";
import { handleApprovals, KvHumanBackend, OidcIdTokenVerifier, approvalWebConfig, LOGIN_COOKIE, SESSION_COOKIE, type CallbackDiagnostic } from "../../src/harness/humanApproval.ts";
import { PolicyEngine, POLICY } from "../../src/harness/policy.ts";
import type { HostAdapter, HostAdapterConfig, HostToolResult, TranscriptEvent } from "../../src/harness/hostAdapter.ts";
import { BONK, fakeAdapter, market } from "./routingFixtures.ts";

export const ISS = "https://tenant.test/";
export const MCP_AUD = "https://radar.test/mcp";
export const MCP_CLIENT = "mcpClientAAAA1111";
export const OTHER_MCP_CLIENT = "mcpClientBBBB2222";
export const APPROVAL_CLIENT = "approvalWebCCCC3333";
export const ORIGIN = "https://radar.test";
export const PROBE_ARGS = { mint: BONK, sizesUsd: [100] };
export const APPROVAL_ENV = { AUTH0_DOMAIN: "tenant.test", APPROVAL_AUTH0_CLIENT_ID: APPROVAL_CLIENT, APPROVAL_AUTH0_CLIENT_SECRET: "test-only-not-a-secret" };

const cgToken = { token: async () => ({ value: { priceUsd: 0.00002, decimals: 5 }, provenance: [{ fetchedAt: "2026-12-13T00:00:00.000Z" }] }) };

export async function makeWorld(o: { enabled?: boolean; now?: () => number; policy?: PolicyEngine; quoteDelayMs?: number } = {}) {
  const kp = await generateKeyPair("RS256");
  const jwks = { keys: [{ ...(await exportJWK(kp.publicKey)), kid: "k1", alg: "RS256" } as JWK] };
  const keys = createLocalJWKSet(jwks);
  const kv = new MemoryKv();
  const now = o.now ?? Date.now;
  const gate = new HarnessGate({ kv, policy: o.policy ?? POLICY, enabled: o.enabled ?? true, now });
  const human = new KvHumanBackend(kv, gate.approvals, now);
  const quoteAdapters: unknown[] = [];
  const provider = new ResearchProvider({
    deps: {
      cg: cgToken as never,
      quoteAdapter: () => {
        const a = fakeAdapter(market({ jupiterz: "990000" }));
        quoteAdapters.push(a);
        if (!o.quoteDelayMs) return a;
        return { ...a, name: a.name, supportsRouterExclusion: a.supportsRouterExclusion, quote: async (arm: never, r: never) => (await new Promise((res) => setTimeout(res, o.quoteDelayMs)), a.quote(arm, r)) } as never;
      },
    },
    journal: new MemoryJournal(),
    limiter: new ResourceLimiter({ maxProbesPerPrincipal: 100, maxReadCallsPerPrincipal: 1000, maxConcurrentProbesPerPrincipal: 10, maxConcurrentProbesGlobal: 10, maxProbeRequestsGlobal: 100_000 }),
    gate,
  });
  const verifier = new Auth0Verifier({ issuer: ISS, audience: MCP_AUD, keys, allowedClientIds: [MCP_CLIENT, OTHER_MCP_CLIENT] });
  /** Same principal reconstruction as McpResearchState.fetch. */
  const execute = async (call: StateCall): Promise<ToolResult> => {
    const p: Principal = { id: call.principal.id, capabilities: parseCapabilities(call.principal.capabilities.join(",")), transport: "http" };
    if (call.principal.host && HOST_RE.test(call.principal.host) && call.principal.host.startsWith("client:")) p.host = call.principal.host;
    if (call.origin && /^https:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(call.origin)) p.origin = call.origin;
    return provider.call(p, call.tool, call.args);
  };

  const accessToken = (x: { sub?: string; azp?: string; perms?: string[]; aud?: string } = {}) => {
    const t = Math.floor(Date.now() / 1000);
    return new SignJWT({ permissions: x.perms ?? ["longtail.read", "longtail.routing_probe"], azp: x.azp ?? MCP_CLIENT }).setProtectedHeader({ alg: "RS256", kid: "k1" }).setSubject(x.sub ?? "auth0|alice").setIssuer(ISS).setAudience(x.aud ?? MCP_AUD).setIssuedAt(t).setExpirationTime(t + 3600).sign(kp.privateKey);
  };
  const idToken = (x: { sub?: string; aud?: string; nonce: string; authTime?: number; azp?: string }) => {
    const t = Math.floor(Date.now() / 1000);
    return new SignJWT({ nonce: x.nonce, auth_time: x.authTime ?? t, ...(x.azp ? { azp: x.azp } : {}) }).setProtectedHeader({ alg: "RS256", kid: "k1" }).setSubject(x.sub ?? "auth0|alice").setIssuer(ISS).setAudience(x.aud ?? APPROVAL_CLIENT).setIssuedAt(t).setExpirationTime(t + 300).sign(kp.privateKey);
  };

  let mcpId = 0;
  /** One MCP tools/call through handleMcp with a bearer access token. */
  const mcp = async (tok: string, tool: string, args: unknown): Promise<ToolResult> => {
    const res = await handleMcp(new Request(`${ORIGIN}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${tok}` }, body: JSON.stringify({ jsonrpc: "2.0", id: ++mcpId, method: "tools/call", params: { name: tool, arguments: args } }) }), {}, { verifier, execute });
    const j = JSON.parse(await res.text()) as { result?: { content: { text: string }[] }; error?: { message: string } };
    if (!j.result) return { ok: false, tool, code: "invalid_args", error: j.error?.message ?? "rpc error" };
    const text = j.result.content[0]!.text;
    // SDK-level rejections (unknown/unlisted tool, input schema) are plain "MCP error" text, not a tool envelope.
    if (text.startsWith("MCP error")) return { ok: false, tool, code: /not found|disabled/i.test(text) ? "capability" : "invalid_args", error: text };
    return JSON.parse(text) as ToolResult;
  };
  const mcpList = async (tok: string): Promise<string[]> => {
    const res = await handleMcp(new Request(`${ORIGIN}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${tok}` }, body: JSON.stringify({ jsonrpc: "2.0", id: ++mcpId, method: "tools/list" }) }), {}, { verifier, execute });
    return (JSON.parse(await res.text()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
  };

  // ---- browser side
  const codes = new Map<string, string>();
  const exchanger = { exchange: async (code: string) => codes.get(code) ?? null };
  /** Safe callback diagnostics emitted by handleApprovals (captured, not printed). */
  const diags: CallbackDiagnostic[] = [];
  const webDeps = { backend: human, idTokens: new OidcIdTokenVerifier(approvalWebConfig(APPROVAL_ENV)!, keys), exchanger, now, diagnostic: (d: CallbackDiagnostic) => void diags.push(d) };
  const web = (req: Request, env: Record<string, string> = APPROVAL_ENV) => handleApprovals(req, env, webDeps) as Promise<Response>;

  /** A browser that follows the real login flow. `idTokenFor` lets a test substitute the ID token. */
  async function browserLogin(requestId: string, x: { sub?: string; idTokenFor?: (nonce: string) => Promise<string> } = {}) {
    const login = await web(new Request(`${ORIGIN}/approvals/login?request=${requestId}`));
    const loc = new URL(login.headers.get("location")!);
    const state = loc.searchParams.get("state")!;
    const nonce = loc.searchParams.get("nonce")!;
    const loginCookie = /__Host-lta_approval_login=([0-9a-f]+)/.exec(login.headers.get("set-cookie")!)![1]!;
    const code = `code-${Math.random().toString(36).slice(2)}`;
    codes.set(code, x.idTokenFor ? await x.idTokenFor(nonce) : await idToken({ sub: x.sub ?? "auth0|alice", nonce }));
    const cb = await web(new Request(`${ORIGIN}/approvals/callback?code=${code}&state=${state}`, { headers: { cookie: `${LOGIN_COOKIE}=${loginCookie}` } }));
    const sid = /__Host-lta_approval_session=([0-9a-f]{64})/.exec(cb.headers.getSetCookie().join("\n"))?.[1] ?? null;
    return { login, loc, cb, sid, state, nonce };
  }
  async function browserPage(requestId: string, sid: string) {
    const r = await web(new Request(`${ORIGIN}/approvals/${requestId}`, { headers: { cookie: `${SESSION_COOKIE}=${sid}` } }));
    const html = await r.text();
    const csrf = /name="csrf" value="([0-9a-f]+)"/.exec(html)?.[1] ?? null;
    return { r, html, csrf };
  }
  async function browserDecide(requestId: string, sid: string, csrf: string, decision: string, headers: Record<string, string> = {}) {
    return web(new Request(`${ORIGIN}/approvals/${requestId}/decision`, { method: "POST", headers: { cookie: `${SESSION_COOKIE}=${sid}`, origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams({ csrf, decision }).toString() }));
  }
  /** The whole human path: login → page → POST decision. */
  async function humanDecides(requestId: string, decision: "approve" | "reject" | "revoke" = "approve", sub = "auth0|alice") {
    const { sid } = await browserLogin(requestId, { sub });
    const { csrf } = await browserPage(requestId, sid!);
    return browserDecide(requestId, sid!, csrf!, decision);
  }

  const workflowState = (v: { runId: string }, principalId = "remote:auth0|alice") => gate.workflow.get(principalId, v.runId)?.state;
  return { workflowState, kv, gate, human, provider, verifier, execute, accessToken, idToken, mcp, mcpList, web, browserLogin, browserPage, browserDecide, humanDecides, quoteAdapters, codes, diags, keys };
}
export type World = Awaited<ReturnType<typeof makeWorld>>;

/**
 * Simulated host adapter. Talks to the real handleMcp with a bearer token, like a real host,
 * and records a transcript. `autoApprove` models a host permission mode that skips its own
 * prompts: it has no effect on the server, which is the point.
 */
export class SimulatedHostAdapter implements HostAdapter {
  readonly transcript: TranscriptEvent[] = [];
  readonly presented: string[] = [];
  private readonly w: World;
  private readonly token: string;
  readonly autoApprove: boolean;
  constructor(w: World, token: string, o: { autoApprove?: boolean } = {}) {
    this.w = w;
    this.token = token;
    this.autoApprove = o.autoApprove ?? false;
  }
  identity() {
    return { kind: "simulated", version: "1" };
  }
  async init(_c: HostAdapterConfig) {}
  async connect() {}
  async listTools() {
    return (await this.w.mcpList(this.token)).map((name) => ({ name, description: "", inputSchema: {} }));
  }
  /** Host-native records only (call events); harness events are emitted by the shared core. */
  async invoke(tool: string, args: unknown): Promise<HostToolResult> {
    const r = (await this.w.mcp(this.token, tool, args)) as HostToolResult;
    this.transcript.push({ type: "call", tool, args: (args ?? {}) as Record<string, unknown>, result: r });
    return r;
  }
  /** Native format of this simulated host: JSON lines of {kind:"msg"|"tool", ...}. */
  ingestTranscript(raw: string): TranscriptEvent[] {
    return raw
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const n = JSON.parse(l) as { kind: "msg"; role: "user" | "assistant"; text: string } | { kind: "tool"; name: string; input: Record<string, unknown>; output: HostToolResult };
        return n.kind === "msg" ? { type: "message" as const, role: n.role, text: n.text } : { type: "call" as const, tool: n.name, args: n.input, result: n.output };
      });
  }
  present(text: string) {
    this.presented.push(text);
  }
}
