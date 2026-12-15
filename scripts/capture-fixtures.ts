/**
 * Capture trimmed live API responses as test fixtures (local dev only).
 * Keys come from .env and go through the secure transport; nothing secret is
 * written. Arrays are trimmed to keep fixtures small.
 */
import { writeFileSync } from "node:fs";
import { transportRequest } from "../src/sources/transport.ts";
import type { SourceId } from "../src/evidence/types.ts";
import type { SourceRequest } from "../src/sources/types.ts";

const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const PYUSD = "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo"; // Token-2022
const CG = "https://pro-api.coingecko.com/api/v3";
const RPC = process.env.SOLANA_RPC_URL?.trim() || "https://api.mainnet-beta.solana.com";

const trim = (v: unknown, n = 3): unknown => {
  // Rows of numbers (e.g. OHLCV) are kept whole; only lists of records are shortened.
  if (Array.isArray(v)) return v.every((x) => typeof x === "number") ? v : v.slice(0, n).map((x) => trim(x, n));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, trim(x, n)]));
  return v;
};

async function save(name: string, source: SourceId, req: SourceRequest, credential?: string, n = 3) {
  try {
    const res = await transportRequest(req, { source, credential });
    writeFileSync(`test/fixtures/${name}.json`, JSON.stringify(trim(res.body, n), null, 2) + "\n");
    console.log("saved", name);
    return res.body as any;
  } catch (e) {
    const snippet = (e as { bodySnippet?: string }).bodySnippet ?? "";
    writeFileSync(`test/fixtures/${name}.error.json`, JSON.stringify({ error: String(e), status: (e as { status?: number }).status ?? null, body: snippet }, null, 2) + "\n");
    console.log("error", name, String(e).slice(0, 120));
    return null;
  }
}

const cg = process.env.COINGECKO_API_KEY?.trim();
const jup = process.env.JUPITER_API_KEY?.trim();
const g = (name: string, path: string, n = 3) => save(name, "coingecko", { method: "GET", url: `${CG}${path}` }, cg, n);

await g("cg_token", `/onchain/networks/solana/tokens/${BONK}`);
await g("cg_token_info", `/onchain/networks/solana/tokens/${BONK}/info`);
const pools = await g("cg_token_pools", `/onchain/networks/solana/tokens/${BONK}/pools`, 5);
await g("cg_trending_pools", "/onchain/networks/solana/trending_pools");
await g("cg_new_pools", "/onchain/networks/solana/new_pools");
await g("cg_megafilter", "/onchain/pools/megafilter?networks=solana");
await g("cg_search_pools_bonk", "/onchain/search/pools?query=BONK&network=solana&include=base_token,quote_token", 5);
await g("cg_token_pools_p2", `/onchain/networks/solana/tokens/${BONK}/pools?page=2`, 2);
await g("cg_token_unknown", `/onchain/networks/solana/tokens/11111111111111111111111111111111`);
const pool = pools?.data?.[0]?.attributes?.address;
if (pool) {
  await g("cg_pool_trades", `/onchain/networks/solana/pools/${pool}/trades`);
  await g("cg_pool_ohlcv_day", `/onchain/networks/solana/pools/${pool}/ohlcv/day`);
}
const j = (name: string, q: Record<string, string>) =>
  save(name, "jupiter", { method: "GET", url: "https://api.jup.ag/swap/v2/order", query: q }, jup, 10);
await j("jup_order_bonk_usdc", { inputMint: BONK, outputMint: USDC, amount: "100000000000" });
await j("jup_order_huge", { inputMint: BONK, outputMint: USDC, amount: "8000000000000000000" });
await j("jup_order_bad_mint", { inputMint: "11111111111111111111111111111111", outputMint: USDC, amount: "1000" });
const rpc = (name: string, mint: string) =>
  save(name, "solana_rpc", { method: "POST", url: RPC, body: { jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [mint, { encoding: "jsonParsed" }] } });
await rpc("rpc_mint_spl_bonk", BONK);
await rpc("rpc_mint_token2022_pyusd", PYUSD);
await rpc("rpc_account_missing", "11111111111111111111111111111112");
