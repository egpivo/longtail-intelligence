import { ApprovingProvider } from "./helpers/approval.ts";
import { exportJWK, generateKeyPair, SignJWT, createLocalJWKSet, type JWK } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import { Auth0Verifier, AuthConfigError, capabilitiesFromClaims, normalizeIssuer } from "../src/mcp/auth0.ts";
import { BodyTooLargeError, handleMcp, MAX_BODY, protectedResourceMetadata, readLimitedBody } from "../src/mcp/http.ts";
import { KvJournal, KvLimitStore, principalKey, type SyncKv } from "../src/mcp/kvStore.ts";
import { ResourceLimiter } from "../src/mcp/limits.ts";
import { MemoryJournal } from "../src/mcp/journal.ts";
import { ResearchProvider, type ToolResult } from "../src/mcp/provider.ts";
import { McpResearchState } from "../src/mcp/state.ts";
import type { StateCall } from "../src/mcp/state.ts";
import { handle } from "../src/worker.ts";
import { BONK, fakeAdapter, market } from "./helpers/routingFixtures.ts";

const ISS = "https://tenant.example.auth0.com/";
const AUD = "https://longtail.example/mcp";
let priv: CryptoKey, jwks: { keys: JWK[] }, otherPriv: CryptoKey;

beforeAll(async () => {
  const kp = await generateKeyPair("RS256");
  priv = kp.privateKey;
  jwks = { keys: [{ ...(await exportJWK(kp.publicKey)), kid: "k1", alg: "RS256" }] };
  otherPriv = (await generateKeyPair("RS256")).privateKey;
});

