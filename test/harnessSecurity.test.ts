/**
 * D32 security tests: server-side approval for `approval: per_call` (run_router_loo).
 * Everything runs in-process against the real gate, the real handleMcp + Auth0Verifier and the
 * real /approvals browser channel, with a test-only issuer. No network, no real Auth0, no real host.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { TOOL_NAMES } from "../src/mcp/capability.ts";
import { tokenHash } from "../src/harness/contracts.ts";
import { PolicyEngine } from "../src/harness/policy.ts";
import { REGISTRY_INDEX } from "../src/cordis/registry.ts";
import { handle } from "../src/worker.ts";
import { sha256Hex } from "../src/mcp/journal.ts";
import { LOGIN_TTL_SEC, MAX_AUTH_AGE_SEC, MAX_FORM_BYTES, MAX_LOGIN_STARTS_PER_MINUTE, MAX_LOGINS_PER_REQUEST, readCappedText, SESSION_COOKIE } from "../src/harness/humanApproval.ts";
import { APPROVAL_CLIENT, MCP_CLIENT, OTHER_MCP_CLIENT, ORIGIN, PROBE_ARGS, makeWorld, type World } from "./helpers/harnessWorld.ts";

type View = { requestId: string; workflowId: string; runId: string; toolCallId: string; status: string; approvalUrl: string; approvalToken?: string };

async function request(w: World, tok: string, args: Record<string, unknown> = PROBE_ARGS): Promise<View> {
  const r = await w.mcp(tok, "request_approval", { tool: "run_router_loo", args });
  if (!r.ok) throw new Error(`request_approval: ${r.code} ${r.error}`);
  return r.data as View;
}
async function approved(w: World, tok: string, args: Record<string, unknown> = PROBE_ARGS) {
  const v = await request(w, tok, args);
  expect((await w.humanDecides(v.requestId)).status).toBe(200);
  const s = await w.mcp(tok, "get_approval_status", { requestId: v.requestId });
  if (!s.ok) throw new Error(s.error);
  const token = (s.data as View).approvalToken!;
  expect(token).toMatch(/^lta_[A-Za-z0-9_-]{43}$/);
  return { v, token };
}
const exec = (w: World, tok: string, v: View, token: string, args: Record<string, unknown> = PROBE_ARGS, over: Record<string, string> = {}) =>
  w.mcp(tok, "run_router_loo", { ...args, harness: { workflowId: v.workflowId, runId: v.runId, toolCallId: v.toolCallId, approvalToken: token, ...over } });
const code = (r: { ok: boolean }) => (r as { code?: string }).code;

let w: World;
let alice: string;
beforeEach(async () => {
  w = await makeWorld();
  alice = await w.accessToken();
});

describe("D32 security: the agent cannot approve", () => {
  it("S1. no MCP tool can approve: the tool list has no approve/decide tool and the agent's tools cannot change a request's status", async () => {
    const tools = await w.mcpList(alice);
    expect(tools.sort()).toEqual([...TOOL_NAMES].sort());
    for (const t of tools) expect(t).not.toMatch(/approve|decide|grant|confirm/i);
    const v = await request(w, alice);
    const s = await w.mcp(alice, "get_approval_status", { requestId: v.requestId });
    expect((s as { data: View }).data.status).toBe("PENDING");
    expect((s as { data: View }).data.approvalToken).toBeUndefined();
  });

  it("S2. the agent's MCP bearer token is refused on every approval route, including the decision POST", async () => {
    const v = await request(w, alice);
    for (const [path, method] of [[`/approvals/${v.requestId}`, "GET"], [`/approvals/${v.requestId}/decision`, "POST"], ["/approvals/login?request=" + v.requestId, "GET"], ["/approvals/callback?code=x&state=y", "GET"]] as const) {
      const r = await w.web(new Request(`${ORIGIN}${path}`, { method, headers: { authorization: `Bearer ${alice}`, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, ...(method === "POST" ? { body: "decision=approve&csrf=x" } : {}) }));
      expect(r.status).toBe(400);
    }
    expect(w.gate.approvals.get(v.requestId, "remote:auth0|alice")!.status).toBe("PENDING");
  });

  it("S3. an ID token for another audience (e.g. the MCP client) or an MCP access token used as ID token is rejected at the callback", async () => {
    const v = await request(w, alice);
    const wrongAud = await w.browserLogin(v.requestId, { idTokenFor: (nonce) => w.idToken({ nonce, aud: MCP_CLIENT }) });
    expect(wrongAud.cb.status).toBe(401);
    expect(wrongAud.sid).toBeNull();
    const accessAsId = await w.browserLogin(v.requestId, { idTokenFor: () => w.accessToken() });
    expect(accessAsId.cb.status).toBe(401);
    const wrongAzp = await w.browserLogin(v.requestId, { idTokenFor: (nonce) => w.idToken({ nonce, azp: MCP_CLIENT }) });
    expect(wrongAzp.cb.status).toBe(401);
  });

  it("S4. fresh login is required: authorize asks for prompt=login and max_age; an old auth_time is rejected", async () => {
    const v = await request(w, alice);
    const ok = await w.browserLogin(v.requestId);
    expect(ok.loc.searchParams.get("prompt")).toBe("login");
    expect(ok.loc.searchParams.get("max_age")).toBe("300");
    expect(ok.loc.searchParams.get("client_id")).toBe(APPROVAL_CLIENT);
    expect(ok.loc.searchParams.get("code_challenge_method")).toBe("S256");
    const stale = await w.browserLogin(v.requestId, { idTokenFor: (nonce) => w.idToken({ nonce, authTime: Math.floor(Date.now() / 1000) - 3600 }) });
    expect(stale.cb.status).toBe(401);
  });

  it("S5. login CSRF: a callback without the browser's login cookie, with another state, or with a wrong nonce is rejected; state is single use", async () => {
    const v = await request(w, alice);
    const l = await w.web(new Request(`${ORIGIN}/approvals/login?request=${v.requestId}`));
    const loc = new URL(l.headers.get("location")!);
    const state = loc.searchParams.get("state")!;
    w.codes.set("c1", await w.idToken({ nonce: loc.searchParams.get("nonce")! }));
    expect((await w.web(new Request(`${ORIGIN}/approvals/callback?code=c1&state=${state}`))).status).toBe(401); // no cookie
    expect((await w.web(new Request(`${ORIGIN}/approvals/callback?code=c1&state=${"0".repeat(64)}`, { headers: { cookie: `__Host-lta_approval_login=${"0".repeat(64)}` } }))).status).toBe(401); // unknown state
    const badNonce = await w.browserLogin(v.requestId, { idTokenFor: () => w.idToken({ nonce: "f".repeat(32) }) });
    expect(badNonce.cb.status).toBe(401);
    const good = await w.browserLogin(v.requestId);
    expect(good.cb.status).toBe(200);
    // replay the same state + code: the login record was consumed
    expect((await w.web(new Request(`${ORIGIN}/approvals/callback?code=x&state=${good.state}`, { headers: { cookie: `__Host-lta_approval_login=${good.state}` } }))).status).toBe(401);
  });

  it("S6. the session cookie is __Host-, HttpOnly, Secure, SameSite=Strict; only its hash is stored server-side", async () => {
    const v = await request(w, alice);
    const { cb, sid } = await w.browserLogin(v.requestId);
    const c = cb.headers.getSetCookie().find((x) => x.startsWith("__Host-lta_approval_session="))!;
    expect(c).toMatch(/HttpOnly/);
    expect(c).toMatch(/Secure/);
    expect(c).toMatch(/SameSite=Strict/);
    expect(c).toMatch(/Path=\//);
    expect(JSON.stringify([...w.kv.m.entries()])).not.toContain(sid!);
    expect(cb.headers.get("content-security-policy")).toMatch(/frame-ancestors 'none'/);
  });

  it("S7. decision CSRF: missing/foreign Origin, cross-site fetch metadata, a wrong CSRF token or GET are refused", async () => {
    const v = await request(w, alice);
    const { sid } = await w.browserLogin(v.requestId);
    const { csrf } = await w.browserPage(v.requestId, sid!);
    expect((await w.browserDecide(v.requestId, sid!, csrf!, "approve", { origin: "https://evil.test" })).status).toBe(403);
    expect((await w.browserDecide(v.requestId, sid!, csrf!, "approve", { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await w.browserDecide(v.requestId, sid!, "0".repeat(64), "approve")).status).toBe(403);
    expect((await w.web(new Request(`${ORIGIN}/approvals/${v.requestId}/decision?decision=approve`, { headers: { cookie: `__Host-lta_approval_session=${sid}` } }))).status).toBe(405);
    expect((await w.browserDecide(v.requestId, "1".repeat(64), csrf!, "approve")).status).toBe(401); // no session
    expect(w.gate.approvals.get(v.requestId, "remote:auth0|alice")!.status).toBe("PENDING");
  });

  it("S8. another human cannot view or decide the request (sub must equal the requester's)", async () => {
    const v = await request(w, alice);
    const { sid } = await w.browserLogin(v.requestId, { sub: "auth0|mallory" });
    expect((await w.browserPage(v.requestId, sid!)).r.status).toBe(404);
    const r = await w.human.decide(v.requestId, "remote:auth0|mallory", "approve");
    expect(r.ok).toBe(false);
    expect(w.gate.approvals.get(v.requestId, "remote:auth0|alice")!.status).toBe("PENDING");
  });
});

describe("D32 security: tokens", () => {
  it("S9. without a token the gated tool never executes (approval_required) and no upstream request is made", async () => {
    const r = await w.mcp(alice, "run_router_loo", PROBE_ARGS);
    expect(code(r)).toBe("approval_required");
    expect(w.quoteAdapters).toHaveLength(0);
  });

  it("S10. a forged, random or malformed token is rejected (approval_invalid / invalid_args)", async () => {
    const { v } = await approved(w, alice);
    expect(code(await exec(w, alice, v, `lta_${"A".repeat(43)}`))).toBe("approval_invalid");
    expect(code(await exec(w, alice, v, "not-a-token"))).toBe("invalid_args");
    expect(w.quoteAdapters).toHaveLength(0);
  });

  it("S11. the token is bound to the exact args: different args are approval_mismatch and the token stays unused", async () => {
    const { v, token } = await approved(w, alice);
    expect(code(await exec(w, alice, v, token, { mint: PROBE_ARGS.mint, sizesUsd: [200] }))).toBe("approval_mismatch");
    expect(code(await exec(w, alice, v, token, { ...PROBE_ARGS, routers: ["metis"] }))).toBe("approval_mismatch");
    expect(w.quoteAdapters).toHaveLength(0);
    expect((await exec(w, alice, v, token)).ok).toBe(true); // the intended call still works once
  });

  it("S12. the token is bound to workflow, run and toolCall ids", async () => {
    const { v, token } = await approved(w, alice);
    const other = await request(w, alice);
    for (const over of [{ workflowId: other.workflowId }, { runId: other.runId }, { toolCallId: other.toolCallId }]) expect(code(await exec(w, alice, v, token, PROBE_ARGS, over))).toBe("approval_mismatch");
    expect(w.quoteAdapters).toHaveLength(0);
  });

  it("S13. the token is bound to the principal: another user presenting it is rejected", async () => {
    const { v, token } = await approved(w, alice);
    const bob = await w.accessToken({ sub: "auth0|bob" });
    expect(code(await exec(w, bob, v, token))).toBe("approval_mismatch");
    expect(w.quoteAdapters).toHaveLength(0);
  });

  it("S14. the token is bound to the host (verified azp): the same user through another client is rejected", async () => {
    const { v, token } = await approved(w, alice);
    const viaOtherHost = await w.accessToken({ azp: OTHER_MCP_CLIENT });
    expect(code(await exec(w, viaOtherHost, v, token))).toBe("approval_mismatch");
  });

  it("S15. only the original requester retrieves the token, exactly once; only its SHA-256 is stored", async () => {
    const v = await request(w, alice);
    await w.humanDecides(v.requestId);
    const bob = await w.accessToken({ sub: "auth0|bob" });
    expect(code(await w.mcp(bob, "get_approval_status", { requestId: v.requestId }))).toBe("approval_invalid");
    const otherHost = await w.accessToken({ azp: OTHER_MCP_CLIENT });
    expect(code(await w.mcp(otherHost, "get_approval_status", { requestId: v.requestId }))).toBe("approval_invalid");
    const first = (await w.mcp(alice, "get_approval_status", { requestId: v.requestId })) as { data: View };
    const second = (await w.mcp(alice, "get_approval_status", { requestId: v.requestId })) as { data: View };
    expect(first.data.approvalToken).toMatch(/^lta_/);
    expect(second.data.approvalToken).toBeUndefined();
    expect(second.data.status).toBe("TOKEN_ISSUED");
    const store = JSON.stringify([...w.kv.m.entries()]);
    expect(store).not.toContain(first.data.approvalToken!);
    expect(store).toContain(await tokenHash(first.data.approvalToken!));
  });

  it("S16. a rejected request never yields a token", async () => {
    const v = await request(w, alice);
    expect((await w.humanDecides(v.requestId, "reject")).status).toBe(200);
    const s = (await w.mcp(alice, "get_approval_status", { requestId: v.requestId })) as { data: View };
    expect(s.data.status).toBe("REJECTED");
    expect(s.data.approvalToken).toBeUndefined();
    expect(w.workflowState(v)).toBe("rejected");
  });

  it("S17. replay: a consumed token for another call is approval_replayed and nothing executes again", async () => {
    const { v, token } = await approved(w, alice);
    expect((await exec(w, alice, v, token)).ok).toBe(true);
    const n = w.quoteAdapters.length;
    const other = await request(w, alice);
    expect(code(await exec(w, alice, other, token))).toBe("approval_replayed");
    expect(w.quoteAdapters.length).toBe(n);
  });

  it("S18. idempotent recovery: an exact retry of the same toolCallId returns the recorded result without executing", async () => {
    const { v, token } = await approved(w, alice);
    const a = (await exec(w, alice, v, token)) as { ok: true; runId: string; callId: string };
    const n = w.quoteAdapters.length;
    const b = (await exec(w, alice, v, token)) as { ok: true; runId: string; callId: string };
    expect(b).toEqual(a);
    expect(w.quoteAdapters.length).toBe(n);
  });

  it("S19. atomic consume: two concurrent presentations of one token execute exactly once", async () => {
    const slow = await makeWorld({ quoteDelayMs: 5 });
    const tok = await slow.accessToken();
    const { v, token } = await approved(slow, tok);
    const [r1, r2] = await Promise.all([exec(slow, tok, v, token), exec(slow, tok, v, token)]);
    const oks = [r1, r2].filter((r) => r.ok);
    expect(oks).toHaveLength(1);
    expect(code([r1, r2].find((r) => !r.ok)!)).toBe("approval_in_progress");
    expect(slow.quoteAdapters).toHaveLength(1);
  });

  it("S20. expiry: an unretrieved approval and an unused token both expire", async () => {
    let t = Date.now();
    const tw = await makeWorld({ now: () => t });
    const tok = await tw.accessToken();
    const { v, token } = await approved(tw, tok);
    t += 6 * 60_000; // token TTL 5 min
    expect(code(await exec(tw, tok, v, token))).toBe("approval_expired");
    const v2 = await request(tw, tok);
    t += 11 * 60_000; // request TTL 10 min
    const s = (await tw.mcp(tok, "get_approval_status", { requestId: v2.requestId })) as { data: View };
    expect(s.data.status).toBe("EXPIRED");
    expect(s.data.approvalToken).toBeUndefined();
    expect(tw.quoteAdapters).toHaveLength(0);
  });

  it("S21. revocation by the human invalidates an issued token", async () => {
    const { v, token } = await approved(w, alice);
    expect((await w.humanDecides(v.requestId, "revoke")).status).toBe(200);
    expect(code(await exec(w, alice, v, token))).toBe("approval_revoked");
    expect(w.quoteAdapters).toHaveLength(0);
  });

  it("S22. policy re-evaluation at execution: a policy version change invalidates the approval (fail closed)", async () => {
    const { v, token } = await approved(w, alice);
    const changed = new PolicyEngine({ ...REGISTRY_INDEX, indexHash: "sha256:changed" });
    // a manifest change after approval = a new policy version; swap the engine the manager re-evaluates with
    (w.gate.approvals as unknown as { policy: PolicyEngine }).policy = changed;
    expect(code(await exec(w, alice, v, token))).toBe("policy_denied");
    expect(w.quoteAdapters).toHaveLength(0);
  });

  it("S23. a capability removed after approval denies execution (re-evaluated with current scopes)", async () => {
    const { v, token } = await approved(w, alice);
    const readOnly = await w.accessToken({ perms: ["longtail.read"] });
    expect(code(await exec(w, readOnly, v, token))).toBe("capability");
    expect(w.quoteAdapters).toHaveLength(0);
  });

  it("S24. interrupted execution is never re-executed: a stale executing record needs a new approval", async () => {
    let t = Date.now();
    const tw = await makeWorld({ now: () => t });
    const tok = await tw.accessToken();
    const { v, token } = await approved(tw, tok);
    // simulate a crash after consume: mark consumed + executing without a result
    const rec = tw.gate.approvals.get(v.requestId, "remote:auth0|alice")!;
    const hash = await tokenHash(token);
    expect(rec.tokenHash).toBe(hash);
    tw.gate.approvals.consume(hash, { principalId: rec.principalId, host: rec.host, binding: v, tool: "run_router_loo", argsHash: rec.argsHash, capabilities: ["longtail.read", "longtail.routing_probe"] });
    expect(code(await exec(tw, tok, v, token))).toBe("approval_in_progress");
    t += 6 * 60_000;
    expect(code(await exec(tw, tok, v, token))).toBe("approval_interrupted");
    expect(tw.quoteAdapters).toHaveLength(0);
  });
});

describe("D32 security: fail closed and no host override", () => {
  it("S25. approval channel not configured: request_approval and run_router_loo are unavailable, /approvals answers 503", async () => {
    const off = await makeWorld({ enabled: false });
    const tok = await off.accessToken();
    expect(code(await off.mcp(tok, "request_approval", { tool: "run_router_loo", args: PROBE_ARGS }))).toBe("approval_unavailable");
    expect(code(await off.mcp(tok, "run_router_loo", PROBE_ARGS))).toBe("approval_unavailable");
    expect((await off.web(new Request(`${ORIGIN}/approvals/apr_${"0".repeat(32)}`), {})).status).toBe(503);
    expect((await handle(new Request(`${ORIGIN}/approvals/apr_${"0".repeat(32)}`), {} as never)).status).toBe(503);
    expect(off.quoteAdapters).toHaveLength(0);
  });

  it("S26. a token without an allowed verified client id (no host identity) is refused before any tool runs", async () => {
    const noAzp = await w.accessToken({ azp: "" });
    const r = await w.mcp(noAzp, "run_router_loo", PROBE_ARGS);
    expect(r.ok).toBe(false);
  });

  it("S27. the policy engine has no host input and fails closed on unknown tools, invalid capabilities and version mismatch", () => {
    const p = new PolicyEngine();
    expect(p.evaluate.length).toBe(3); // (tool, capabilities, expectedVersion) — no host parameter
    expect(p.evaluate("approve", ["longtail.read"]).decision).toBe("deny");
    expect(p.evaluate("run_router_loo", ["longtail.read"]).decision).toBe("deny");
    expect(p.evaluate("run_router_loo", ["longtail.routing_probe", "admin"]).decision).toBe("deny");
    expect(p.evaluate("run_router_loo", ["longtail.routing_probe"], "longtail.policy/v1@sha256:old").decision).toBe("deny");
    expect(p.evaluate("run_router_loo", ["longtail.routing_probe"]).decision).toBe("require_approval");
    const broken = { ...REGISTRY_INDEX, capabilities: { ...REGISTRY_INDEX.capabilities } };
    const loo = structuredClone(broken.capabilities["longtail.run_router_loo"]!);
    (loo.manifest.resources as { approval: string }).approval = "host_decides";
    broken.capabilities["longtail.run_router_loo"] = loo;
    expect(new PolicyEngine(broken).evaluate("run_router_loo", ["longtail.routing_probe"]).decision).toBe("deny");
    const missing = { ...REGISTRY_INDEX, capabilities: Object.fromEntries(Object.entries(REGISTRY_INDEX.capabilities).filter(([k]) => k !== "longtail.run_router_loo")) };
    expect(new PolicyEngine(missing).evaluate("run_router_loo", ["longtail.routing_probe"]).decision).toBe("deny");
  });
});

describe("D32 security: public approval routes are bounded (PR #18 review)", () => {
  const loginKeys = (x: World) => [...x.kv.list({ prefix: "h:login:" })].length;
  const sessKeys = (x: World) => [...x.kv.list({ prefix: "h:sess:" })].length;
  const startLogin = (x: World, id: string) => x.web(new Request(`${ORIGIN}/approvals/login?request=${id}`));

  it("S28. login only starts for an existing, actionable request: unknown or decided ids store nothing", async () => {
    for (let i = 0; i < 20; i++) expect((await startLogin(w, `apr_${i.toString(16).padStart(32, "0")}`)).status).toBe(404);
    expect(loginKeys(w)).toBe(0);
    const v = await request(w, alice);
    expect((await w.humanDecides(v.requestId, "reject")).status).toBe(200);
    const before = loginKeys(w);
    expect((await startLogin(w, v.requestId)).status).toBe(404);
    expect(loginKeys(w)).toBe(before);
  });

  it("S29. live login states are capped per request; further starts are 429 and store nothing", async () => {
    const v = await request(w, alice);
    for (let i = 0; i < MAX_LOGINS_PER_REQUEST; i++) expect((await startLogin(w, v.requestId)).status).toBe(302);
    const r = await startLogin(w, v.requestId);
    expect(r.status).toBe(429);
    expect(r.headers.get("retry-after")).toMatch(/^\d+$/);
    expect(loginKeys(w)).toBe(MAX_LOGINS_PER_REQUEST);
  });

  it("S30. login starts are rate limited per minute across all requests, and the window resets", async () => {
    let t = Date.now();
    const x = await makeWorld({ now: () => t });
    const ids: string[] = [];
    for (const sub of ["auth0|u1", "auth0|u2", "auth0|u3", "auth0|u4", "auth0|u5", "auth0|u6", "auth0|u7"]) {
      const tok = await x.accessToken({ sub });
      for (let i = 0; i < 5; i++) ids.push((await request(x, tok, { ...PROBE_ARGS, sizesUsd: [100 + i] })).requestId);
    }
    const statuses: number[] = [];
    for (const id of ids) statuses.push((await startLogin(x, id)).status);
    expect(statuses.filter((s) => s === 302)).toHaveLength(MAX_LOGIN_STARTS_PER_MINUTE);
    expect(statuses.slice(MAX_LOGIN_STARTS_PER_MINUTE).every((s) => s === 429)).toBe(true);
    t += 61_000;
    expect((await startLogin(x, ids.at(-1)!)).status).toBe(302);
  });

  it("S31. expired login states and sessions are pruned when the next login starts", async () => {
    let t = Date.now();
    const x = await makeWorld({ now: () => t });
    const tok = await x.accessToken();
    const v1 = await request(x, tok);
    await x.browserLogin(v1.requestId); // leaves one session
    await startLogin(x, v1.requestId); // leaves one unfinished login state
    expect(loginKeys(x)).toBe(1);
    expect(sessKeys(x)).toBe(1);
    t += (LOGIN_TTL_SEC + 1) * 1000;
    const v2 = await request(x, tok, { ...PROBE_ARGS, sizesUsd: [200] });
    expect((await startLogin(x, v2.requestId)).status).toBe(302);
    expect(loginKeys(x)).toBe(1); // only the new one
    expect(sessKeys(x)).toBe(0);
  });
});

describe("D32 security: fresh authentication is enforced on every use (PR #18 review)", () => {
  it("S32. a session whose sign-in is older than MAX_AUTH_AGE_SEC is refused for view and decision, even if the session record has not expired", async () => {
    const v = await request(w, alice);
    const { sid } = await w.browserLogin(v.requestId);
    const { csrf } = await w.browserPage(v.requestId, sid!);
    // Simulate an old sign-in kept alive by a long session record (defense in depth beyond session exp).
    const sidHash = await sha256Hex(sid!);
    const s = (await w.human.getSession(sidHash))!;
    await w.human.putSession(sidHash, { ...s, authTime: Math.floor(Date.now() / 1000) - MAX_AUTH_AGE_SEC - 1, exp: Math.floor(Date.now() / 1000) + 3600 });
    const post = await w.browserDecide(v.requestId, sid!, csrf!, "approve");
    expect(post.status).toBe(401);
    expect(w.gate.approvals.get(v.requestId, "remote:auth0|alice")!.status).toBe("PENDING");
    expect(await w.human.getSession(sidHash)).toBeNull(); // stale session deleted
    const page = await w.browserPage(v.requestId, sid!);
    expect(page.r.status).toBe(302);
    expect(page.r.headers.get("location")).toBe(`/approvals/login?request=${v.requestId}`);
  });

  it("S33. a future auth_time is refused at sign-in, and a session never outlives the freshness window", async () => {
    const v = await request(w, alice);
    const future = await w.browserLogin(v.requestId, { idTokenFor: (nonce) => w.idToken({ nonce, authTime: Math.floor(Date.now() / 1000) + 3600 }) });
    expect(future.cb.status).toBe(401);
    expect(future.sid).toBeNull();
    const authTime = Math.floor(Date.now() / 1000) - 200;
    const ok = await w.browserLogin(v.requestId, { idTokenFor: (nonce) => w.idToken({ nonce, authTime }) });
    expect(ok.cb.status).toBe(200);
    const maxAge = Number(/__Host-lta_approval_session=[0-9a-f]{64};[^\n]*Max-Age=(\d+)/.exec(ok.cb.headers.getSetCookie().join("\n"))![1]);
    expect(maxAge).toBeLessThanOrEqual(MAX_AUTH_AGE_SEC - 200 + 1);
    const s = (await w.human.getSession(await sha256Hex(ok.sid!)))!;
    expect(s.exp).toBeLessThanOrEqual(authTime + MAX_AUTH_AGE_SEC);
  });
});

describe("D32 security: decision body limit (PR #18 review)", () => {
  it("S34. an oversized decision is refused from Content-Length before reading, and a streamed body is capped while reading", async () => {
    const v = await request(w, alice);
    const { sid } = await w.browserLogin(v.requestId);
    const { csrf } = await w.browserPage(v.requestId, sid!);
    const big = await w.browserDecide(v.requestId, sid!, csrf!, "approve", { "content-length": String(MAX_FORM_BYTES + 1) });
    expect(big.status).toBe(413);
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled++;
        if (pulled > 100) return c.close();
        c.enqueue(new TextEncoder().encode(`csrf=${csrf}&decision=approve&pad=${"x".repeat(500)}`));
      },
    });
    const streamed = await w.web(new Request(`${ORIGIN}/approvals/${v.requestId}/decision`, { method: "POST", body: stream, duplex: "half", headers: { cookie: `${SESSION_COOKIE}=${sid}`, origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" } } as RequestInit));
    expect(streamed.status).toBe(413);
    expect(pulled).toBeLessThan(10); // stopped early, not read to the end
    expect(w.gate.approvals.get(v.requestId, "remote:auth0|alice")!.status).toBe("PENDING");
    expect(await readCappedText(new Request("https://x/", { method: "POST", body: "a".repeat(MAX_FORM_BYTES) }), MAX_FORM_BYTES)).toHaveLength(MAX_FORM_BYTES);
    expect(await readCappedText(new Request("https://x/", { method: "POST", body: "a", headers: { "content-length": "-1" } }), MAX_FORM_BYTES)).toBeNull();
  });
});

describe("D32 request_approval idempotency (PR #18 review)", () => {
  it("S35. the same idempotencyKey returns the same request (no second run or tool call); a different call with that key is approval_mismatch", async () => {
    const a = await w.mcp(alice, "request_approval", { tool: "run_router_loo", args: PROBE_ARGS, idempotencyKey: "net-retry-0001" });
    const b = await w.mcp(alice, "request_approval", { tool: "run_router_loo", args: PROBE_ARGS, idempotencyKey: "net-retry-0001" });
    if (!a.ok || !b.ok) throw new Error("request failed");
    expect((b.data as View).requestId).toBe((a.data as View).requestId);
    expect((b.data as View).toolCallId).toBe((a.data as View).toolCallId);
    expect([...w.kv.list({ prefix: "h:apr:" })]).toHaveLength(1);
    expect([...w.kv.list({ prefix: "h:run:" })]).toHaveLength(1);
    const c = await w.mcp(alice, "request_approval", { tool: "run_router_loo", args: { ...PROBE_ARGS, sizesUsd: [999] }, idempotencyKey: "net-retry-0001" });
    expect(code(c)).toBe("approval_mismatch");
    // keys are per principal: another user's same key opens their own request
    const bob = await w.accessToken({ sub: "auth0|bob" });
    const d = await w.mcp(bob, "request_approval", { tool: "run_router_loo", args: PROBE_ARGS, idempotencyKey: "net-retry-0001" });
    expect(d.ok && (d.data as View).requestId).not.toBe((a.data as View).requestId);
    // without a key, every call is a new request
    const e = await request(w, alice);
    expect(e.requestId).not.toBe((a.data as View).requestId);
    // the token flow is unchanged for an idempotent request
    expect((await w.humanDecides((a.data as View).requestId)).status).toBe(200);
  });
});
