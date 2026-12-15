import { BadRequestError, buildTokenReport } from "./api/token.ts";
import { BadSortError, buildRadar, sortCandidates } from "./radar/scan.ts";
import { resolveToken } from "./resolve/token.ts";
import { MiniMaxClient } from "./agent/llm.ts";
import { DEFAULT_RESEARCH_MODEL, runResearch } from "./agent/research.ts";
import { parseCriteria, SelectionError, validateMint, type SelectionInput } from "./agent/select.ts";
import { SolanaRpc } from "./solana/mint.ts";
import { CoinGeckoClient } from "./sources/coingecko.ts";
import { JupiterClient } from "./sources/jupiter.ts";
import { researchGate, type LimiterEnv } from "./ratelimit/limiter.ts";
import { handleMcp, MCP_PATH, PRM_PATHS, protectedResourceMetadata, type McpHttpEnv } from "./mcp/http.ts";
import { handleApprovals, type ApprovalWebEnv } from "./harness/humanApproval.ts";
import { stateHumanBackend } from "./mcp/state.ts";

/** Workers static assets binding (dist/). */
export interface AssetsBinding {
  fetch(req: Request): Promise<Response>;
}

/** Worker secrets / vars. Never exposed to the browser. */
export interface Env extends LimiterEnv, McpHttpEnv, ApprovalWebEnv {
  ASSETS?: AssetsBinding;
  COINGECKO_API_KEY: string;
  COINGECKO_BASE_URL?: string;
  JUPITER_API_KEY?: string;
  SOLANA_RPC_URL?: string;
  MINIMAX_API_KEY?: string;
  MINIMAX_BASE_URL?: string;
  MINIMAX_MODEL?: string;
  /** Model for /api/research (default DEFAULT_RESEARCH_MODEL). */
  MINIMAX_RESEARCH_MODEL?: string;
}

/** Research LLM call timeout (per attempt). */
export const LLM_TIMEOUT_MS = 90_000;

const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra },
  });

const isApiPath = (p: string) => p === "/api" || p.startsWith("/api/");

export type Deps = ReturnType<typeof makeDeps>;

/**
 * Clients live for the isolate's lifetime so the TTL cache and per-source request
 * spacing are shared across requests. Keyed by the env object Workers passes to
 * fetch (stable within an isolate); a WeakMap avoids holding a stale env.
 */
const depsCache = new WeakMap<Env, Deps>();
export function depsFor(env: Env): Deps {
  let d = depsCache.get(env);
  if (!d) {
    d = makeDeps(env);
    depsCache.set(env, d);
  }
  return d;
}

export function makeDeps(env: Env) {
  if (!env.COINGECKO_API_KEY) throw new Error("COINGECKO_API_KEY is not configured");
  return {
    cg: new CoinGeckoClient({ apiKey: env.COINGECKO_API_KEY, baseUrl: env.COINGECKO_BASE_URL }),
    rpc: new SolanaRpc({ url: env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com" }),
    jupiter: new JupiterClient({ apiKey: env.JUPITER_API_KEY }),
    llm: env.MINIMAX_API_KEY
      ? new MiniMaxClient({ apiKey: env.MINIMAX_API_KEY, baseUrl: env.MINIMAX_BASE_URL, model: env.MINIMAX_MODEL, timeoutMs: LLM_TIMEOUT_MS })
      : null,
    researchLlm: env.MINIMAX_API_KEY
      ? new MiniMaxClient({ apiKey: env.MINIMAX_API_KEY, baseUrl: env.MINIMAX_BASE_URL, model: env.MINIMAX_RESEARCH_MODEL || DEFAULT_RESEARCH_MODEL, timeoutMs: LLM_TIMEOUT_MS })
      : null,
  };
}

export async function handle(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  // Remote MCP (D28): Auth0-verified Streamable HTTP endpoint and its OAuth resource metadata.
  if (url.pathname === MCP_PATH) return handleMcp(req, env);
  // D32: independent human approval channel (browser, separate Auth0 web login). Fails closed when unconfigured.
  if (url.pathname === "/approvals" || url.pathname.startsWith("/approvals/")) return (await handleApprovals(req, env, env.MCP_STATE ? { backend: stateHumanBackend(env.MCP_STATE) } : null))!;
  if (PRM_PATHS.includes(url.pathname)) return req.method === "GET" ? protectedResourceMetadata(req, env) : json({ error: "method not allowed" }, 405);
  // Non-API paths are static assets (SPA fallback is configured in wrangler.jsonc).
  // In production Cloudflare serves them before the Worker runs; this covers direct calls.
  if (!isApiPath(url.pathname)) return env.ASSETS ? env.ASSETS.fetch(req) : json({ error: "not found" }, 404);
  if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
  try {
    const m = url.pathname.match(/^\/api\/token\/([^/]+)$/);
    if (m) return json(await buildTokenReport(decodeURIComponent(m[1]!), depsFor(env)));
    if (url.pathname === "/api/radar") {
      const sort = url.searchParams.get("sort");
      const order = url.searchParams.get("order") ?? "desc";
      // Validate before spending any upstream request.
      if (sort !== null) sortCandidates([], sort, order);
      const report = await buildRadar({ cg: depsFor(env).cg });
      if (sort !== null) report.candidates = sortCandidates(report.candidates, sort, order);
      return json(report);
    }
    if (url.pathname === "/api/research") {
      // Validate all input before any upstream request.
      const mint = url.searchParams.get("mint");
      const input: SelectionInput = mint !== null ? { kind: "mint", mint: validateMint(mint) } : { kind: "criteria", criteria: parseCriteria(url.searchParams) };
      // Rate limit before any upstream request (fails closed; see D23).
      const gate = await researchGate(req, env);
      if (!gate.ok) return json(gate.body, gate.status, gate.retryAfterSec ? { "retry-after": String(gate.retryAfterSec) } : {});
      const d = depsFor(env);
      return json(await runResearch(input, { cg: d.cg, llm: d.researchLlm }));
    }
    if (url.pathname === "/api/resolve") {
      const q = url.searchParams.get("q") ?? "";
      return json(await resolveToken(q, depsFor(env).cg));
    }
    return json({ error: "not found" }, 404);
  } catch (e) {
    if (e instanceof BadRequestError || e instanceof BadSortError || e instanceof SelectionError) return json({ error: e.message }, 400);
    // Never echo internals that could include configuration.
    return json({ error: "internal error" }, 500);
  }
}

export default { fetch: handle };
