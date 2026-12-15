/**
 * Independent, trusted human approval channel (D32): Worker routes under /approvals/.
 *
 * Why a separate channel: the agent holds the MCP access token, so anything that token can do,
 * the agent can do. The human decision therefore needs a credential the agent never sees:
 *   - a separate Auth0 *Regular Web Application* (APPROVAL_AUTH0_CLIENT_ID / _SECRET), OIDC
 *     authorization-code flow with PKCE, `prompt=login` and `max_age` (fresh authentication);
 *   - only that client's ID token is accepted (aud = approval client id, iss = tenant, RS256,
 *     nonce, auth_time no older than MAX_AUTH_AGE_SEC); MCP access tokens have a different
 *     audience and are never read here — any request with an Authorization header is refused;
 *   - a server-side session (only SHA-256 of the session id is stored) in a
 *     `__Host-` cookie: HttpOnly, Secure, SameSite=Strict, Path=/;
 *   - state-changing requests are POST only, with an exact Origin check, Sec-Fetch-Site check
 *     and a per-session CSRF token;
 *   - the human's `sub` must equal the requester's `sub` (an operator approves their own agent);
 *   - freshness is enforced on every use, not only at sign-in: a session is refused once its
 *     `auth_time` is older than MAX_AUTH_AGE_SEC (or in the future), whatever its own expiry;
 *   - the public login route only starts a sign-in for an approval request that exists and is still
 *     actionable, and is bounded (live login states per request and in total, starts per minute);
 *     expired login states and sessions are pruned on every start, so storage stays bounded;
 *   - the decision form body is capped (Content-Length checked first, then the stream itself).
 * Not configured → every route answers 503 and gated tools stay unavailable (fail closed).
 */
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { sha256Hex } from "../mcp/journal.ts";
import type { SyncKv } from "../mcp/kvStore.ts";
import type { ApprovalManager } from "./approval.ts";
import { APPROVAL_REQUEST_ID_RE, HarnessError, randomHex, safeEqual, type ApprovalRecord } from "./contracts.ts";

export const APPROVALS_PREFIX = "/approvals/";
export const SESSION_COOKIE = "__Host-lta_approval_session";
export const LOGIN_COOKIE = "__Host-lta_approval_login";
export const MAX_AUTH_AGE_SEC = 300;
/** A session never outlives the freshness window of the sign-in that created it. */
export const SESSION_TTL_SEC = MAX_AUTH_AGE_SEC;
export const LOGIN_TTL_SEC = 600;
/** Accepted clock skew for a future `auth_time`. */
export const AUTH_TIME_SKEW_SEC = 30;
/** Bounds of the public login route (storage abuse protection). */
export const MAX_LOGINS_PER_REQUEST = 3;
export const MAX_LIVE_LOGINS = 100;
export const MAX_LOGIN_STARTS_PER_MINUTE = 30;
export const MAX_FORM_BYTES = 1024;

export interface ApprovalWebEnv {
  AUTH0_DOMAIN?: string;
  APPROVAL_AUTH0_CLIENT_ID?: string;
  APPROVAL_AUTH0_CLIENT_SECRET?: string;
}

export interface ApprovalWebConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
}

/** All three values present and well-formed, or null (fail closed). */
export function approvalWebConfig(env: ApprovalWebEnv): ApprovalWebConfig | null {
  const d = env.AUTH0_DOMAIN?.trim();
  const id = env.APPROVAL_AUTH0_CLIENT_ID?.trim();
  const secret = env.APPROVAL_AUTH0_CLIENT_SECRET;
  if (!d || !id || !secret || !/^[A-Za-z0-9_-]{8,128}$/.test(id)) return null;
  let u: URL;
  try {
    u = new URL(d.includes("://") ? d : `https://${d}`);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.search || u.hash || u.username) return null;
  return { issuer: `${u.origin}/`, clientId: id, clientSecret: secret };
}

// ---------------------------------------------------------------- server-side state

export interface LoginState {
  nonce: string;
  verifier: string;
  requestId: string;
  exp: number;
}
export interface Session {
  sub: string;
  csrf: string;
  authTime: number;
  exp: number;
}

export type BeginLoginResult = { ok: true } | { ok: false; reason: "unknown_request" | "rate_limited"; retryAfterSec?: number };

