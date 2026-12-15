/**
 * Remote MCP over Streamable HTTP (D28): POST /mcp on the existing Worker.
 *
 * Per request: verify the Auth0 access token (Auth0Verifier) → derive the principal from
 * verified claims only (`remote:<sub>`, capabilities parsed fail-closed) → build a stateless
 * MCP server exposing exactly the tools those capabilities allow → each tool call is
 * forwarded to the single McpResearchState Durable Object, which runs the shared
 * ResearchProvider (capability check, schema, limits, journal) again.
 *
 * Unauthenticated requests get 401 with an RFC 9728 `resource_metadata` pointer so MCP
 * clients (e.g. Claude Code) can run the OAuth flow against Auth0. No credentials are ever
 * echoed: errors are fixed strings.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/cfworker";
import { Auth0Verifier, AuthConfigError, normalizeIssuer } from "./auth0.ts";
import { CAPABILITIES, CapabilityError, parseCapabilities, type Principal } from "./capability.ts";
import { toolsFor, type ToolResult } from "./provider.ts";
import type { PrincipalVerifier } from "./remote.ts";
import { MCP_STATE_NAME, type StateCall } from "./state.ts";
import { REPORT_TOOL, registerReportResource, registerReportTool } from "../mcpApps/register.ts";
import { hostFromClientId } from "../harness/contracts.ts";

export interface McpHttpEnv {
  AUTH0_DOMAIN?: string;
  AUTH0_AUDIENCE?: string;
  /** Comma-separated Auth0 client ids allowed to call (optional `azp` allowlist). */
  AUTH0_ALLOWED_CLIENT_IDS?: string;
  MCP_STATE?: { idFromName(name: string): unknown; get(id: unknown): { fetch(input: string, init?: RequestInit): Promise<Response> } };
}

export const MCP_PATH = "/mcp";
export const PRM_PATHS = ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"];
export const MAX_BODY = 64 * 1024;

export class BodyTooLargeError extends Error {}

/**
 * Read a request body with an enforced byte limit, counting the actual streamed bytes
 * (Content-Length is only an early hint; a missing or false header cannot bypass this).
 * Stops reading and cancels the stream as soon as the limit is exceeded.
 */
export async function readLimitedBody(req: Request, limit = MAX_BODY): Promise<Uint8Array<ArrayBuffer> | null> {
  const declared = req.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > limit)) throw new BodyTooLargeError();
  if (!req.body) return null;
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      throw new BodyTooLargeError();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

const json = (status: number, body: unknown, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...extra } });

