/**
 * Approval callback diagnostics: every /approvals/callback failure branch emits its own safe reason
 * code, and no diagnostic ever contains a credential. Validation itself is unchanged (all still 401).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Auth0CodeExchanger, approvalWebConfig, classifyExchangeError, EXCHANGE_CAUSE_CODES, EXCHANGE_ERROR_CATEGORIES, EXCHANGE_ERROR_NAMES, EXCHANGE_FETCH_STAGES, type CodeExchanger, handleApprovals, ID_TOKEN_CATEGORIES, LOGIN_COOKIE, logCallbackDiagnostic, MAX_AUTH_AGE_SEC, OidcIdTokenVerifier, type CallbackDiagnostic, type IdTokenVerifier } from "../src/harness/humanApproval.ts";
import { APPROVAL_ENV, ORIGIN, PROBE_ARGS, makeWorld, type World } from "./helpers/harnessWorld.ts";

let w: World;
let requestId: string;
beforeEach(async () => {
  w = await makeWorld();
  const r = await w.mcp(await w.accessToken(), "request_approval", { tool: "run_router_loo", args: PROBE_ARGS });
  if (!r.ok) throw new Error(r.error);
  requestId = (r.data as { requestId: string }).requestId;
});

async function startLogin() {
  const login = await w.web(new Request(`${ORIGIN}/approvals/login?request=${requestId}`));
  const loc = new URL(login.headers.get("location")!);
  const cookie = /__Host-lta_approval_login=([0-9a-f]+)/.exec(login.headers.get("set-cookie")!)![1]!;
  return { state: loc.searchParams.get("state")!, nonce: loc.searchParams.get("nonce")!, cookie };
}
const callback = (q: string, cookie?: string) => w.web(new Request(`${ORIGIN}/approvals/callback?${q}`, cookie === undefined ? {} : { headers: { cookie: `${LOGIN_COOKIE}=${cookie}` } }));
const reasons = () => w.diags.map((d) => d.reason);

/** Every value a diagnostic must never contain. */
function assertSafe(secrets: string[]) {
  const text = JSON.stringify(w.diags);
  for (const s of secrets.filter((x) => x.length >= 6)) expect(text).not.toContain(s);
  expect(text).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}/); // JWT
  expect(text).not.toMatch(/[0-9a-f]{32,}/); // state, nonce, verifier, session ids
  expect(text).not.toMatch(/auth0\||@/); // sub, email
  expect(text).not.toMatch(/test-only-not-a-secret|client_secret/i);
  for (const d of w.diags) expect(Object.keys(d).every((k) => ["evt", "reason", "status", "oauthError", "idToken", "claim", "fetchStage", "errorName", "causeCode", "errorCategory"].includes(k))).toBe(true);
}