async function token(o: { sub?: string; perms?: string[]; scope?: string; iss?: string; aud?: string; exp?: number; iat?: number; key?: CryptoKey; azp?: string; alg?: string } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const payload: Record<string, unknown> = {};
  if (o.perms) payload.permissions = o.perms;
  if (o.scope) payload.scope = o.scope;
  if (o.azp) payload.azp = o.azp;
  return new SignJWT(payload)
    .setProtectedHeader({ alg: o.alg ?? "RS256", kid: "k1" })
    .setSubject(o.sub ?? "auth0|alice")
    .setIssuer(o.iss ?? ISS)
    .setAudience(o.aud ?? AUD)
    .setIssuedAt(o.iat ?? now)
    .setExpirationTime(o.exp ?? now + 3600)
    .sign(o.key ?? priv);
}
const verifier = (extra: Partial<ConstructorParameters<typeof Auth0Verifier>[0]> = {}) => new Auth0Verifier({ issuer: ISS, audience: AUD, keys: createLocalJWKSet(jwks), ...extra });
const req = (tok: string | null, body?: unknown, headers: Record<string, string> = {}) =>
  new Request("https://radar.example/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(tok ? { authorization: `Bearer ${tok}` } : {}), ...headers },
    body: JSON.stringify(body ?? { jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });

describe("Auth0Verifier", () => {
  it("accepts a valid RS256 token and derives subject + longtail capabilities", async () => {
    const c = await verifier().verify(req(await token({ perms: ["longtail.read", "read:other"] })));
    expect(c).toEqual({ subject: "auth0|alice", capabilities: "longtail.read" });
  });

  it("rejects missing, malformed, wrong-key, wrong-issuer, wrong-audience, expired and over-long tokens", async () => {
    const v = verifier();
    const now = Math.floor(Date.now() / 1000);
    for (const t of [
      null,
      "not.a.jwt",
      await token({ key: otherPriv }),
      await token({ iss: "https://evil.example/" }),
      await token({ aud: "https://other/api" }),
      await token({ iat: now - 7200, exp: now - 3600 }),
      await token({ iat: now, exp: now + 200_000 }),
    ]) expect(await v.verify(req(t))).toBeNull();
    expect(await v.verify(new Request("https://x/mcp", { headers: { authorization: "Basic abc" } }))).toBeNull();
  });

  it("enforces the azp allowlist when configured", async () => {
    const v = verifier({ allowedClientIds: ["client-ok"] });
    expect(await v.verify(req(await token({ perms: ["longtail.read"], azp: "client-ok" })))).not.toBeNull();
    expect(await v.verify(req(await token({ perms: ["longtail.read"], azp: "client-bad" })))).toBeNull();
    expect(await v.verify(req(await token({ perms: ["longtail.read"] })))).toBeNull();
  });

  it("capabilities: RBAC permissions preferred over scope; only longtail.* kept", () => {
    expect(capabilitiesFromClaims({ permissions: ["longtail.routing_probe"], scope: "longtail.read" })).toBe("longtail.routing_probe");
    expect(capabilitiesFromClaims({ scope: "openid profile longtail.read" })).toBe("longtail.read");
    expect(capabilitiesFromClaims({})).toBe("");
  });

  it("issuer must be https (localhost http allowed for local testing) and a bare origin", () => {
    expect(normalizeIssuer("tenant.us.auth0.com")).toBe("https://tenant.us.auth0.com/");
    expect(normalizeIssuer("http://127.0.0.1:8788")).toBe("http://127.0.0.1:8788/");
    expect(() => normalizeIssuer("http://tenant.us.auth0.com")).toThrow(AuthConfigError);
    expect(() => normalizeIssuer("https://tenant.us.auth0.com/?x=1")).toThrow(AuthConfigError);
  });
});

describe("remote MCP HTTP endpoint", () => {
  const calls: StateCall[] = [];
  const execute = async (c: StateCall): Promise<ToolResult> => {
    calls.push(c);
    return { ok: true, tool: c.tool as never, runId: null, data: { echo: true } };
  };
  const env = { AUTH0_DOMAIN: ISS, AUTH0_AUDIENCE: AUD };
  const parse = async (r: Response) => JSON.parse(await r.text());

  it("fails closed with 503 when Auth0 is not configured", async () => {
    expect((await handleMcp(req(null), {})).status).toBe(503);
    expect((await handle(req(null), {} as never)).status).toBe(503);
  });

  it("401 with RFC 9728 resource_metadata challenge; never reaches the state", async () => {
    calls.length = 0;
    const r = await handleMcp(req(null), env, { verifier: verifier(), execute });
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toBe('Bearer resource_metadata="https://radar.example/.well-known/oauth-protected-resource/mcp"');
    const bad = await handleMcp(req("a.b.c"), env, { verifier: verifier(), execute });
    expect(bad.headers.get("www-authenticate")).toMatch(/error="invalid_token"/);
    expect(calls).toHaveLength(0);
  });

  it("403 when the token carries no or unknown longtail capability", async () => {
    expect((await handleMcp(req(await token({ perms: ["read:other"] })), env, { verifier: verifier(), execute })).status).toBe(403);
    expect((await handleMcp(req(await token({ perms: ["longtail.admin"] })), env, { verifier: verifier(), execute })).status).toBe(403);
  });

  it("lists exactly the tools the verified capabilities allow", async () => {
    const read = await parse(await handleMcp(req(await token({ perms: ["longtail.read"] })), env, { verifier: verifier(), execute }));
    // D29: two CORDIS tools under longtail.read; run_router_loo still requires routing_probe.
    expect(read.result.tools.map((t: { name: string }) => t.name).sort()).toEqual(["discover_tokens", "get_research_evidence", "get_research_report", "inspect_route_composition", "record_execution_trace", "resolve_capabilities"]);
    expect(read.result.tools.map((t: { name: string }) => t.name)).not.toContain("run_router_loo");
    const probe = await parse(await handleMcp(req(await token({ perms: ["longtail.read", "longtail.routing_probe"] })), env, { verifier: verifier(), execute }));
    const loo = probe.result.tools.find((t: { name: string }) => t.name === "run_router_loo");
    expect(loo.annotations.readOnlyHint).toBe(false);
    expect(loo.inputSchema.properties.sizesUsd.maxItems).toBe(3);
  });

  it("tools/call forwards the verified principal only; client tenant fields are ignored", async () => {
    calls.length = 0;
    const body = { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_research_evidence", arguments: { runId: "run_0123abcd" }, _meta: { tenant: "auth0|bob" } } };
    const r = await parse(await handleMcp(req(await token({ perms: ["longtail.read"] }), body, { "x-tenant-id": "auth0|bob" }), env, { verifier: verifier(), execute }));
    expect(r.result.isError).toBe(false);
    expect(calls).toEqual([{ principal: { id: "remote:auth0|alice", capabilities: ["longtail.read"] }, origin: "https://radar.example", tool: "get_research_evidence", args: { runId: "run_0123abcd", includeRaw: false } }]);
  });

  it("schema rejects invalid arguments before the state is called; unregistered tools are unknown", async () => {
    calls.length = 0;
    const tok = await token({ perms: ["longtail.read", "longtail.routing_probe"] });
    const bad = await parse(await handleMcp(req(tok, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "run_router_loo", arguments: { mint: "x", sizesUsd: [1e9], url: "https://evil" } } }), env, { verifier: verifier(), execute }));
    expect(JSON.stringify(bad)).toMatch(/Input validation error/);
    const readTok = await token({ perms: ["longtail.read"] });
    const hidden = await parse(await handleMcp(req(readTok, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "run_router_loo", arguments: { mint: BONK, sizesUsd: [100] } } }), env, { verifier: verifier(), execute }));
    expect(JSON.stringify(hidden)).toMatch(/not found/);
    expect(calls).toHaveLength(0);
  });

  it("protected resource metadata names the Auth0 issuer and the /mcp resource", async () => {
    const r = protectedResourceMetadata(new Request("https://radar.example/.well-known/oauth-protected-resource/mcp"), env);
    expect(await r.json()).toMatchObject({ resource: "https://radar.example/mcp", authorization_servers: [ISS], scopes_supported: ["longtail.read", "longtail.routing_probe"], bearer_methods_supported: ["header"] });
    expect(protectedResourceMetadata(new Request("https://x/"), {}).status).toBe(503);
  });

  const bigBody = () => new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list", params: { pad: "x".repeat(MAX_BODY) } }));
  const chunked = (bytes: Uint8Array, size = 4096) => {
    let i = 0;
    return new ReadableStream<Uint8Array>({ pull(c) { if (i >= bytes.length) return c.close(); c.enqueue(bytes.slice(i, i + size)); i += size; } });
  };
  const streamReq = (tok: string, body: ReadableStream<Uint8Array>) =>
    new Request("https://radar.example/mcp", { method: "POST", headers: { authorization: `Bearer ${tok}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body, duplex: "half" } as RequestInit);

  it("body limit 1: oversized request with Content-Length → 413 before auth", async () => {
    calls.length = 0;
    expect((await handleMcp(req(null, undefined, { "content-length": String(1 << 20) }), env, { verifier: verifier(), execute })).status).toBe(413);
    expect((await handleMcp(req(await token({ perms: ["longtail.read"] }), undefined, { "content-length": String(1 << 20) }), env, { verifier: verifier(), execute })).status).toBe(413);
    expect(calls).toHaveLength(0);
  });

  it("body limit 2: oversized streamed request without Content-Length → 413 (streamed byte count)", async () => {
    calls.length = 0;
    const r = streamReq(await token({ perms: ["longtail.read"] }), chunked(bigBody()));
    expect(r.headers.get("content-length")).toBeNull();
    expect((await handleMcp(r, env, { verifier: verifier(), execute })).status).toBe(413);
    expect(calls).toHaveLength(0);
  });

  it("body limit (additional): a false, small Content-Length cannot bypass the streamed limit", async () => {
    await expect(readLimitedBody(new Request("https://x/", { method: "POST", headers: { "content-length": "10" }, body: bigBody() }))).rejects.toThrow(BodyTooLargeError);
  });

  it("body limit 3: normal-size streamed request is passed intact to the MCP transport", async () => {
    calls.length = 0;
    const tok = await token({ perms: ["longtail.read"] });
    const body = new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "get_research_evidence", arguments: { runId: "run_0123abcd" } } }));
    let sent = false;
    const stream = new ReadableStream<Uint8Array>({ pull(c) { if (sent) return c.close(); c.enqueue(body); sent = true; } });
    const r = new Request("https://radar.example/mcp", { method: "POST", headers: { authorization: `Bearer ${tok}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: stream, duplex: "half" } as RequestInit);
    const res = await handleMcp(r, env, { verifier: verifier(), execute });
    expect(res.status).toBe(200);
    expect((await parse(res)).result.isError).toBe(false);
    expect(calls).toEqual([{ principal: { id: "remote:auth0|alice", capabilities: ["longtail.read"] }, origin: "https://radar.example", tool: "get_research_evidence", args: { runId: "run_0123abcd", includeRaw: false } }]);
    expect(await readLimitedBody(new Request("https://x/", { method: "POST", body: "a".repeat(MAX_BODY) }))).toHaveLength(MAX_BODY);
  });
});

