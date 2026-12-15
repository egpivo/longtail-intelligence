# Architecture

TypeScript-first, single repository.

## Runtime (D7, accepted)
- **Production:** Cloudflare Workers. A Vite + React SPA is served as static assets; `/api/*` routes run in the Worker.
- **Local development:** Node.js 22 for scripts only (`npm run probe:apis`, tests). Node isn't a production runtime.
- **Secrets:** Worker secrets (`wrangler secret put COINGECKO_API_KEY`, `JUPITER_API_KEY`, `MINIMAX_API_KEY`); `.env` locally. Never `VITE_`-prefixed, so never in the browser bundle. CI holds no secrets.
- **Portability:** the transport uses only Web-standard APIs (`fetch`, `crypto.subtle`, `URL`, `AbortSignal`), which run unchanged on Workers and Node.

```
                 ┌──────────────────────────── UI (React, G2) ───────────────────────────┐
                 │  Radar table · Token page (pools, concentration, exit ladder) · Report │
                 └───────────────▲──────────────────────────────────▲────────────────────┘
                                 │ JSON (Evidence<T>)               │ streamed report
┌──────────────── server ────────┴──────────────────────────────────┴────────────────────┐
│  A. radar/       scan.ts: trending/new pools → mints → tokens/multi + token pools (G2.1)│
│  B. liquidity/   concentration(), turnover(); poolMetrics.ts shared by radar + token    │
│  C. quotes/      exit ladder over Jupiter V2 /order (no taker); screening_only fallback │
│  D. solana/      read-only RPC mint facts                                               │
│  E. agent/       research agent (G2.2): select → facts → MiniMax → validated report     │
│  evidence/       Evidence<T>, Provenance, Claim, Unresolved                             │
│  resolve/        mint passthrough; symbol → candidates (never auto-selected)            │
│  api/token.ts    GET /api/token/:mint → TokenReport; worker.ts routes (G1)              │
│  sources/        typed SourceRequest (GET | POST) → transport.ts                        │
│                  host allowlist + header-only keys + redirect:error (hosts.ts)          │
│                  client.ts: per-source spacing + TTL cache (G1)                         │
└─────────────────────────────────────────────────────────────────────────────────────────┘
```

## Flow
1. **Radar (no LLM), `GET /api/radar`** (`src/radar/scan.ts`):
   1. Discovery: `trending_pools` and `new_pools` (page 1 each by default, `include=base_token,quote_token`). Pools are de-duplicated by address. Both sides of each pool become candidate mints unless the mint is in `RADAR_EXCLUDED_MINTS` (quote assets WSOL/USDC/USDT and verified BTC wrappers WBTC, tBTC, xBTC, cbBTC, zBTC; by mint, never by symbol; D17).
   2. Selection: round-robin across feeds (trending[0], new[0], trending[1], …), skipping mints already taken, up to `maxCandidates` (default 30; D18). The overflow count is reported, never dropped silently. `selectionOrder` is the default list order; `discoveryOrder` (first seen while reading feeds) is kept separately.
   3. Enrichment: `tokens/multi` in chunks of 30 (name, symbol, price, total reserve, 24h volume), then `tokenPools(mint, 1 page)` per candidate → `poolMetrics()` (the same code as Token Detail).
   4. No Jupiter quotes and no RPC: those run only in Token Detail.
   - **Request bound:** `2 × discoveryPages + ceil(maxCandidates/30) + maxCandidates × poolPages` = **33** at defaults, **108** at the hard ceilings (3 / 50 / 2). Requests run sequentially through the per-isolate CoinGecko client (150 ms spacing, 60 s TTL cache), so concurrency is 1 and repeat runs within a minute hit the cache. Live run: 33 requests, ~13 s.
   - Sorting: `?sort=<field>&order=asc|desc`, one field at a time, nulls last. Fields: `selectionOrder`, `discoveryOrder`, `discoverySource`, `tvl`, `volumeH24`, `top1TvlShare`, `effectivePoolsTvl`, `turnoverH24`. Unknown fields return 400 before any upstream call. **Sorting reorders only the selected, enriched candidates; `sort=tvl` is not a top-30 by TVL over every eligible mint** (also stated in the response `caveats`).