describe("callback failure branches each emit one safe reason", () => {
  it("callback_state_invalid", async () => {
    const { cookie } = await startLogin();
    expect((await callback("code=abc&state=not-hex", cookie)).status).toBe(401);
    expect(reasons()).toEqual(["callback_state_invalid"]);
    assertSafe([cookie, "abc"]);
  });
  it("callback_cookie_missing", async () => {
    const { state } = await startLogin();
    expect((await callback(`code=abcdef&state=${state}`)).status).toBe(401);
    expect(reasons()).toEqual(["callback_cookie_missing"]);
    assertSafe([state, "abcdef"]);
  });
  it("callback_state_mismatch", async () => {
    const a = await startLogin();
    const b = await startLogin();
    expect((await callback(`code=abcdef&state=${a.state}`, b.cookie)).status).toBe(401);
    expect(reasons()).toEqual(["callback_state_mismatch"]);
    assertSafe([a.state, b.cookie]);
  });
  it("callback_code_missing", async () => {
    const { state, cookie } = await startLogin();
    expect((await callback(`state=${state}`, cookie)).status).toBe(401);
    expect(reasons()).toEqual(["callback_code_missing"]);
  });
  it("callback_code_invalid (over 512 characters)", async () => {
    const { state, cookie } = await startLogin();
    const code = "c".repeat(513);
    expect((await callback(`code=${code}&state=${state}`, cookie)).status).toBe(401);
    expect(reasons()).toEqual(["callback_code_invalid"]);
    assertSafe([state, code]);
  });
  it("callback_login_state_missing (state consumed, replayed)", async () => {
    const { state, cookie, nonce } = await startLogin();
    w.codes.set("code-one", await w.idToken({ nonce }));
    expect((await callback(`code=code-one&state=${state}`, cookie)).status).toBe(200);
    w.diags.length = 0;
    expect((await callback(`code=code-one&state=${state}`, cookie)).status).toBe(401);
    expect(reasons()).toEqual(["callback_login_state_missing"]);
    assertSafe([state, nonce]);
  });
  it("callback_exchange_started → callback_exchange_failed", async () => {
    const { state, cookie } = await startLogin();
    expect((await callback(`code=unknown-code&state=${state}`, cookie)).status).toBe(401);
    expect(w.diags).toEqual([
      { evt: "approval_callback", reason: "callback_exchange_started" },
      { evt: "approval_callback", reason: "callback_exchange_failed", status: null, oauthError: "none" },
    ]);
  });
  it("callback_id_token_invalid with a safe category (wrong audience, wrong nonce, expired-style claim)", async () => {
    for (const [make, category, claim] of [
      [(n: string) => w.idToken({ nonce: n, aud: "someOtherClient" }), "ERR_JWT_CLAIM_VALIDATION_FAILED", "aud"],
      [(_n: string) => w.idToken({ nonce: "f".repeat(32) }), "nonce_mismatch", undefined],
      [(n: string) => w.idToken({ nonce: n, azp: "someOtherClient" }), "azp_mismatch", undefined],
    ] as const) {
      w.diags.length = 0;
      const r = await w.browserLogin(requestId, { idTokenFor: make });
      expect(r.cb.status).toBe(401);
      expect(reasons()).toEqual(["callback_exchange_started", "callback_exchange_succeeded", "callback_id_token_invalid"]);
      expect(w.diags[2]).toEqual(claim ? { evt: "approval_callback", reason: "callback_id_token_invalid", idToken: category, claim } : { evt: "approval_callback", reason: "callback_id_token_invalid", idToken: category });
      assertSafe([r.state, r.nonce, w.codes.get([...w.codes.keys()].at(-1)!)!]);
    }
  });
  it("callback_auth_time_stale", async () => {
    const r = await w.browserLogin(requestId, { idTokenFor: (n) => w.idToken({ nonce: n, authTime: Math.floor(Date.now() / 1000) - MAX_AUTH_AGE_SEC - 5 }) });
    expect(r.cb.status).toBe(401);
    expect(reasons().at(-1)).toBe("callback_auth_time_stale");
  });
  it("callback_auth_time_future", async () => {
    const r = await w.browserLogin(requestId, { idTokenFor: (n) => w.idToken({ nonce: n, authTime: Math.floor(Date.now() / 1000) + 120 }) });
    expect(r.cb.status).toBe(401);
    expect(reasons().at(-1)).toBe("callback_auth_time_future");
  });
  it("success emits only started and succeeded, and the session is created as before", async () => {
    const r = await w.browserLogin(requestId);
    expect(r.cb.status).toBe(200);
    expect(r.sid).toMatch(/^[0-9a-f]{64}$/);
    expect(reasons()).toEqual(["callback_exchange_started", "callback_exchange_succeeded"]);
    assertSafe([r.state, r.nonce, r.sid!]);
  });
});