/* ---------------- Durable Object state ---------------- */
class MemKv implements SyncKv {
  m = new Map<string, unknown>();
  get(k: string) { return structuredClone(this.m.get(k)); }
  put(k: string, v: unknown) { this.m.set(k, structuredClone(v)); }
  delete(k: string) { return this.m.delete(k); }
  *list(o: { prefix?: string } = {}) { for (const [k, v] of [...this.m].sort()) if (!o.prefix || k.startsWith(o.prefix)) yield [k, structuredClone(v)] as [string, unknown]; }
}

describe("Durable Object journal and limits", () => {
  const rec = (runId: string, principalId: string, createdAt: string) => ({ runId, principalId, tool: "run_router_loo", args: { apiKey: "secret-value" }, dedupeKey: "d", createdAt, finishedAt: null, status: "completed" as const, requestBudget: 1, requestsIssued: 1, config: null, raw: null, result: null, validation: { ok: true, issues: [] }, unresolved: [], outcome: "x" });

  it("journal isolates principals, hashes principal ids in keys, scrubs, and caps per principal", () => {
    const kv = new MemKv();
    const j = new KvJournal(kv, 2);
    j.put(rec("run_00000001", "remote:auth0|alice", "2026-12-13T00:00:01Z"));
    j.put(rec("run_00000002", "remote:auth0|alice", "2026-12-13T00:00:02Z"));
    j.put(rec("run_00000003", "remote:auth0|alice", "2026-12-13T00:00:03Z"));
    expect(j.get("remote:auth0|alice", "run_00000003")).not.toBeNull();
    expect(j.get("remote:auth0|alice", "run_00000001")).toBeNull(); // capped
    expect(j.get("remote:auth0|bob", "run_00000003")).toBeNull();
    expect([...kv.m.keys()].some((k) => k.includes("alice"))).toBe(false);
    expect(principalKey("remote:auth0|alice")).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify([...kv.m.values()])).not.toContain("secret-value");
  });

  it("limiter events persist across instances (DO eviction) through the KV store", () => {
    const kv = new MemKv();
    const a = new ResourceLimiter({ maxProbesPerPrincipal: 1 }, () => 1000, new KvLimitStore(kv));
    a.reserveProbe("p", 5)();
    const b = new ResourceLimiter({ maxProbesPerPrincipal: 1 }, () => 2000, new KvLimitStore(kv));
    expect(() => b.reserveProbe("p", 5)).toThrow(/rate limit/);
  });

  it("state object re-validates the principal and capabilities and runs the shared provider", async () => {
    const kv = new MemKv();
    const s = new McpResearchState({ storage: { kv } }, { COINGECKO_API_KEY: "test-key-not-real" });
    const call = (b: unknown) => s.fetch(new Request("https://mcp-state.internal/call", { method: "POST", body: JSON.stringify(b) }));
    expect((await call({ principal: { id: "local", capabilities: ["longtail.read"] }, tool: "get_research_evidence", args: {} })).status).toBe(400);
    expect(await (await call({ principal: { id: "remote:auth0|a", capabilities: ["longtail.admin"] }, tool: "get_research_evidence", args: {} })).json()).toMatchObject({ ok: false, code: "capability" });
    expect(await (await call({ principal: { id: "remote:auth0|a", capabilities: ["longtail.read"] }, tool: "run_router_loo", args: {} })).json()).toMatchObject({ ok: false, code: "capability" });
    expect(await (await call({ principal: { id: "remote:auth0|a", capabilities: ["longtail.read"] }, tool: "get_research_evidence", args: { runId: "run_00000001" } })).json()).toMatchObject({ ok: false, code: "not_found" });
    expect((await new McpResearchState({ storage: { kv } }, {}).fetch(new Request("https://x/", { method: "POST", body: "{}" }))).status).toBe(503);
  });

  it("end to end: probe through the provider with a KV journal is readable only by its principal", async () => {
    const kv = new MemKv();
    const p = new ApprovingProvider({ deps: { cg: { token: async () => ({ value: { priceUsd: 0.00002, decimals: 5 }, provenance: [{ fetchedAt: "2026-12-13T00:00:00Z" }] }) } as never, quoteAdapter: () => fakeAdapter(market({ jupiterz: "990000" })) }, journal: new KvJournal(kv), limiter: new ResourceLimiter({}, Date.now, new KvLimitStore(kv)) });
    const alice = { id: "remote:auth0|alice", capabilities: ["longtail.read", "longtail.routing_probe"] as never, transport: "http" as const };
    const r = await p.call(alice, "run_router_loo", { mint: BONK, sizesUsd: [100], routers: ["jupiterz", "metis"] });
    expect(r.ok).toBe(true);
    const runId = r.ok ? r.runId! : "";
    expect((await p.call(alice, "get_research_evidence", { runId })).ok).toBe(true);
    expect(await p.call({ ...alice, id: "remote:auth0|bob" }, "get_research_evidence", { runId })).toMatchObject({ ok: false, code: "not_found" });
    void MemoryJournal;
  });
});