2. **Deep dive (user-triggered)**: agent receives token mint or question → proposes plan (rungs, quote assets) → user confirms (Crypto Labs pattern) → tools run → report.
3. **Report**: claims, each with status `supported | partial | unresolved`, evidence links, timestamps, and a mandatory *Limitations* section.

## Research Agent (G2.2): `GET /api/research`

```
/api/research?mint=…           ─┐
/api/research?minTvlUsd=…&…    ─┤
                                ▼
 select.ts   by mint (radar skipped) │ criteria over /api/radar candidates (thresholds + one sort; null never passes)
                                ▼
 research.ts liquidityOnlyTokenReport = buildTokenReport with refusing RPC/Jupiter stubs (D19): CoinGecko only
                                ▼
 facts.ts    fact sheet F1…Fn: identity, liquidity, activity, coverage; values + pre-formatted displays; null → "unavailable"
                                ▼
 research.ts one MiniMax call (M2.7 default, 8000 tokens, 90 s), JSON only; ≤2 attempts with validator feedback (D20, D21)
                                ▼
 report.ts   validate: schema, fact ids exist; every numeric EXPRESSION (sign, currency, number, %, magnitude,
             unit) equals one in the DISPLAY of a cited TRUSTED fact (labels and untrusted facts such as token
             name never authorise numbers); no qualifiers (about/over/~), no leftover digits, no spelled-out
             quantities or fractions; addresses only from a cited trusted fact's display or label;
             uncertainties/furtherData carry no numbers or addresses; no URLs; no recommendations
             (imperatives "Buy X", "you should…", "consider selling…", price targets)
                                ▼
 ResearchReport { status complete | facts_only | no_candidate, selection, facts, interpretation | null,
                  interpretationIssues, dataQuality (deterministic), sources, limitations, disclaimer }
```

- **No tool-calling loop.** Retrieval is deterministic code; the model only writes prose over the fact sheet. That makes the request budget fixed and testable: criteria mode ≤ 33 radar + 5 token-detail CoinGecko requests + ≤ 2 LLM calls; mint mode ≤ 5 + 2.
- **Untrusted text.** Token name/symbol are facts flagged `untrusted`; the data block is JSON with `<` escaped as `\u003c`, so metadata cannot close the block or reach the system prompt.
- **Facts vs interpretation.** `facts`, `dataQuality` and `sources` are deterministic; only `interpretation` is model text, and it is dropped (`facts_only`) if validation fails twice or the LLM is unavailable.
- **Typed refusals (D19):** the RPC/Jupiter stubs throw `NotRequestedError` and count refusals; gaps they cause are reported under `dataQuality.notRequested`, separate from upstream failures in `dataQuality.unresolved`.
- **Validator limits:** ordinary words "one"/"single" and ordinals ("first pool", "third-largest pool") are allowed; fixed vocabulary "24h", "24-hour", "top-1", "top 1", "1/HHI" is not treated as a claim. Recommendation detection is pattern-based: neutral terms ("buy-side pressure", "buy and sell trades", "consider the truncation") pass; unusual advice phrasing may still slip through.
- **Not checked by the validator:** whether a correctly quoted number is attributed to the right concept (e.g. calling a fetched-pool share "token-level"). Each statement lists its fact ids so a reader can check.
- No Jupiter, no RPC, no wallet, no transactions, no score.

## Research tools (D25)
Deterministic tools over Token Detail output, with no requests: `src/agent/tools/quoteAudit.ts` (Tool A, quote quality), `marketSurface.ts` (Tool B, market-formation stages), and `executionFacts.ts` (facts for the existing validator). They are not wired to an endpoint; see [RESEARCH_TOOLS.md](RESEARCH_TOOLS.md).