const verifiers = new Map<string, Auth0Verifier>();
function verifierFor(env: McpHttpEnv): PrincipalVerifier | null {
  if (!env.AUTH0_DOMAIN || !env.AUTH0_AUDIENCE) return null;
  const key = `${env.AUTH0_DOMAIN}|${env.AUTH0_AUDIENCE}|${env.AUTH0_ALLOWED_CLIENT_IDS ?? ""}`;
  let v = verifiers.get(key);
  if (!v) {
    const ids = (env.AUTH0_ALLOWED_CLIENT_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    v = new Auth0Verifier({ issuer: env.AUTH0_DOMAIN, audience: env.AUTH0_AUDIENCE, ...(ids.length ? { allowedClientIds: ids } : {}) });
    verifiers.set(key, v);
  }
  return v;
}

/** RFC 9728 protected resource metadata. */
export function protectedResourceMetadata(req: Request, env: McpHttpEnv): Response {
  if (!env.AUTH0_DOMAIN || !env.AUTH0_AUDIENCE) return json(503, { error: "remote MCP is not configured" });
  let issuer: string;
  try {
    issuer = normalizeIssuer(env.AUTH0_DOMAIN);
  } catch {
    return json(503, { error: "remote MCP is not configured" });
  }
  const origin = new URL(req.url).origin;
  return json(200, { resource: `${origin}${MCP_PATH}`, authorization_servers: [issuer], scopes_supported: [...CAPABILITIES], bearer_methods_supported: ["header"], resource_name: "LongTail Exit Radar research tools" });
}

export interface McpDeps {
  verifier?: PrincipalVerifier | null;
  /** Executes one tool call in the shared state (default: the McpResearchState DO). */
  execute?: (call: StateCall) => Promise<ToolResult>;
}

export async function handleMcp(req: Request, env: McpHttpEnv, deps: McpDeps = {}): Promise<Response> {
  const origin = new URL(req.url).origin;
  const challenge = (err?: string) => ({ "www-authenticate": `Bearer resource_metadata="${origin}${PRM_PATHS[1]}"${err ? `, error="${err}"` : ""}` });
  let verifier: PrincipalVerifier | null;
  try {
    verifier = deps.verifier !== undefined ? deps.verifier : verifierFor(env);
  } catch (e) {
    if (e instanceof AuthConfigError) return json(503, { error: "remote MCP is not configured" });
    throw e;
  }
  const execute = deps.execute ?? stateExecutor(env);
  if (!verifier || !execute) return json(503, { error: "remote MCP is not configured" });
  // Early reject on a declared oversize body, before verifying the token.
  const declared = req.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > MAX_BODY)) return json(413, { error: "request too large" });

  const claims = await verifier.verify(req).catch(() => null);
  if (!claims || !/^[A-Za-z0-9._:@|-]{1,128}$/.test(claims.subject)) return json(401, { error: "unauthorized" }, challenge(req.headers.has("authorization") ? "invalid_token" : undefined));
  let principal: Principal;
  try {
    principal = { id: `remote:${claims.subject}`, capabilities: parseCapabilities(claims.capabilities.replace(/\s+/g, ",").replace(/^,|,$/g, "") || undefined), transport: "http" };
    // D32: host identity only from the verified client id; origin only from the request URL the Worker received.
    const host = hostFromClientId(claims.clientId);
    if (host) principal.host = host;
    principal.origin = origin;
  } catch (e) {
    if (e instanceof CapabilityError) return json(403, { error: "insufficient capabilities" }, { "www-authenticate": `Bearer error="insufficient_scope", scope="longtail.read"` });
    throw e;
  }

  const server = new McpServer({ name: "longtail-exit-radar", version: "0.2.0" }, { jsonSchemaValidator: new CfWorkerJsonSchemaValidator() });
  for (const t of toolsFor(principal)) {
    const run = (args: unknown) => execute({ principal: { id: principal.id, capabilities: [...principal.capabilities], ...(principal.host ? { host: principal.host } : {}) }, origin, tool: t.name, args });
    if (t.name === REPORT_TOOL) {
      // MCP Apps (Phase 1): same capability check and provider path; adds the ui:// resource,
      // _meta.ui.resourceUri, structuredContent and a text fallback.
      registerReportResource(server);
      registerReportTool(server, { description: `[${t.capability}] ${t.description}`, inputSchema: t.schema, annotations: t.annotations }, run);
      continue;
    }
    server.registerTool(t.name, { description: `[${t.capability}] ${t.description}`, inputSchema: t.schema, annotations: t.annotations }, async (args: unknown) => {
      const r = await run(args);
      return { isError: !r.ok, content: [{ type: "text" as const, text: JSON.stringify(r, null, 2) }] };
    });
  }
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true }) // no sessionIdGenerator: stateless;
  await server.connect(transport);
  // Enforce the limit on the bytes actually received, then hand the transport an
  // equivalent request carrying the buffered body.
  let body: Uint8Array<ArrayBuffer> | null;
  try {
    body = await readLimitedBody(req);
  } catch (e) {
    if (e instanceof BodyTooLargeError) return json(413, { error: "request too large" });
    throw e;
  }
  const headers = new Headers(req.headers);
  headers.delete("content-length");
  return transport.handleRequest(new Request(req.url, { method: req.method, headers, ...(body ? { body } : {}) }));
}

function stateExecutor(env: McpHttpEnv): ((call: StateCall) => Promise<ToolResult>) | null {
  const ns = env.MCP_STATE;
  if (!ns) return null;
  return async (call) => {
    const res = await ns.get(ns.idFromName(MCP_STATE_NAME)).fetch("https://mcp-state.internal/call", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(call) });
    if (!res.ok) return { ok: false, tool: call.tool, code: "internal", error: `research state unavailable (${res.status})` };
    return (await res.json()) as ToolResult;
  };
}
