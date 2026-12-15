/**
 * API payloads for UI tests, produced by the real backend builders over recorded fixtures,
 * so the UI is tested against the exact response shapes (no hand-written market data).
 */
import { buildTokenReport, type TokenDeps, type TokenReport } from "../../src/api/token.ts";
import { buildFactSheet } from "../../src/agent/facts.ts";
import { DISCLAIMER, LIMITATIONS, type ResearchReport } from "../../src/agent/research.ts";
import { evidence } from "../../src/evidence/build.ts";
import { buildRadar, type RadarReport } from "../../src/radar/scan.ts";
import { parseMintAccount } from "../../src/solana/mint.ts";
import { CoinGeckoClient, parsePool, parseToken, parseTokenInfo } from "../../src/sources/coingecko.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BONK, fakeClock } from "./fixtures.ts";

/** cwd-based reader: under jsdom, import.meta.url is not a file: URL. */
const fx = (name: string): any => JSON.parse(readFileSync(join(process.cwd(), "test/fixtures", `${name}.json`), "utf8"));

const SOL = "So11111111111111111111111111111111111111112";
const T0 = "2026-12-12T00:00:00.000Z";
const P = (source: any) => [{ source, requestUrl: "https://example.invalid/x", fetchedAt: T0, fromCache: false }];

export async function radarReport(): Promise<RadarReport> {
  const clock = fakeClock();
  const TRENDING = fx("cg_discover_trending_pools");
  const NEW = fx("cg_discover_new_pools");
  const MULTI = fx("cg_tokens_multi");
  const fetchImpl = async (raw: string) => {
    const u = new URL(raw);
    const p = u.pathname;
    const first = (u.searchParams.get("page") ?? "1") === "1";
    let body: unknown;
    if (p.endsWith("/trending_pools")) body = first ? TRENDING : { data: [] };
    else if (p.endsWith("/new_pools")) body = first ? NEW : { data: [] };
    else if (p.includes("/tokens/multi/")) {
      const mints = decodeURIComponent(p.split("/tokens/multi/")[1]!).split(",");
      body = { data: MULTI.data.filter((d: any) => mints.includes(d.attributes.address)) };
    } else if (/\/tokens\/[^/]+\/pools$/.test(p)) {
      const mint = p.split("/tokens/")[1]!.split("/")[0]!;
      const src = fx("cg_token_pools").data;
      body = {
        data: [0, 1, 2].map((i) => {
          const q = structuredClone(src[i % src.length]);
          q.attributes.address = `${mint.slice(0, 8)}Pool${i}`;
          q.relationships.base_token.data.id = `solana_${mint}`;
          q.relationships.quote_token.data.id = `solana_${SOL}`;
          return q;
        }),
      };
    } else return new Response("{}", { status: 599 });
    return new Response(JSON.stringify(body), { status: 200 });
  };
  const cg = new CoinGeckoClient({ apiKey: "ui-test-key", fetchImpl, now: clock.now, sleep: clock.sleep });
  return buildRadar({ cg, now: clock.now, limits: { maxCandidates: 6 } });
}

function tokenDeps(over: Partial<TokenDeps> = {}): TokenDeps {
  return {
    rpc: { mintFacts: async () => evidence(parseMintAccount(BONK, fx("rpc_mint_spl_bonk")), "rpc_observation", P("solana_rpc")) },
    cg: {
      token: async () => evidence(parseToken(fx("cg_token")), "aggregator_report", P("coingecko")),
      tokenInfo: async () => evidence(parseTokenInfo(fx("cg_token_info")), "aggregator_report", P("coingecko")),
      tokenPools: async () => evidence({ pools: fx("cg_token_pools").data.map(parsePool), pagesFetched: 1, truncated: false }, "aggregator_report", P("coingecko")),
    },
    jupiter: { order: async () => ({ ok: true, body: fx("jup_order_bonk_usdc"), provenance: P("jupiter")[0]! }) },
    rungsUsd: [100, 1000],
    now: () => new Date(T0),
    ...over,
  };
}

/** Full report with a quoted ladder. */
export const tokenReport = (): Promise<TokenReport> => buildTokenReport(BONK, tokenDeps());

/** Every CoinGecko source fails: price/TVL/volume/pools unavailable; mint not quoted. */
export const tokenReportMissing = (): Promise<TokenReport> => {
  const fail = async () => {
    throw new Error("HTTP 429");
  };
  return buildTokenReport(BONK, tokenDeps({ cg: { token: fail, tokenInfo: fail, tokenPools: fail } }));
};

/** Jupiter refuses every rung: ladder falls back to screening_only. */
export const tokenReportScreening = (): Promise<TokenReport> =>
  buildTokenReport(BONK, tokenDeps({ jupiter: { order: async () => ({ ok: false, status: 400, body: fx("jup_order_bad_mint.error"), provenance: P("jupiter")[0]! }) as any } }));

export async function researchReport(status: ResearchReport["status"]): Promise<ResearchReport> {
  const tr = await tokenReport();
  const facts = status === "no_candidate" ? [] : buildFactSheet(tr);
  const id = (re: RegExp) => facts.find((f) => re.test(f.label))!.id;
  const interpretation =
    status === "complete"
      ? {
          executiveSummary: [{ text: `Reported TVL is ${facts.find((f) => f.id === id(/^Total reported TVL/))!.display}.`, factIds: [id(/^Total reported TVL/)] }],
          liquidityStructure: [{ text: "Liquidity is spread over several fetched pools.", factIds: [id(/^Top-1 pool share of TVL/), id(/^Effective number of pools by TVL/)] }],
          tradingActivity: [{ text: "Historical activity is reported for the last 24 hours.", factIds: [] }],
          riskAndDataQuality: [{ text: "Exit depth was not measured.", factIds: [] }],
          researchConclusion: [{ text: "Further evidence is needed before drawing conclusions.", factIds: [] }],
          uncertainties: ["Router depth is unknown."],
          furtherData: ["Exit quotes at several sizes."],
          model: "MiniMax-M2.7",
          attempts: 1,
        }
      : null;
  return {
    status,
    generatedAt: T0,
    disclaimer: DISCLAIMER,
    selection: { mode: "mint", mint: status === "no_candidate" ? null : BONK, explanation: status === "no_candidate" ? "No radar candidate matched the criteria." : "Mint supplied by the user.", criteria: null, radarCandidate: null, evaluated: [] },
    facts,
    interpretation,
    interpretationIssues: status === "facts_only" ? ["attempt 1: number 123 is not supported by any fact"] : [],
    dataQuality: { nullFacts: [], unresolved: [], notRequested: [{ field: "mintFacts", source: "solana_rpc" }], notes: ["Pools truncated: no."] },
    sources: { mint: BONK, endpoints: [{ endpoint: "/onchain/networks/solana/tokens/{mint}", fetchedAt: T0, fromCache: false }], radarGeneratedAt: null, tokenReportGeneratedAt: T0 },
    limitations: [...LIMITATIONS],
  };
}
