/** Local dev: print a radar report. Usage: npm run radar [-- --sort tvl --order desc] */
import { buildRadar, sortCandidates } from "../src/radar/scan.ts";
import { makeDeps } from "../src/worker.ts";

const args = process.argv.slice(2);
const opt = (k: string) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : undefined; };
const { cg } = makeDeps({ COINGECKO_API_KEY: process.env.COINGECKO_API_KEY ?? "", COINGECKO_BASE_URL: process.env.COINGECKO_BASE_URL } as any);
const r = await buildRadar({ cg });
const sort = opt("sort");
if (sort) r.candidates = sortCandidates(r.candidates, sort, opt("order") ?? "desc");
console.log(JSON.stringify(r, null, 2));