/** Session and login state, plus the human-side approval operations. Runs where the approvals live (the DO). */
export interface HumanBackend {
  /**
   * Store a login state, only if the approval request exists and is still actionable by a human,
   * and the login bounds allow it. Prunes expired login states and sessions first.
   */
  beginLogin(stateHash: string, s: LoginState): Promise<BeginLoginResult>;
  /** Single use: returns and deletes. */
  takeLogin(stateHash: string): Promise<LoginState | null>;
  putSession(sidHash: string, s: Session): Promise<void>;
  getSession(sidHash: string): Promise<Session | null>;
  deleteSession(sidHash: string): Promise<void>;
  view(requestId: string, humanPrincipalId: string): Promise<ApprovalRecord | null>;
  decide(requestId: string, humanPrincipalId: string, decision: "approve" | "reject" | "revoke"): Promise<{ ok: true; record: ApprovalRecord } | { ok: false; code: string; error: string }>;
}

/** HumanBackend over SyncKv + ApprovalManager (inside the Durable Object, or in tests). */
export class KvHumanBackend implements HumanBackend {
  private readonly kv: SyncKv;
  private readonly approvals: ApprovalManager;
  private readonly now: () => number;
  constructor(kv: SyncKv, approvals: ApprovalManager, now: () => number = Date.now) {
    this.kv = kv;
    this.approvals = approvals;
    this.now = now;
  }
  /** Synchronous check-and-write (atomic in the Durable Object). */
  async beginLogin(h: string, s: LoginState): Promise<BeginLoginResult> {
    if (!/^[0-9a-f]{64}$/.test(h) || !APPROVAL_REQUEST_ID_RE.test(s.requestId)) return { ok: false, reason: "unknown_request" };
    const nowMs = this.now();
    const nowSec = Math.floor(nowMs / 1000);
    // Prune: expired login states and sessions never accumulate.
    let live = 0;
    let forRequest = 0;
    for (const [k, raw] of this.kv.list({ prefix: "h:login:" })) {
      const v = raw as Partial<LoginState> | undefined;
      if (!v || typeof v.exp !== "number" || v.exp < nowSec) {
        this.kv.delete(k);
        continue;
      }
      live++;
      if (v.requestId === s.requestId) forRequest++;
    }
    for (const [k, raw] of this.kv.list({ prefix: "h:sess:" })) {
      const v = raw as Partial<Session> | undefined;
      if (!v || typeof v.exp !== "number" || v.exp < nowSec) this.kv.delete(k);
    }
    if (!this.approvals.humanActionable(s.requestId)) return { ok: false, reason: "unknown_request" };
    const rl = this.kv.get("h:loginrl") as { start: number; count: number } | undefined;
    const windowStart = rl && nowMs - rl.start < 60_000 ? rl.start : nowMs;
    const count = rl && windowStart === rl.start ? rl.count : 0;
    if (count >= MAX_LOGIN_STARTS_PER_MINUTE || live >= MAX_LIVE_LOGINS || forRequest >= MAX_LOGINS_PER_REQUEST) {
      return { ok: false, reason: "rate_limited", retryAfterSec: count >= MAX_LOGIN_STARTS_PER_MINUTE ? Math.max(1, Math.ceil((windowStart + 60_000 - nowMs) / 1000)) : 60 };
    }
    this.kv.put("h:loginrl", { start: windowStart, count: count + 1 });
    this.kv.put(`h:login:${h}`, { nonce: s.nonce, verifier: s.verifier, requestId: s.requestId, exp: Math.min(s.exp, nowSec + LOGIN_TTL_SEC) });
    return { ok: true };
  }
  async takeLogin(h: string) {
    const v = this.kv.get(`h:login:${h}`) as LoginState | undefined;
    this.kv.delete(`h:login:${h}`);
    return v && v.exp * 1000 >= this.now() ? v : null;
  }
  async putSession(h: string, s: Session) {
    this.kv.put(`h:sess:${h}`, s);
  }
  async getSession(h: string) {
    const v = this.kv.get(`h:sess:${h}`) as Session | undefined;
    if (!v) return null;
    if (v.exp * 1000 < this.now()) {
      this.kv.delete(`h:sess:${h}`);
      return null;
    }
    return v;
  }
  async deleteSession(h: string) {
    this.kv.delete(`h:sess:${h}`);
  }
  async view(id: string, human: string) {
    return this.approvals.get(id, human);
  }
  async decide(id: string, human: string, decision: "approve" | "reject" | "revoke") {
    try {
      const record = decision === "revoke" ? this.approvals.revoke(id, human) : this.approvals.decide(id, human, decision);
      return { ok: true as const, record };
    } catch (e) {
      if (e instanceof HarnessError) return { ok: false as const, code: e.code, error: e.message };
      throw e;
    }
  }
}

