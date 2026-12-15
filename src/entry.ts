/**
 * Cloudflare Worker entry module (wrangler.jsonc "main").
 * Workers treats every named export of the entry as an entrypoint, so this module
 * exports only the fetch handler and the Durable Object class. Routing lives in worker.ts.
 */
import { ResearchRateLimiter } from "./ratelimit/limiter.ts";
import { McpResearchState } from "./mcp/state.ts";
import { handle, type Env } from "./worker.ts";

export { ResearchRateLimiter, McpResearchState };
export default { fetch: (req: Request, env: Env) => handle(req, env) };