## LLM provider (D6)
MiniMax, called server-side from the Worker. The agent depends on a provider-neutral interface (chat messages + tool definitions + tool-call results), not on a vendor SDK. The MiniMax host `api.minimaxi.com` is in the credential allowlist (verified 2026-12-12, see API_CAPABILITIES); client: `src/agent/llm.ts`. The LLM never computes numbers: every figure in a report comes from a deterministic tool result.

## Safety boundaries
- No signing, no transaction submission, no wallet in MVP.
- Jupiter V2 `/order` is called without `taker`; a response with a non-null `transaction` is rejected. No `/execute` or `/build` client exists.
- Quote TTL short (≤30s cache); report shows quote time, and slot when supplied (V2 doesn't document `contextSlot`).
- Credential policy in `src/sources/hosts.ts`: CoinGecko key → `pro-api.coingecko.com` only; Jupiter key → `api.jup.ag` only; `redirect: "error"`; no keys in URLs, provenance, errors or logs.
- `screening_only` mode when Jupiter fails: ladder section shows "no quote evidence", nothing estimated.

## Frontend (G2.3, D22)
```
web/
  api.ts            service layer: getRadar(sort, order), getToken(mint), getResearch(mint); ApiError; no retries
  format.ts         display only (USD/percent/raw units); unavailable -> "—", never 0
  router.tsx        pushState router: / · /token/:mint · /token/:mint/research
  components/ui.tsx Section, Val, LevelBadge, Bar, ProvenanceList, UnresolvedList, states
  pages/            RadarPage, TokenPage (TokenView), ResearchPage (ResearchView)
```
- Types come from the backend (`import type`), so the bundle contains no server code.
- Radar sorting maps column headers to the backend `SORT_FIELDS` and refetches `/api/radar?sort=&order=`. Price and pool count are not sortable because the API does not sort them. There are no filters because the API has none.
- Token page sections: overview (reported price/TVL/volume, RPC mint facts), liquidity structure (concentration, turnover, pool table), exit ladder (quoted table, or a "screening only / not measured" note), and data quality (unresolved, provenance, scope).
- Research page: idle → explicit "Generate" → loading (elapsed timer; no cancel button, because the Worker has no server-side cancellation) → `complete` / `facts_only` / `no_candidate`, or an error with no automatic retry. Fact-ID chips scroll to and highlight their fact rows.
- Local dev: `npm run dev:api` (Node wrapper around the Worker `handle()`, keys from `.env`) + `npm run dev:web` (Vite, proxies `^/api/`).

## Routing research harness and MCP provider (D26, D27; local only)
`src/routing/` is an LLM-free matched router leave-one-out harness on Jupiter V2 `/order`: A1, then each router excluded via `excludeRouters` in seeded random order, then A2. It reports LOO bps and fallback ratio and keeps rejected sets visible ([ROUTING_HARNESS.md](ROUTING_HARNESS.md)). `src/mcp/` exposes it, together with radar discovery and journal evidence, through one `ResearchProvider` that does fail-closed capability checks, strict schemas, limits and a principal-scoped journal. The local host is stdio (`npm run mcp:stdio`); the remote host is a boundary interface only ([MCP.md](MCP.md)). Neither is imported by the Worker, and the existing endpoints are unchanged.

## Deployment
Cloudflare Workers via wrangler (G2.4). Entry `src/entry.ts` exports only the fetch handler and the `ResearchRateLimiter` Durable Object; routing lives in `src/worker.ts`. Static assets serve `dist/` with SPA fallback, and `/api/*` always runs the Worker. `/api/research` passes a fail-closed, cross-isolate rate limit (`src/ratelimit/`, D23) before any upstream call. Details: [DEPLOYMENT.md](DEPLOYMENT.md). CI (`.github/workflows/ci.yml`) runs `npm ci`, typecheck and tests on Node 22 with no secrets.