// ---------------------------------------------------------------- diagnostics

/**
 * Safe callback diagnostics. Each event carries only a fixed reason code plus, where relevant, an
 * HTTP status, an allowlisted OAuth error code, or an allowlisted jose error code / claim name.
 * Never: the authorization code, state, cookies, client secret, ID token, PKCE verifier, nonce,
 * email or sub. Logged as one JSON line (Workers observability); validation is unchanged.
 */
export type CallbackReason =
  | "callback_state_invalid"
  | "callback_cookie_missing"
  | "callback_state_mismatch"
  | "callback_code_missing"
  | "callback_code_invalid"
  | "callback_login_state_missing"
  | "callback_exchange_started"
  | "callback_exchange_failed"
  | "callback_exchange_succeeded"
  | "callback_id_token_invalid"
  | "callback_auth_time_stale"
  | "callback_auth_time_future";

export interface CallbackDiagnostic {
  evt: "approval_callback";
  reason: CallbackReason;
  /** Token endpoint HTTP status (exchange failures only); null when the request itself failed. */
  status?: number | null;
  /** Allowlisted OAuth error code from the token endpoint, or "other" / "none". */
  oauthError?: string;
  /** Allowlisted ID-token verification category. */
  idToken?: string;
  /** Allowlisted claim name for claim failures. */
  claim?: string;
  /** Exchange threw before any HTTP response: where (request_construction | fetch). */
  fetchStage?: string;
  /** Allowlisted exception class name (EXCHANGE_ERROR_NAMES), else "other". */
  errorName?: string;
  /** Allowlisted `cause.code` (EXCHANGE_CAUSE_CODES), else "other" / "none". */
  causeCode?: string;
  /** Fixed category (EXCHANGE_ERROR_CATEGORIES). */
  errorCategory?: string;
}

export const OAUTH_ERROR_CODES: readonly string[] = ["invalid_request", "invalid_client", "invalid_grant", "unauthorized_client", "unsupported_grant_type", "invalid_scope", "access_denied", "server_error", "temporarily_unavailable"];
const JOSE_CODES: readonly string[] = [
  "ERR_JWT_EXPIRED",
  "ERR_JWT_CLAIM_VALIDATION_FAILED",
  "ERR_JWS_SIGNATURE_VERIFICATION_FAILED",
  "ERR_JWS_INVALID",
  "ERR_JWT_INVALID",
  "ERR_JOSE_ALG_NOT_ALLOWED",
  "ERR_JOSE_NOT_SUPPORTED",
  "ERR_JWKS_NO_MATCHING_KEY",
  "ERR_JWKS_MULTIPLE_MATCHING_KEYS",
  "ERR_JWKS_TIMEOUT",
  "ERR_JWKS_INVALID",
  "ERR_JWK_INVALID",
];
const CLAIM_NAMES: readonly string[] = ["iss", "aud", "exp", "iat", "nbf", "sub", "nonce", "auth_time", "azp"];
/** Every ID-token category that may reach a log line (built-in verifier categories, jose codes, legacy "rejected"). */
export const ID_TOKEN_CATEGORIES: readonly string[] = [...JOSE_CODES, "nonce_mismatch", "azp_mismatch", "sub_invalid", "auth_time_invalid", "rejected", "other"];
const allow = (v: unknown, list: readonly string[], other = "other") => (typeof v === "string" && list.includes(v) ? v : other);

