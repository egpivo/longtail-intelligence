/**
 * Local dev: run the research agent. Never prints keys.
 * Usage: npm run research -- --mint <mint>
 *        npm run research -- [--minTvlUsd 50000] [--maxTop1TvlShare 0.6] [--feed new_pools] [--sort tvl --order desc]
 */
import { runResearch } from "../src/agent/research.ts";
import { parseCriteria, validateMint } from "../src/agent/select.ts";
import { makeDeps } from "../src/worker.ts";

const argv = process.argv.slice(2);
const q = new URLSearchParams();
for (let i = 0; i < argv.length; i += 2) q.set(argv[i]!.replace(/^--/, ""), argv[i + 1] ?? "");
const d = makeDeps({
  COINGECKO_API_KEY: process.env.COINGECKO_API_KEY ?? "",
  COINGECKO_BASE_URL: process.env.COINGECKO_BASE_URL,
  MINIMAX_API_KEY: process.env.MINIMAX_API_KEY,
  MINIMAX_BASE_URL: process.env.MINIMAX_BASE_URL,
  MINIMAX_MODEL: process.env.MINIMAX_MODEL,
  MINIMAX_RESEARCH_MODEL: process.env.MINIMAX_RESEARCH_MODEL,
} as any);
const mint = q.get("mint");
q.delete("mint");
const input = mint ? { kind: "mint" as const, mint: validateMint(mint) } : { kind: "criteria" as const, criteria: parseCriteria(q) };
console.log(JSON.stringify(await runResearch(input, { cg: d.cg, llm: d.researchLlm }), null, 2));
