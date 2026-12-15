/**
 * Auth0 access-token verifier for the remote MCP (D28). Implements PrincipalVerifier.
 *
 * Verified server-side, on every request:
 *  - `Authorization: Bearer <JWT>`, nothing else (no cookies, no query tokens);
 *  - signature against the issuer's JWKS (`<issuer>.well-known/jwks.json`), RS256 only;
 *  - exact `iss` (https://<AUTH0_DOMAIN>/) and `aud` (AUTH0_AUDIENCE, the API identifier);
 *  - `exp`/`nbf` with 30 s clock tolerance, `iat` present, lifetime ≤ maxTokenLifetimeSec;
 *  - optional `azp` allowlist (AUTH0_ALLOWED_CLIENT_IDS);
 *  - identity = `sub`; capabilities = Auth0 RBAC `permissions` (preferred) or `scope`,
 *    keeping only `longtail.*` values, which are then parsed fail-closed downstream.
 * Tokens, headers and claims other than sub/capabilities are never logged or stored.
 */
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { PrincipalVerifier, VerifiedClaims } from "./remote.ts";

export interface Auth0Config {
  /** Issuer URL, e.g. https://tenant.us.auth0.com/ (trailing slash, as Auth0 issues it). */
  issuer: string;
  audience: string;
  allowedClientIds?: string[];
  maxTokenLifetimeSec?: number;
  /** Injected key set (tests); default is the issuer's remote JWKS. */
  keys?: JWTVerifyGetKey;
}

export class AuthConfigError extends Error {}

const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function normalizeIssuer(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw.includes("://") ? raw : `https://${raw}`);
  } catch {
    throw new AuthConfigError("issuer is not a URL");
  }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && LOCAL.has(u.hostname))) throw new AuthConfigError("issuer must use https");
  if (u.search || u.hash || u.username || u.password) throw new AuthConfigError("issuer must be a bare origin");
  return `${u.origin}/`;
}

export function capabilitiesFromClaims(payload: Record<string, unknown>): string {
  const perms = Array.isArray(payload.permissions) ? payload.permissions.filter((x): x is string => typeof x === "string") : null;
  const scope = typeof payload.scope === "string" ? payload.scope.split(/\s+/) : [];
  return [...new Set((perms ?? scope).filter((s) => s.startsWith("longtail.")))].join(" ");
}

export class Auth0Verifier implements PrincipalVerifier {
  private readonly issuer: string;
  private readonly audience: string;
  private readonly allowed: Set<string> | null;
  private readonly maxLifetime: number;
  private readonly keys: JWTVerifyGetKey;
  constructor(c: Auth0Config) {
    if (!c.audience) throw new AuthConfigError("audience is required");
    this.issuer = normalizeIssuer(c.issuer);
    this.audience = c.audience;
    this.allowed = c.allowedClientIds?.length ? new Set(c.allowedClientIds) : null;
    this.maxLifetime = c.maxTokenLifetimeSec ?? 86_400;
    this.keys = c.keys ?? createRemoteJWKSet(new URL(".well-known/jwks.json", this.issuer), { timeoutDuration: 5_000, cooldownDuration: 30_000 });
  }

  async verify(req: Request): Promise<VerifiedClaims | null> {
    const h = req.headers.get("authorization") ?? "";
    const m = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(h);
    if (!m) return null;
    try {
      const { payload } = await jwtVerify(m[1]!, this.keys, { issuer: this.issuer, audience: this.audience, algorithms: ["RS256"], clockTolerance: 30, requiredClaims: ["sub", "exp", "iat"] });
      if (typeof payload.exp !== "number" || typeof payload.iat !== "number" || payload.exp - payload.iat > this.maxLifetime) return null;
      const azp = typeof payload.azp === "string" ? payload.azp : typeof payload.client_id === "string" ? payload.client_id : null;
      if (this.allowed && (!azp || !this.allowed.has(azp))) return null;
      if (typeof payload.sub !== "string" || !payload.sub) return null;
      return { subject: payload.sub, capabilities: capabilitiesFromClaims(payload as Record<string, unknown>), ...(azp ? { clientId: azp } : {}) };
    } catch {
      return null;
    }
  }
}