// Token-exchange exceptions: only these fixed values may reach a log line. The message, stack, URL and cause object never do.
export const EXCHANGE_FETCH_STAGES: readonly string[] = ["request_construction", "fetch"];
export const EXCHANGE_ERROR_NAMES: readonly string[] = ["TypeError", "Error", "DOMException", "AbortError", "TimeoutError", "RangeError", "SyntaxError"];
const DNS_CODES = ["ENOTFOUND", "EAI_AGAIN"];
const TLS_CODES = ["CERT_HAS_EXPIRED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "ERR_TLS_CERT_ALTNAME_INVALID", "ERR_SSL_WRONG_VERSION_NUMBER"];
const TIMEOUT_CODES = ["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"];
const CONNECTION_CODES = ["ECONNREFUSED", "ECONNRESET", "EPIPE", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_SOCKET"];
const ABORT_CODES = ["ABORT_ERR"];
export const EXCHANGE_CAUSE_CODES: readonly string[] = [...DNS_CODES, ...TLS_CODES, ...TIMEOUT_CODES, ...CONNECTION_CODES, ...ABORT_CODES];
export const EXCHANGE_ERROR_CATEGORIES: readonly string[] = ["dns", "tls", "timeout", "connection", "abort", "illegal_invocation", "request_construction", "unknown"];

export interface ExchangeFetchError {
  fetchStage: string;
  errorName: string;
  causeCode: string;
  errorCategory: string;
}

/** Classify an exchange exception into fixed values only. The message is tested against fixed patterns and never returned. */
export function classifyExchangeError(e: unknown, stage: "request_construction" | "fetch"): ExchangeFetchError {
  let rawName: unknown;
  let rawCode: unknown;
  let message = "";
  try {
    rawName = (e as { name?: unknown })?.name;
    const cause = (e as { cause?: unknown })?.cause;
    rawCode = (cause as { code?: unknown })?.code;
    const m = (e as { message?: unknown })?.message;
    message = typeof m === "string" ? m.slice(0, 200) : "";
  } catch {
    /* hostile getters: keep the defaults */
  }
  const errorName = allow(rawName, EXCHANGE_ERROR_NAMES);
  const causeCode = rawCode === undefined || rawCode === null ? "none" : allow(rawCode, EXCHANGE_CAUSE_CODES);
  let errorCategory = "unknown";
  if (stage === "request_construction") errorCategory = "request_construction";
  else if (DNS_CODES.includes(causeCode)) errorCategory = "dns";
  else if (TLS_CODES.includes(causeCode)) errorCategory = "tls";
  else if (TIMEOUT_CODES.includes(causeCode) || errorName === "TimeoutError") errorCategory = "timeout";
  else if (CONNECTION_CODES.includes(causeCode)) errorCategory = "connection";
  else if (ABORT_CODES.includes(causeCode) || errorName === "AbortError") errorCategory = "abort";
  else if (errorName === "TypeError" && /illegal invocation/i.test(message)) errorCategory = "illegal_invocation";
  return { fetchStage: stage, errorName, causeCode, errorCategory };
}

/** Default sink: one JSON line. Only CallbackDiagnostic fields ever reach it. */
export function logCallbackDiagnostic(d: CallbackDiagnostic): void {
  const line = JSON.stringify(d);
  if (d.reason === "callback_exchange_started" || d.reason === "callback_exchange_succeeded") console.log(line);
  else console.warn(line);
}

export type ExchangeResult = { ok: true; idToken: string } | { ok: false; status: number | null; oauthError: string; fetchError?: ExchangeFetchError };
export type VerifyResult = { ok: true; sub: string; authTime: number } | { ok: false; category: string; claim?: string };

// ---------------------------------------------------------------- OIDC

export interface IdTokenVerifier {
  /** Verified `sub` and `auth_time`, or null. Must check iss, aud, alg, exp, nonce. */
  verify(idToken: string, nonce: string): Promise<{ sub: string; authTime: number } | null>;
  /** Optional: the same checks, with a safe failure category (see CallbackDiagnostic). */
  verifyDetailed?(idToken: string, nonce: string): Promise<VerifyResult>;
}

export class OidcIdTokenVerifier implements IdTokenVerifier {
  private readonly keys: JWTVerifyGetKey;
  private readonly cfg: ApprovalWebConfig;
  constructor(cfg: ApprovalWebConfig, keys?: JWTVerifyGetKey) {
    this.cfg = cfg;
    this.keys = keys ?? createRemoteJWKSet(new URL(".well-known/jwks.json", cfg.issuer), { timeoutDuration: 5_000, cooldownDuration: 30_000 });
  }
  async verify(idToken: string, nonce: string) {
    const r = await this.verifyDetailed(idToken, nonce);
    return r.ok ? { sub: r.sub, authTime: r.authTime } : null;
  }
  async verifyDetailed(idToken: string, nonce: string): Promise<VerifyResult> {
    try {
      const { payload } = await jwtVerify(idToken, this.keys, { issuer: this.cfg.issuer, audience: this.cfg.clientId, algorithms: ["RS256"], clockTolerance: 30, requiredClaims: ["sub", "exp", "iat", "nonce", "auth_time"] });
      if (typeof payload.nonce !== "string" || !safeEqual(payload.nonce, nonce)) return { ok: false, category: "nonce_mismatch" };
      // An ID token issued to another client (e.g. the MCP client) also fails on `aud` above; azp is checked when present.
      if (payload.azp !== undefined && payload.azp !== this.cfg.clientId) return { ok: false, category: "azp_mismatch" };
      if (typeof payload.sub !== "string" || !/^[A-Za-z0-9._:@|-]{1,128}$/.test(payload.sub)) return { ok: false, category: "sub_invalid" };
      if (typeof payload.auth_time !== "number") return { ok: false, category: "auth_time_invalid" };
      return { ok: true, sub: payload.sub, authTime: payload.auth_time };
    } catch (e) {
      const code = (e as { code?: unknown })?.code;
      const claim = (e as { claim?: unknown })?.claim;
      const r: VerifyResult = { ok: false, category: allow(code, JOSE_CODES) };
      if (code === "ERR_JWT_CLAIM_VALIDATION_FAILED" || code === "ERR_JWT_EXPIRED") r.claim = allow(claim, CLAIM_NAMES);
      return r;
    }
  }
}

export interface CodeExchanger {
  /** Exchange an authorization code (PKCE) for an ID token, or null. Never logs the code or tokens. */
  exchange(code: string, verifier: string, redirectUri: string): Promise<string | null>;
  /** Optional: the same exchange, with HTTP status and an allowlisted OAuth error code on failure. */
  exchangeDetailed?(code: string, verifier: string, redirectUri: string): Promise<ExchangeResult>;
}

export class Auth0CodeExchanger implements CodeExchanger {
  private readonly cfg: ApprovalWebConfig;
  private readonly fetchFn: typeof fetch;
  constructor(cfg: ApprovalWebConfig, fetchFn?: typeof fetch) {
    this.cfg = cfg;
    // Bound to globalThis: Workers throws "Illegal invocation" when the global fetch is called with another receiver (this.fetchFn(...)).
    this.fetchFn = fetchFn ?? globalThis.fetch.bind(globalThis);
  }
  async exchange(code: string, verifier: string, redirectUri: string) {
    const r = await this.exchangeDetailed(code, verifier, redirectUri);
    return r.ok ? r.idToken : null;
  }
  async exchangeDetailed(code: string, verifier: string, redirectUri: string): Promise<ExchangeResult> {
    let url: string;
    let init: RequestInit;
    try {
      url = new URL("oauth/token", this.cfg.issuer).toString();
      init = {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "authorization_code", client_id: this.cfg.clientId, client_secret: this.cfg.clientSecret, code, code_verifier: verifier, redirect_uri: redirectUri }),
      };
    } catch (e) {
      return { ok: false, status: null, oauthError: "none", fetchError: classifyExchangeError(e, "request_construction") };
    }
    let res: Response;
    try {
      res = await this.fetchFn(url, init);
    } catch (e) {
      return { ok: false, status: null, oauthError: "none", fetchError: classifyExchangeError(e, "fetch") };
    }
    let j: { id_token?: unknown; error?: unknown } | null = null;
    try {
      j = (await res.json()) as { id_token?: unknown; error?: unknown };
    } catch {
      j = null;
    }
    // Only the `error` field is read on failure, and only an allowlisted value is kept; the body is never logged.
    if (!res.ok) return { ok: false, status: res.status, oauthError: j ? allow(j.error, OAUTH_ERROR_CODES, j.error === undefined ? "none" : "other") : "none" };
    return j && typeof j.id_token === "string" ? { ok: true, idToken: j.id_token } : { ok: false, status: res.status, oauthError: "none" };
  }
}

