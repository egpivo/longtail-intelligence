/** Local dev: print a token report. Usage: npm run token -- <mint> [--rungs 100,1000] */
import { buildTokenReport } from "../src/api/token.ts";
import { makeDeps } from "../src/worker.ts";

const [mint, flag, rungs] = process.argv.slice(2);
if (!mint) {
  console.error("usage: npm run token -- <mint> [--rungs 100,1000,10000]");
  process.exit(1);
}
const deps = makeDeps({
  COINGECKO_API_KEY: process.env.COINGECKO_API_KEY ?? "",
  COINGECKO_BASE_URL: process.env.COINGECKO_BASE_URL,
  JUPITER_API_KEY: process.env.JUPITER_API_KEY,
  SOLANA_RPC_URL: process.env.SOLANA_RPC_URL,
} as any);
const report = await buildTokenReport(mint, { ...deps, ...(flag === "--rungs" && rungs ? { rungsUsd: rungs.split(",").map(Number) } : {}) });
console.log(JSON.stringify(report, null, 2));
