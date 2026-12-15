/**
 * Capture trimmed radar fixtures (local dev only; keys from .env via the secure transport).
 * Discovery pages are trimmed to 6 pools; tokens/multi is requested for exactly their mints.
 */
import { writeFileSync } from "node:fs";
import { isRadarExcluded } from "../src/radar/scan.ts";
import { transportRequest } from "../src/sources/transport.ts";

const CG = "https://pro-api.coingecko.com/api/v3/onchain/networks/solana";
const key = process.env.COINGECKO_API_KEY?.trim();
const get = async (path: string, query: Record<string, string> = {}) =>
  (await transportRequest<any>({ method: "GET", url: `${CG}${path}`, query }, { source: "coingecko", credential: key })).body;
const save = (name: string, body: unknown) => {
  writeFileSync(`test/fixtures/${name}.json`, JSON.stringify(body, null, 2) + "\n");
  console.log("saved", name);
};
const mintOf = (id: string | undefined) => (id ?? "").replace(/^solana_/, "");

const mints = new Set<string>();
for (const feed of ["trending_pools", "new_pools"]) {
  const b = await get(`/${feed}`, { page: "1", include: "base_token,quote_token" });
  const data = (b.data ?? []).slice(0, 6);
  const used = new Set<string>();
  for (const p of data) for (const side of ["base_token", "quote_token"]) used.add(mintOf(p.relationships?.[side]?.data?.id));
  const included = (b.included ?? []).filter((t: any) => used.has(mintOf(t.id)));
  save(`cg_discover_${feed}`, { data, included });
  for (const m of used) if (m && !isRadarExcluded(m)) mints.add(m);
}
save("cg_tokens_multi", await get(`/tokens/multi/${[...mints].slice(0, 30).join(",")}`));