// ---------------------------------------------------------------- HTTP

export interface ApprovalWebDeps {
  backend: HumanBackend;
  idTokens?: IdTokenVerifier;
  exchanger?: CodeExchanger;
  now?: () => number;
  /** Callback diagnostics sink (default: logCallbackDiagnostic). */
  diagnostic?: (d: CallbackDiagnostic) => void;
}

const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function pkceChallenge(verifier: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  // same-origin, not no-referrer: with no-referrer, browsers send `Origin: null` on the decision form POST,
  // which the exact Origin check below then refuses. Cross-origin navigations still get no referrer.
  "referrer-policy": "same-origin",
};

function page(status: number, title: string, body: string, extra: Record<string, string> | Headers = {}): Response {
  const h = new Headers({ "content-type": "text/html; charset=utf-8", ...SECURITY_HEADERS });
  for (const [k, v] of extra instanceof Headers ? extra.entries() : Object.entries(extra)) h.append(k, v);
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:44rem;margin:2rem auto;padding:0 1rem;color:#111}pre{white-space:pre-wrap;background:#f4f4f4;padding:.75rem;border-radius:6px}button{font:inherit;padding:.5rem 1rem;margin-right:.5rem}</style></head><body><h1>${esc(title)}</h1>${body}</body></html>`, { status, headers: h });
}