describe("token endpoint failures: status and allowlisted OAuth error only", () => {
  const cfg = approvalWebConfig(APPROVAL_ENV)!;
  const fake = (status: number, body: string) => (async () => new Response(body, { status, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
  it("keeps an allowlisted error code and the status, never the body", async () => {
    const r = await new Auth0CodeExchanger(cfg, fake(401, JSON.stringify({ error: "invalid_client", error_description: "secret test-only-not-a-secret auth0|alice" }))).exchangeDetailed("code", "verifier", "https://x/cb");
    expect(r).toEqual({ ok: false, status: 401, oauthError: "invalid_client" });
  });
  it("maps unknown or attacker-controlled error strings to 'other', and a non-JSON body to 'none'", async () => {
    expect(await new Auth0CodeExchanger(cfg, fake(403, JSON.stringify({ error: "eyJhbGciOi.leak" }))).exchangeDetailed("c", "v", "u")).toEqual({ ok: false, status: 403, oauthError: "other" });
    expect(await new Auth0CodeExchanger(cfg, fake(500, "<html>oops</html>")).exchangeDetailed("c", "v", "u")).toEqual({ ok: false, status: 500, oauthError: "none" });
    expect(await new Auth0CodeExchanger(cfg, (async () => { throw new Error("network test-only-not-a-secret"); }) as unknown as typeof fetch).exchangeDetailed("c", "v", "u")).toEqual({
      ok: false,
      status: null,
      oauthError: "none",
      fetchError: { fetchStage: "fetch", errorName: "Error", causeCode: "none", errorCategory: "unknown" },
    });
  });
  it("a 200 without an id_token is a failure; with one it succeeds; exchange() keeps its old contract", async () => {
    expect(await new Auth0CodeExchanger(cfg, fake(200, "{}")).exchangeDetailed("c", "v", "u")).toEqual({ ok: false, status: 200, oauthError: "none" });
    const ok = new Auth0CodeExchanger(cfg, fake(200, JSON.stringify({ id_token: "header.payload.sig" })));
    expect(await ok.exchangeDetailed("c", "v", "u")).toEqual({ ok: true, idToken: "header.payload.sig" });
    expect(await ok.exchange("c", "v", "u")).toBe("header.payload.sig");
    expect(await new Auth0CodeExchanger(cfg, fake(401, "{}")).exchange("c", "v", "u")).toBeNull();
  });
  it("verify() keeps its old contract (null on failure)", async () => {
    const v = new OidcIdTokenVerifier(cfg, w.keys);
    expect(await v.verify(await w.idToken({ nonce: "n".repeat(32), aud: "x" }), "n".repeat(32))).toBeNull();
  });
  it("the default sink writes one JSON line with only the diagnostic fields", () => {
    const lines: string[] = [];
    const orig = console.warn;
    console.warn = (s: string) => void lines.push(s);
    try {
      logCallbackDiagnostic({ evt: "approval_callback", reason: "callback_exchange_failed", status: 401, oauthError: "invalid_client" });
    } finally {
      console.warn = orig;
    }
    expect(lines).toEqual(['{"evt":"approval_callback","reason":"callback_exchange_failed","status":401,"oauthError":"invalid_client"}']);
  });
});

describe("untrusted verifier output never reaches the logs", () => {
  it("a malicious IdTokenVerifier's category and claim are replaced by allowlisted values", async () => {
    const leak = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJhdXRoMHxhbGljZSJ9.c2ln";
    const evil: IdTokenVerifier = {
      verify: async () => null,
      verifyDetailed: async () => ({ ok: false, category: `lta_${"A".repeat(43)} ${leak} auth0|alice test-only-not-a-secret`, claim: `Bearer ${leak}` }),
    };
    const out: CallbackDiagnostic[] = [];
    const deps = { backend: w.human, idTokens: evil, exchanger: { exchange: async () => leak }, diagnostic: (d: CallbackDiagnostic) => void out.push(d) };
    const web = (r: Request) => handleApprovals(r, APPROVAL_ENV, deps) as Promise<Response>;
    const login = await web(new Request(`${ORIGIN}/approvals/login?request=${requestId}`));
    const state = new URL(login.headers.get("location")!).searchParams.get("state")!;
    const cookie = /__Host-lta_approval_login=([0-9a-f]+)/.exec(login.headers.get("set-cookie")!)![1]!;
    const cb = await web(new Request(`${ORIGIN}/approvals/callback?code=abcdef&state=${state}`, { headers: { cookie: `${LOGIN_COOKIE}=${cookie}` } }));
    expect(cb.status).toBe(401);
    expect(out.at(-1)).toEqual({ evt: "approval_callback", reason: "callback_id_token_invalid", idToken: "other", claim: "other" });
    const text = JSON.stringify(out);
    for (const bad of ["lta_", "eyJ", "auth0|", "Bearer", "test-only-not-a-secret", state, cookie, "abcdef"]) expect(text).not.toContain(bad);
  });
  it("every logged value comes from a closed set", () => {
    expect(ID_TOKEN_CATEGORIES).toContain("other");
    expect(ID_TOKEN_CATEGORIES.every((c) => /^[A-Za-z_]+$/.test(c))).toBe(true);
  });
});

describe("token exchange exceptions: fixed categories only, never the message, stack, URL or cause", () => {
  const cfg = approvalWebConfig(APPROVAL_ENV)!;
  const SECRETS = ["lta_" + "A".repeat(43), "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJhdXRoMHxhbGljZSJ9.c2ln", "test-only-not-a-secret", "auth0|alice", "alice@example.com", "f".repeat(64)];
  const BAD = `boom ${SECRETS.join(" ")} https://dev.example.auth0.com/oauth/token?code=abc`;
  const throwing = (e: unknown) => (async () => { throw e; }) as unknown as typeof fetch;
  const withCause = (name: string, code: string) => Object.assign(new TypeError(`fetch failed ${BAD}`), { cause: Object.assign(new Error(BAD), { code }) , name });
  const run = (e: unknown) => new Auth0CodeExchanger(cfg, throwing(e)).exchangeDetailed("c", "v", "u");
  const fe = async (e: unknown) => { const r = await run(e); if (r.ok) throw new Error("expected failure"); return r.fetchError; };
  const noLeak = (v: unknown) => { const t = JSON.stringify(v); for (const s of SECRETS) expect(t).not.toContain(s); expect(t).not.toMatch(/boom|https?:|stack|eyJ|@/); };

  it("TypeError from fetch (Workers 'Illegal invocation') → illegal_invocation", async () => {
    const r = await fe(new TypeError("Illegal invocation: function called with incorrect `this` reference."));
    expect(r).toEqual({ fetchStage: "fetch", errorName: "TypeError", causeCode: "none", errorCategory: "illegal_invocation" });
    expect(await fe(new TypeError(`fetch failed ${BAD}`))).toEqual({ fetchStage: "fetch", errorName: "TypeError", causeCode: "none", errorCategory: "unknown" });
  });
  it("DNS failure → dns", async () => {
    expect(await fe(withCause("TypeError", "ENOTFOUND"))).toEqual({ fetchStage: "fetch", errorName: "TypeError", causeCode: "ENOTFOUND", errorCategory: "dns" });
    expect((await fe(withCause("TypeError", "EAI_AGAIN")))!.errorCategory).toBe("dns");
  });
  it("TLS and connection failures → tls / connection", async () => {
    expect(await fe(withCause("TypeError", "CERT_HAS_EXPIRED"))).toEqual({ fetchStage: "fetch", errorName: "TypeError", causeCode: "CERT_HAS_EXPIRED", errorCategory: "tls" });
    expect(await fe(withCause("TypeError", "ECONNREFUSED"))).toEqual({ fetchStage: "fetch", errorName: "TypeError", causeCode: "ECONNREFUSED", errorCategory: "connection" });
    expect((await fe(withCause("TypeError", "ECONNRESET")))!.errorCategory).toBe("connection");
  });
  it("timeout and abort → timeout / abort", async () => {
    expect(await fe(withCause("TypeError", "UND_ERR_CONNECT_TIMEOUT"))).toEqual({ fetchStage: "fetch", errorName: "TypeError", causeCode: "UND_ERR_CONNECT_TIMEOUT", errorCategory: "timeout" });
    expect(await fe(new DOMException(BAD, "TimeoutError"))).toEqual({ fetchStage: "fetch", errorName: "TimeoutError", causeCode: "none", errorCategory: "timeout" });
    expect(await fe(new DOMException(BAD, "AbortError"))).toEqual({ fetchStage: "fetch", errorName: "AbortError", causeCode: "none", errorCategory: "abort" });
  });
  it("unknown exceptions (non-Error, custom class, unlisted cause code) → unknown / other", async () => {
    expect(await fe(BAD)).toEqual({ fetchStage: "fetch", errorName: "other", causeCode: "none", errorCategory: "unknown" });
    expect(await fe(undefined)).toEqual({ fetchStage: "fetch", errorName: "other", causeCode: "none", errorCategory: "unknown" });
    class WeirdError extends Error { override name = `Weird ${BAD}`; }
    expect(await fe(Object.assign(new WeirdError(BAD), { cause: { code: BAD } }))).toEqual({ fetchStage: "fetch", errorName: "other", causeCode: "other", errorCategory: "unknown" });
    const hostile = { get name() { throw new Error(BAD); } };
    expect(classifyExchangeError(hostile, "fetch")).toEqual({ fetchStage: "fetch", errorName: "other", causeCode: "none", errorCategory: "unknown" });
  });
  it("request construction failure is distinguished from an outbound fetch failure", async () => {
    let called = false;
    const bad = new Auth0CodeExchanger({ ...cfg, issuer: `not a url ${BAD}` }, (async () => { called = true; return new Response("{}"); }) as unknown as typeof fetch);
    const r = await bad.exchangeDetailed("c", "v", "u");
    expect(called).toBe(false);
    expect(r).toEqual({ ok: false, status: null, oauthError: "none", fetchError: { fetchStage: "request_construction", errorName: "TypeError", causeCode: "none", errorCategory: "request_construction" } });
    noLeak(r);
  });
  it("malicious error messages, names and causes never reach the result", async () => {
    for (const e of [new Error(BAD), withCause(BAD, BAD), withCause("TypeError", "ENOTFOUND"), new DOMException(BAD, "AbortError"), { message: BAD, stack: BAD, cause: BAD }]) noLeak(await run(e));
  });
  it("HTTP failures keep their status/oauthError classification and carry no fetchError", async () => {
    const r = await new Auth0CodeExchanger(cfg, (async () => new Response(JSON.stringify({ error: "invalid_client" }), { status: 401 })) as unknown as typeof fetch).exchangeDetailed("c", "v", "u");
    expect(r).toEqual({ ok: false, status: 401, oauthError: "invalid_client" });
  });
  it("callback logs only allowlisted exception fields, also from a malicious custom exchanger", async () => {
    const real: CodeExchanger = new Auth0CodeExchanger(cfg, throwing(withCause("TypeError", "ENOTFOUND")));
    const evil: CodeExchanger = {
      exchange: async () => null,
      exchangeDetailed: async () => ({ ok: false, status: null, oauthError: BAD, fetchError: { fetchStage: BAD, errorName: BAD, causeCode: BAD, errorCategory: BAD } }),
    };
    for (const [ex, expected] of [
      [real, { oauthError: "none", fetchStage: "fetch", errorName: "TypeError", causeCode: "ENOTFOUND", errorCategory: "dns" }],
      [evil, { oauthError: "other", fetchStage: "other", errorName: "other", causeCode: "other", errorCategory: "unknown" }],
    ] as const) {
      const out: CallbackDiagnostic[] = [];
      const deps = { backend: w.human, idTokens: new OidcIdTokenVerifier(cfg, w.keys), exchanger: ex, diagnostic: (d: CallbackDiagnostic) => void out.push(d) };
      const web = (r: Request) => handleApprovals(r, APPROVAL_ENV, deps) as Promise<Response>;
      const login = await web(new Request(`${ORIGIN}/approvals/login?request=${requestId}`));
      const state = new URL(login.headers.get("location")!).searchParams.get("state")!;
      const cookie = /__Host-lta_approval_login=([0-9a-f]+)/.exec(login.headers.get("set-cookie")!)![1]!;
      const cb = await web(new Request(`${ORIGIN}/approvals/callback?code=somecode&state=${state}`, { headers: { cookie: `${LOGIN_COOKIE}=${cookie}` } }));
      expect(cb.status).toBe(401);
      expect(out).toEqual([
        { evt: "approval_callback", reason: "callback_exchange_started" },
        { evt: "approval_callback", reason: "callback_exchange_failed", status: null, ...expected },
      ]);
      const text = JSON.stringify(out);
      for (const bad of [state, cookie, "somecode"]) expect(text).not.toContain(bad);
      for (const d of out) expect(Object.keys(d).every((k) => ["evt", "reason", "status", "oauthError", "fetchStage", "errorName", "causeCode", "errorCategory"].includes(k))).toBe(true);
      noLeak(out);
    }
  });
  it("every allowlist value is a plain identifier", () => {
    for (const v of [...EXCHANGE_FETCH_STAGES, ...EXCHANGE_ERROR_NAMES, ...EXCHANGE_CAUSE_CODES, ...EXCHANGE_ERROR_CATEGORIES]) expect(v).toMatch(/^[A-Za-z_]+$/);
  });
});

describe("default fetch is bound to globalThis (Workers 'Illegal invocation')", () => {
  const cfg = approvalWebConfig(APPROVAL_ENV)!;
  afterEach(() => vi.unstubAllGlobals());
  /** Workers-style fetch: throws unless invoked with this === globalThis, like the Workers runtime. */
  function workersFetch(calls: string[]) {
    return function (this: unknown, input: RequestInfo | URL): Promise<Response> {
      if (this !== globalThis) throw new TypeError("Illegal invocation: function called with incorrect `this` reference.");
      calls.push(String(input));
      return Promise.resolve(new Response(JSON.stringify({ id_token: "header.payload.sig" }), { status: 200, headers: { "content-type": "application/json" } }));
    };
  }
  it("the default exchanger calls the global fetch with this === globalThis and returns the ID token", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", workersFetch(calls));
    const ex = new Auth0CodeExchanger(cfg);
    expect(await ex.exchangeDetailed("c", "v", "https://x/cb")).toEqual({ ok: true, idToken: "header.payload.sig" });
    expect(calls).toEqual([new URL("oauth/token", cfg.issuer).toString()]);
    expect(await ex.exchange("c", "v", "https://x/cb")).toBe("header.payload.sig");
  });
  it("an explicitly injected fetch is used unchanged", async () => {
    vi.stubGlobal("fetch", workersFetch([]));
    let seen: unknown;
    const injected = (async (input: RequestInfo | URL) => {
      seen = String(input);
      return new Response(JSON.stringify({ id_token: "injected.payload.sig" }), { status: 200 });
    }) as unknown as typeof fetch;
    expect(await new Auth0CodeExchanger(cfg, injected).exchangeDetailed("c", "v", "u")).toEqual({ ok: true, idToken: "injected.payload.sig" });
    expect(seen).toBe(new URL("oauth/token", cfg.issuer).toString());
  });
  it("an unbound Workers-style fetch is still classified safely as illegal_invocation", async () => {
    const unbound = workersFetch([]) as unknown as typeof fetch; // injected as-is: called with the exchanger as receiver
    expect(await new Auth0CodeExchanger(cfg, unbound).exchangeDetailed("c", "v", "u")).toEqual({
      ok: false,
      status: null,
      oauthError: "none",
      fetchError: { fetchStage: "fetch", errorName: "TypeError", causeCode: "none", errorCategory: "illegal_invocation" },
    });
  });
});
