/**
 * API capability probe (local Node dev script). Prints PASS / FAIL / UNKNOWN.
 * Credentials come from the environment and go through the secure transport:
 * header-only, allowlisted hosts, redirect: "error". Key values are never printed.
 *
 *   cp .env.example .env   # add keys
 *   npm run probe:apis
 */
import { resolveBaseUrl } from "../src/sources/hosts.ts";
import { SourceHttpError, transportRequest } from "../src/sources/transport.ts";
import type { SourceId } from "../src/evidence/types.ts";
import type { SourceRequest } from "../src/sources/types.ts";
import { parseOrder, type JupiterV2Order } from "../src/quotes/jupiterV2.ts";

const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const SOL = "So11111111111111111111111111111111111111112";

type Status = "PASS" | "FAIL" | "UNKNOWN";
const rows: { status: Status; name: string; http?: number; note?: string }[] = [];
const add = (status: Status, name: string, http?: number, note?: string) =>
  rows.push({ status, name, ...(http === undefined ? {} : { http }), ...(note ? { note } : {}) });

async function probe<T>(name: string, source: SourceId, req: SourceRequest, credential?: string): Promise<T | null> {
  try {
    const res = await transportRequest<T>(req, { source, credential });
    add("PASS", name, res.status);
    return res.body;
  } catch (e) {
    if (e instanceof SourceHttpError) add("FAIL", name, e.status);
    else add("UNKNOWN", name, undefined, (e as Error).name);
    return null;
  }
}

// --- CoinGecko (paid Pro host only) ---------------------------------------
const cgKey = process.env.COINGECKO_API_KEY?.trim();
if (!cgKey) {
  add("UNKNOWN", "CoinGecko", undefined, "COINGECKO_API_KEY not set");
} else {
  const base = resolveBaseUrl("coingecko", process.env.COINGECKO_BASE_URL, "https://pro-api.coingecko.com/api/v3");
  const get = (name: string, path: string) => probe<any>(name, "coingecko", { method: "GET", url: `${base}${path}` }, cgKey);
  await get("CG auth (/ping)", "/ping");
  const usage = await get("CG /key", "/key");
  if (usage) add("PASS", "CG plan", undefined, `plan=${String(usage.plan)} rate_limit_rpm=${String(usage.rate_limit_request_per_minute)}`);
  await get("CG /coins/markets", "/coins/markets?vs_currency=usd&per_page=1");
  await get("CG onchain token", `/onchain/networks/solana/tokens/${BONK}`);
  await get("CG onchain token info", `/onchain/networks/solana/tokens/${BONK}/info`);
  const pools = await get("CG onchain token pools", `/onchain/networks/solana/tokens/${BONK}/pools`);
  await get("CG onchain trending pools", "/onchain/networks/solana/trending_pools");
  await get("CG onchain new pools", "/onchain/networks/solana/new_pools");
  await get("CG onchain megafilter", "/onchain/pools/megafilter?networks=solana");
  const pool: string | undefined = pools?.data?.[0]?.attributes?.address;
  if (pool) {
    await get("CG onchain pool trades", `/onchain/networks/solana/pools/${pool}/trades`);
    await get("CG onchain pool OHLCV (day)", `/onchain/networks/solana/pools/${pool}/ohlcv/day`);
  } else {
    add("UNKNOWN", "CG pool trades / OHLCV", undefined, "no pool address resolved");
  }
}

// --- GeckoTerminal public (dev fallback only) -----------------------------
await probe("GeckoTerminal public token pools", "geckoterminal", {
  method: "GET",
  url: `https://api.geckoterminal.com/api/v2/networks/solana/tokens/${BONK}/pools`,
});

// --- Jupiter Swap API V2 /order (read-only: no taker) ---------------------
const jupKey = process.env.JUPITER_API_KEY?.trim();
const orderReq: SourceRequest = {
  method: "GET",
  url: "https://api.jup.ag/swap/v2/order",
  query: { inputMint: BONK, outputMint: SOL, amount: "1000000000" },
};
async function jupiter(name: string, key: string | undefined) {
  const body = await probe<JupiterV2Order>(name, "jupiter", orderReq, key);
  if (!body) return;
  try {
    const r = parseOrder(body, { notionalUsd: 0, inAmountRaw: "1000000000", quotedAt: new Date().toISOString() });
    add("PASS", `${name}: transaction is null`, undefined, `router=${r.router} hops=${r.routeHops} priceImpactFraction=${r.priceImpact} contextSlot=${r.contextSlot ?? "absent"}`);
  } catch (e) {
    add("FAIL", `${name}: transaction is null`, undefined, (e as Error).name);
  }
}
if (jupKey) {
  await jupiter("Jupiter V2 /order (x-api-key)", jupKey);
} else {
  add("UNKNOWN", "Jupiter V2 /order (x-api-key)", undefined, "JUPITER_API_KEY not set");
  await jupiter("Jupiter V2 /order (keyless, 0.5 RPS)", undefined);
}

// --- Solana RPC (POST) -----------------------------------------------------
await probe("Solana RPC getAccountInfo (POST)", "solana_rpc", {
  method: "POST",
  url: process.env.SOLANA_RPC_URL?.trim() || "https://api.mainnet-beta.solana.com",
  body: { jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [BONK, { encoding: "jsonParsed" }] },
});

// --- Research agent provider ----------------------------------------------
add(process.env.MINIMAX_API_KEY?.trim() ? "PASS" : "UNKNOWN", "MINIMAX_API_KEY configured", undefined, "presence only; not called");

for (const r of rows) console.log(`${r.status.padEnd(8)} ${r.name.padEnd(42)} ${r.http ?? ""} ${r.note ?? ""}`);