function cookie(req: Request, name: string): string | null {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=") || null;
  }
  return null;
}

/** true when a sign-in at `authTime` is still fresh enough to approve (and not in the future). */
export function authFresh(authTime: number, nowSec: number): boolean {
  return authTime <= nowSec + AUTH_TIME_SKEW_SEC && nowSec - authTime <= MAX_AUTH_AGE_SEC;
}

/** The current session, only while its sign-in is fresh. A stale session is deleted. */
async function sessionOf(req: Request, deps: ApprovalWebDeps, nowSec: number): Promise<{ sidHash: string; s: Session } | null> {
  const sid = cookie(req, SESSION_COOKIE);
  if (!sid || !/^[0-9a-f]{64}$/.test(sid)) return null;
  const sidHash = await sha256Hex(sid);
  const s = await deps.backend.getSession(sidHash);
  if (!s) return null;
  if (!authFresh(s.authTime, nowSec)) {
    await deps.backend.deleteSession(sidHash);
    return null;
  }
  return { sidHash, s };
}

/** Read a request body of at most `max` bytes: Content-Length first, then the stream itself. null = too large. */
export async function readCappedText(req: Request, max: number): Promise<string | null> {
  const len = req.headers.get("content-length");
  if (len !== null && (!/^\d{1,10}$/.test(len) || Number(len) > max)) return null;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    buf.set(c, o);
    o += c.byteLength;
  }
  return new TextDecoder().decode(buf);
}

function renderRequest(r: ApprovalRecord, csrf: string): string {
  const open = r.status === "PENDING";
  const revocable = r.status === "HUMAN_APPROVED" || r.status === "TOKEN_ISSUED";
  const form = (decision: string, label: string) => `<button type="submit" name="decision" value="${decision}">${label}</button>`;
  return `<p><strong>Status:</strong> ${esc(r.status)}</p>
<p>${esc(r.description)}</p>
<p><strong>Tool:</strong> ${esc(r.tool)} · <strong>Host:</strong> ${esc(r.host)}<br><strong>Workflow:</strong> ${esc(r.workflowId)} · <strong>Run:</strong> ${esc(r.runId)} · <strong>Tool call:</strong> ${esc(r.toolCallId)}<br><strong>Policy:</strong> ${esc(r.policyVersion)} · <strong>Requested:</strong> ${esc(r.requestedAt)} · <strong>Expires:</strong> ${esc(r.expiresAt)}</p>
<p><strong>Exact arguments</strong> (${esc(r.argsHash)}):</p><pre>${esc(r.canonicalArgs)}</pre>
<p>Approving lets the agent run this exact call once. Your agent's own settings (auto-approve, allow-lists, permission modes) cannot approve it for you.</p>
${open || revocable ? `<form method="post" action="${APPROVALS_PREFIX}${esc(r.requestId)}/decision"><input type="hidden" name="csrf" value="${esc(csrf)}">${open ? form("approve", "Approve this call") + form("reject", "Reject") : form("revoke", "Revoke approval")}</form>` : ""}`;
}

