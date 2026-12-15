/**
 * Remote boundary (D27, implemented for Streamable HTTP in D28: src/mcp/http.ts). Every remote
 * call goes through a PrincipalVerifier (Auth0Verifier in production). remoteToolCall() is the
 * minimal JSON form of the same boundary, kept for tests of the invariants below:
 *   - identity comes only from a server-side verified credential (PrincipalVerifier), never
 *     from client-supplied headers, body fields or tenant ids;
 *   - capabilities come from verified claims and are parsed fail-closed;
 *   - the capability check, limits and journal isolation then run in ResearchProvider.call().
 * The production verifier is Auth0Verifier (src/mcp/auth0.ts).
 */
import { CapabilityError, parseCapabilities, type Principal } from "./capability.ts";
import type { ResearchProvider } from "./provider.ts";

export interface VerifiedClaims {
  /** Stable subject from the verified token (e.g. JWT `sub`). */
  subject: string;
  /** Capability claim, e.g. "longtail.read longtail.routing_probe". */
  capabilities: string;
  /** Verified OAuth client id (`azp`/`client_id`), when the token carries one. D32: host identity is derived from it. */
  clientId?: string;
}

export interface PrincipalVerifier {
  /** Return verified claims or null. Must not throw on bad input; must not log the credential. */
  verify(req: Request): Promise<VerifiedClaims | null>;
}

const json = (status: number, body: unknown, extra: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...extra } });

export async function remoteToolCall(req: Request, verifier: PrincipalVerifier, provider: ResearchProvider): Promise<Response> {
  if (req.method !== "POST") return json(405, { error: "method not allowed" });
  let claims: VerifiedClaims | null = null;
  try {
    claims = await verifier.verify(req);
  } catch {
    claims = null;
  }
  if (!claims || !/^[A-Za-z0-9._:@|-]{1,128}$/.test(claims.subject)) return json(401, { error: "unauthorized" }, { "www-authenticate": 'Bearer error="invalid_token"' });
  let caps;
  try {
    caps = parseCapabilities(claims.capabilities.trim().replace(/\s+/g, ","));
  } catch (e) {
    return json(403, { error: e instanceof CapabilityError ? "insufficient capabilities" : "forbidden" });
  }
  const principal: Principal = { id: `remote:${claims.subject}`, capabilities: caps, transport: "http" };
  let body: { tool?: unknown; args?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return json(400, { error: "invalid JSON" });
  }
  if (typeof body?.tool !== "string") return json(400, { error: "tool is required" });
  const r = await provider.call(principal, body.tool, body.args ?? {});
  const status = r.ok ? 200 : r.code === "capability" || r.code === "policy_denied" || r.code.startsWith("approval_") ? 403 : r.code === "invalid_args" ? 400 : r.code === "limit" ? 429 : r.code === "not_found" ? 404 : r.code === "duplicate_running" ? 409 : r.code === "upstream" ? 502 : 500;
  return json(status, r, !r.ok && r.retryAfterSec ? { "retry-after": String(r.retryAfterSec) } : {});
}
