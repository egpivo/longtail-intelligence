/**
 * Routing research CLI (router leave-one-out).
 *   npm run probe:routing -- --mint <MINT> --sizes 100,1000,10000 [--routers metis,jupiterz,dflow,okx]
 *     [--obs 1] [--seed 20260823] [--drift-bps 5] [--max-span-s 20] [--max-requests 60] [--out dir] [--live]
 * Without --live it prints the plan and request budget and sends nothing.
 * Read-only: Jupiter /order without `taker`; no transaction is built, signed or sent.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { JupiterV2QuoteAdapter } from "../src/routing/adapter.ts";
import { requestBudget, validateConfig } from "../src/routing/experiment.ts";
import { sellToUsdcInput } from "../src/routing/intent.ts";
import { buildReport, renderMarkdown, runExperiment } from "../src/routing/report.ts";
import { DEFAULT_CONFIG, type ExperimentConfig, type RouterId } from "../src/routing/types.ts";
import { CoinGeckoClient } from "../src/sources/coingecko.ts";

const { values: a } = parseArgs({
  options: {
    mint: { type: "string" },
    sizes: { type: "string", default: "100,1000,10000" },
    routers: { type: "string", default: DEFAULT_CONFIG.routers.join(",") },
    obs: { type: "string", default: String(DEFAULT_CONFIG.observationsPerSize) },
    seed: { type: "string", default: String(DEFAULT_CONFIG.seed) },
    "drift-bps": { type: "string", default: String(DEFAULT_CONFIG.maxDriftBps) },
    "max-span-s": { type: "string", default: String(DEFAULT_CONFIG.maxBracketSpanMs / 1000) },
    "max-requests": { type: "string", default: String(DEFAULT_CONFIG.maxRequests) },
    out: { type: "string", default: "routing-runs" },
    live: { type: "boolean", default: false },
  },
});

if (!a.mint) {
  console.error("--mint is required");
  process.exit(2);
}
const cfg: ExperimentConfig = {
  ...DEFAULT_CONFIG,
  routers: a.routers!.split(",").map((s) => s.trim()).filter(Boolean) as RouterId[],
  sizesUsd: a.sizes!.split(",").map(Number),
  observationsPerSize: Number(a.obs),
  seed: Number(a.seed),
  maxDriftBps: Number(a["drift-bps"]),
  maxBracketSpanMs: Number(a["max-span-s"]) * 1000,
  maxRequests: Number(a["max-requests"]),
};
validateConfig(cfg);
const budget = requestBudget(cfg);
console.log(`plan: ${cfg.sizesUsd.length} size(s) × ${cfg.observationsPerSize} obs × (2 baselines + ${cfg.routers.length} exclusions) = ${budget} Jupiter requests (+1 CoinGecko); limit ${cfg.maxRequests}`);
if (budget > cfg.maxRequests) {
  console.error(`request budget ${budget} exceeds --max-requests ${cfg.maxRequests}`);
  process.exit(2);
}
if (!a.live) {
  console.log("dry run: pass --live to send requests");
  process.exit(0);
}
if (!process.env.COINGECKO_API_KEY) {
  console.error("COINGECKO_API_KEY is required for the reference price");
  process.exit(2);
}

const cg = new CoinGeckoClient({ apiKey: process.env.COINGECKO_API_KEY });
let input;
try {
  input = await sellToUsdcInput(a.mint, cg);
} catch (e) {
  // Source errors carry status and URL only; no credentials.
  const st = (e as { status?: number }).status;
  console.error(`reference input unavailable: ${st ? `CoinGecko HTTP ${st}` : (e as Error).message}; no Jupiter request sent`);
  process.exit(1);
}
const run = await runExperiment(new JupiterV2QuoteAdapter({ apiKey: process.env.JUPITER_API_KEY }), input, cfg);
const report = buildReport(run);
const dir = join(a.out!, `${run.startedAt.replace(/[:.]/g, "")}_${a.mint.slice(0, 8)}`);
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "run.json"), JSON.stringify(run, null, 2));
writeFileSync(join(dir, "report.json"), JSON.stringify(report, null, 2));
writeFileSync(join(dir, "report.md"), renderMarkdown(report));
console.log(renderMarkdown(report));
console.log(`wrote ${dir}/{run.json,report.json,report.md}`);