/** Route /approvals/*. Returns null for other paths. */
export async function handleApprovals(req: Request, env: ApprovalWebEnv, deps: ApprovalWebDeps | null): Promise<Response | null> {
  const url = new URL(req.url);
  if (url.pathname !== "/approvals" && !url.pathname.startsWith(APPROVALS_PREFIX)) return null;
  // The agent's bearer token (or any bearer credential) is never accepted on this channel.
  if (req.headers.has("authorization")) return page(400, "Not accepted", "<p>Bearer credentials are not accepted on the approval channel. Open this page in your browser and sign in.</p>");
  const cfg = approvalWebConfig(env);
  if (!cfg || !deps) return page(503, "Approvals unavailable", "<p>The human approval channel is not configured on this server. Gated tools stay unavailable (fail closed).</p>");
  const now = deps.now ?? Date.now;
  const idTokens = deps.idTokens ?? new OidcIdTokenVerifier(cfg);
  const exchanger = deps.exchanger ?? new Auth0CodeExchanger(cfg);
  const origin = url.origin;
  const redirectUri = `${origin}${APPROVALS_PREFIX}callback`;
  const rest = url.pathname.slice(APPROVALS_PREFIX.length);

  if (rest === "login") {
    if (req.method !== "GET") return page(405, "Method not allowed", "");
    const requestId = url.searchParams.get("request") ?? "";
    if (!APPROVAL_REQUEST_ID_RE.test(requestId)) return page(400, "Bad request", "<p>Unknown approval request.</p>");
    const state = randomHex(32);
    const verifier = randomHex(32);
    const nonce = randomHex(16);
    const begun = await deps.backend.beginLogin(await sha256Hex(state), { nonce, verifier, requestId, exp: Math.floor(now() / 1000) + LOGIN_TTL_SEC });
    if (!begun.ok && begun.reason === "rate_limited") return page(429, "Too many sign-in attempts", "<p>Too many sign-in attempts. Wait a minute, then open the approval link again.</p>", { "retry-after": String(begun.retryAfterSec ?? 60) });
    if (!begun.ok) return page(404, "Not found", "<p>No open approval request with this id. It may have expired or already been decided.</p>");
    const a = new URL("authorize", cfg.issuer);
    for (const [k, v] of Object.entries({ response_type: "code", client_id: cfg.clientId, redirect_uri: redirectUri, scope: "openid", state, nonce, code_challenge: await pkceChallenge(verifier), code_challenge_method: "S256", prompt: "login", max_age: String(MAX_AUTH_AGE_SEC) })) a.searchParams.set(k, v);
    // Lax: the login cookie must survive the top-level redirect back from Auth0. It only binds `state`.
    return new Response(null, { status: 302, headers: { location: a.toString(), "set-cookie": `${LOGIN_COOKIE}=${state}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${LOGIN_TTL_SEC}`, ...SECURITY_HEADERS } });
  }

  if (rest === "callback") {
    if (req.method !== "GET") return page(405, "Method not allowed", "");
    const state = url.searchParams.get("state") ?? "";
    const code = url.searchParams.get("code") ?? "";
    const bound = cookie(req, LOGIN_COOKIE);
    const diag = deps.diagnostic ?? logCallbackDiagnostic;
    const note = (reason: CallbackReason, extra: Omit<CallbackDiagnostic, "evt" | "reason"> = {}) => {
      try {
        diag({ evt: "approval_callback", reason, ...extra });
      } catch {
        // diagnostics never change the outcome
      }
    };
    const fail = (reason?: CallbackReason, extra?: Omit<CallbackDiagnostic, "evt" | "reason">) => {
      if (reason) note(reason, extra);
      return page(401, "Sign-in failed", "<p>Sign-in could not be verified. Start again from the approval link.</p>", { "set-cookie": `${LOGIN_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0` });
    };
    // Same checks as before, evaluated in order, each with its own reason.
    if (!/^[0-9a-f]{64}$/.test(state)) return fail("callback_state_invalid");
    if (!bound) return fail("callback_cookie_missing");
    if (!safeEqual(bound, state)) return fail("callback_state_mismatch");
    if (!code) return fail("callback_code_missing");
    if (code.length > 512) return fail("callback_code_invalid");
    const login = await deps.backend.takeLogin(await sha256Hex(state));
    if (!login) return fail("callback_login_state_missing");
    note("callback_exchange_started");
    const ex: ExchangeResult = exchanger.exchangeDetailed
      ? await exchanger.exchangeDetailed(code, login.verifier, redirectUri)
      : await exchanger.exchange(code, login.verifier, redirectUri).then((t): ExchangeResult => (t ? { ok: true, idToken: t } : { ok: false, status: null, oauthError: "none" }));
    if (!ex.ok) {
      const extra: Omit<CallbackDiagnostic, "evt" | "reason"> = { status: ex.status, oauthError: allow(ex.oauthError, [...OAUTH_ERROR_CODES, "none"]) };
      // Re-allowlisted at this boundary: a custom exchanger's fetchError is untrusted.
      const fe = ex.fetchError;
      if (fe) {
        extra.fetchStage = allow(fe.fetchStage, EXCHANGE_FETCH_STAGES);
        extra.errorName = allow(fe.errorName, EXCHANGE_ERROR_NAMES);
        extra.causeCode = allow(fe.causeCode, [...EXCHANGE_CAUSE_CODES, "none"]);
        extra.errorCategory = allow(fe.errorCategory, EXCHANGE_ERROR_CATEGORIES, "unknown");
      }
      return fail("callback_exchange_failed", extra);
    }
    note("callback_exchange_succeeded");
    const vr: VerifyResult = idTokens.verifyDetailed
      ? await idTokens.verifyDetailed(ex.idToken, login.nonce)
      : await idTokens.verify(ex.idToken, login.nonce).then((w): VerifyResult => (w ? { ok: true, ...w } : { ok: false, category: "rejected" }));
    if (!vr.ok) {
      // A verifier is pluggable: its category and claim are untrusted here and are re-checked against fixed allowlists.
      const category = allow(vr.category, ID_TOKEN_CATEGORIES);
      return fail("callback_id_token_invalid", vr.claim === undefined ? { idToken: category } : { idToken: category, claim: allow(vr.claim, CLAIM_NAMES) });
    }
    const who = { sub: vr.sub, authTime: vr.authTime };
    const nowSec = Math.floor(now() / 1000);
    if (who.authTime > nowSec + AUTH_TIME_SKEW_SEC) return fail("callback_auth_time_future");
    if (!authFresh(who.authTime, nowSec)) return fail("callback_auth_time_stale");
    const sid = randomHex(32);
    // The session ends when the sign-in stops being fresh, never later.
    const exp = Math.min(nowSec + SESSION_TTL_SEC, who.authTime + MAX_AUTH_AGE_SEC);
    await deps.backend.putSession(await sha256Hex(sid), { sub: who.sub, csrf: randomHex(32), authTime: who.authTime, exp });
    const h = new Headers();
    h.append("set-cookie", `${SESSION_COOKIE}=${sid}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${Math.max(0, exp - nowSec)}`);
    h.append("set-cookie", `${LOGIN_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`);
    // A same-origin link (not a redirect) so the SameSite=Strict session cookie is sent on the next request.
    return page(200, "Signed in", `<p><a href="${APPROVALS_PREFIX}${esc(login.requestId)}">Continue to the approval request</a></p>`, h);
  }

  const m = /^(apr_[0-9a-f]{32})(\/decision)?$/.exec(rest);
  if (!m) return page(404, "Not found", "");
  const requestId = m[1]!;
  const sess = await sessionOf(req, deps, Math.floor(now() / 1000));

  if (!m[2]) {
    if (req.method !== "GET") return page(405, "Method not allowed", "");
    if (!sess) return new Response(null, { status: 302, headers: { location: `${APPROVALS_PREFIX}login?request=${requestId}`, ...SECURITY_HEADERS } });
    const r = await deps.backend.view(requestId, `remote:${sess.s.sub}`);
    if (!r) return page(404, "Not found", "<p>No such approval request for your account.</p>");
    return page(200, "Approve agent tool call?", renderRequest(r, sess.s.csrf));
  }

  // POST /approvals/<id>/decision
  if (req.method !== "POST") return page(405, "Method not allowed", "");
  if (req.headers.get("origin") !== origin) return page(403, "Forbidden", "<p>Cross-origin request refused.</p>");
  const sfs = req.headers.get("sec-fetch-site");
  if (sfs !== null && sfs !== "same-origin") return page(403, "Forbidden", "<p>Cross-site request refused.</p>");
  if (!sess) return page(401, "Sign in again", `<p>Your approval session has expired or your sign-in is older than ${MAX_AUTH_AGE_SEC / 60} minutes. <a href="${APPROVALS_PREFIX}login?request=${requestId}">Sign in again</a>.</p>`);
  if (!(req.headers.get("content-type") ?? "").startsWith("application/x-www-form-urlencoded")) return page(415, "Unsupported", "");
  const text = await readCappedText(req, MAX_FORM_BYTES);
  if (text === null) return page(413, "Too large", "");
  const form = new URLSearchParams(text);
  const csrf = form.get("csrf") ?? "";
  if (!safeEqual(csrf, sess.s.csrf)) return page(403, "Forbidden", "<p>Invalid form token. Reload the approval page.</p>");
  const decision = form.get("decision");
  if (decision !== "approve" && decision !== "reject" && decision !== "revoke") return page(400, "Bad request", "");
  const r = await deps.backend.decide(requestId, `remote:${sess.s.sub}`, decision);
  if (!r.ok) return page(r.code === "approval_invalid" ? 404 : 409, "Not applied", `<p>${esc(r.error)}</p>`);
  return page(200, decision === "approve" ? "Approved" : decision === "reject" ? "Rejected" : "Revoked", `<p>Request ${esc(requestId)} is now ${esc(r.record.status)}. ${decision === "approve" ? "Return to your agent; it can now retrieve the single-use token and run this exact call once." : ""}</p>`);
}
