/**
 * Local dev only: serve the Worker's fetch handler on http://127.0.0.1:8787 so the Vite dev
 * server can proxy /api to it. Same code path as production (src/worker.ts handle()).
 * Keys come from .env and never leave this process. Binds to loopback only.
 */
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { MemoryDoNamespace } from "../src/ratelimit/memory.ts";
import { handle, type Env } from "../src/worker.ts";

// One env object for the process: the Worker caches clients per env (TTL cache + spacing).
const env: Env = {
  COINGECKO_API_KEY: process.env.COINGECKO_API_KEY ?? "",
  ...(process.env.COINGECKO_BASE_URL ? { COINGECKO_BASE_URL: process.env.COINGECKO_BASE_URL } : {}),
  ...(process.env.JUPITER_API_KEY ? { JUPITER_API_KEY: process.env.JUPITER_API_KEY } : {}),
  ...(process.env.SOLANA_RPC_URL ? { SOLANA_RPC_URL: process.env.SOLANA_RPC_URL } : {}),
  ...(process.env.MINIMAX_API_KEY ? { MINIMAX_API_KEY: process.env.MINIMAX_API_KEY } : {}),
  ...(process.env.MINIMAX_BASE_URL ? { MINIMAX_BASE_URL: process.env.MINIMAX_BASE_URL } : {}),
  ...(process.env.MINIMAX_MODEL ? { MINIMAX_MODEL: process.env.MINIMAX_MODEL } : {}),
  ...(process.env.MINIMAX_RESEARCH_MODEL ? { MINIMAX_RESEARCH_MODEL: process.env.MINIMAX_RESEARCH_MODEL } : {}),
  // Same limiter logic as production, in-process; per-run random hash key (never persisted).
  RESEARCH_LIMITER: new MemoryDoNamespace(),
  RATE_LIMIT_HASH_KEY: randomBytes(32).toString("hex"),
  ...(process.env.RESEARCH_LIMIT_PER_CLIENT ? { RESEARCH_LIMIT_PER_CLIENT: process.env.RESEARCH_LIMIT_PER_CLIENT } : {}),
  ...(process.env.RESEARCH_LIMIT_GLOBAL ? { RESEARCH_LIMIT_GLOBAL: process.env.RESEARCH_LIMIT_GLOBAL } : {}),
  ...(process.env.RESEARCH_LIMIT_WINDOW_SEC ? { RESEARCH_LIMIT_WINDOW_SEC: process.env.RESEARCH_LIMIT_WINDOW_SEC } : {}),
};

createServer(async (req, res) => {
  const started = Date.now();
  const r = await handle(new Request(`http://127.0.0.1:8787${req.url ?? "/"}`, { method: req.method ?? "GET" }), env);
  res.writeHead(r.status, Object.fromEntries(r.headers));
  res.end(Buffer.from(await r.arrayBuffer()));
  // Path only; query strings are user input, not secrets, but keep logs minimal.
  console.log(`${req.method} ${(req.url ?? "").split("?")[0]} ${r.status} ${Date.now() - started}ms`);
}).listen(8787, "127.0.0.1", () => console.log("dev api on http://127.0.0.1:8787"));
