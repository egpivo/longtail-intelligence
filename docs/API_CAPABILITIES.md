# API Capability Audit

- **Verification date:** 2026-12-12
- **Method:** `npm run probe:apis` ([scripts/probe-apis.ts](../scripts/probe-apis.ts)), run by the Owner with a local `.env`. The key value was never printed, logged, or inspected; this document records only probe outcomes.
- **Supersedes:** the first G0 probe of the same date, which ran without a key and recorded every CoinGecko endpoint as UNKNOWN.
- **Re-run 2026-12-12 (owner review corrections):** the probe now goes through the secure transport ([src/sources/transport.ts](../src/sources/transport.ts)) and targets Jupiter Swap API **V2**. CoinGecko, GeckoTerminal and Solana RPC results were unchanged.

## Plan

| Field | Value returned by `GET /key` | Interpretation |
|---|---|---|
| Plan label | `Other` | Recorded verbatim. **Not confirmed as "Analyst."** The label doesn't map to a public plan name. |
| Rate limit | `500` requests/minute | Treat as the account-level ceiling; the transport layer should budget well below it. |
| Auth | PASS on the Pro host | Paid-plan path: `https://pro-api.coingecko.com/api/v3`, header `x-cg-pro-api-key`. The demo fallback in the probe wasn't needed. |

## Verified checks (CoinGecko, GeckoTerminal, Solana: all PASS, HTTP 200)

Test token: BONK (`DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263`). Pool for trades/OHLCV: first pool the token-pools call returned.

| # | Check | Endpoint | HTTP | Status |
|---|---|---|---|---|
| 1 | Authentication | `GET /ping` (Pro host, key header) | 200 | PASS |
| 2 | Plan + usage | `GET /key` | 200 | PASS |
| 3 | Market data | `GET /coins/markets?vs_currency=usd&per_page=1` | 200 | PASS |
| 4 | Onchain token | `GET /onchain/networks/solana/tokens/{mint}` | 200 | PASS |
| 5 | Onchain token info | `GET /onchain/networks/solana/tokens/{mint}/info` | 200 | PASS |
| 6 | Token pools | `GET /onchain/networks/solana/tokens/{mint}/pools` | 200 | PASS |
| 7 | Trending pools | `GET /onchain/networks/solana/trending_pools` | 200 | PASS |
| 8 | New pools | `GET /onchain/networks/solana/new_pools` | 200 | PASS |
| 9 | Onchain Megafilter | `GET /onchain/pools/megafilter?networks=solana` | 200 | PASS |
| 10 | Pool trades | `GET /onchain/networks/solana/pools/{pool}/trades` | 200 | PASS |
| 11 | Pool OHLCV | `GET /onchain/networks/solana/pools/{pool}/ohlcv/day` | 200 | PASS |
| 12 | GeckoTerminal public (dev fallback only) | `api.geckoterminal.com/api/v2/networks/solana/tokens/{mint}/pools` | 200 | PASS |
| 13 | Jupiter (legacy V1, superseded) | `lite-api.jup.ag/swap/v1/quote` | 200 | **Not a V2 verification.** V1 is no longer the integration target. |
| 14 | Solana RPC | `POST getAccountInfo` jsonParsed on the mint | 200 | PASS |

## Jupiter Swap API V2

Integration target: `GET https://api.jup.ag/swap/v2/order` ([docs](https://developers.jup.ag/docs/api-reference/swap/order)). It's called **without `taker`**, so the response is a quote with `transaction: null`. Nothing is signed, built, submitted or executed, and the parser rejects any response that carries a transaction.

| Check | Status | Evidence |
|---|---|---|
| `JUPITER_API_KEY` configured | PASS (checked by name only) | Added by Owner 2026-12-12 |
| V2 `/order` with `x-api-key` | **PASS**, HTTP 200 (2026-12-12) | BONK→SOL; `transaction` null; `router` = `okx`; 1 route step; `contextSlot` absent |
| V2 `/order` keyless (0.5 RPS tier) | PASS, HTTP 200 | BONK→SOL; `transaction` null; `router` = `okx`; 1 route step |
| `transaction` null without `taker` | PASS | parser check in the probe |

Field semantics (from the V2 docs):

| Field | Meaning | Product use |
|---|---|---|
| `priceImpact` (number) | Percentage points; docs: "divide by 100 to convert to a decimal fraction" | **Canonical.** Stored as `priceImpact / 100` |
| `priceImpactPct` (string) | Deprecated decimal ratio | Not used |
| `outAmount`, `inAmount` | Raw smallest-unit amounts | Kept |
| `otherAmountThreshold` | "Minimum output amount after slippage" | Kept as the quote's minimum output. **Not an on-chain guarantee**: no transaction exists |
| `routePlan[].swapInfo.label`, `percent`, `bps` | Route steps and split | Kept; hop count = steps |
| `router` | Winning router: `metis` / `jupiterz` / `dflow` / `okx` | Kept. RFQ routers (`jupiterz`, `dflow`, `okx`) may not expose AMM steps, which limits fragmentation analysis |
| `contextSlot` | **Not in the documented V2 schema**, and absent from the live keyless response | Kept if present, otherwise `null` and listed as unresolved. Ladder state drift must use quote timestamps |
| `requestId` | Request id | Kept as provenance |

Keyed rate tiers (Jupiter docs): Free 1 RPS, Developer 10 RPS, and higher. A 5-rung ladder at the keyless 0.5 RPS takes at least 10 s.

## Credential security model

Implemented in [src/sources/hosts.ts](../src/sources/hosts.ts) and [src/sources/transport.ts](../src/sources/transport.ts); tested in `test/security.test.ts`.

- CoinGecko key → header `x-cg-pro-api-key`, host `pro-api.coingecko.com` only.
- Jupiter key → header `x-api-key`, host `api.jup.ag` only.
- `https` only. URLs carrying userinfo or a non-default port are rejected. Base-URL overrides to any other host are rejected before any request is made.
- `redirect: "error"` on every request, so a redirect can never carry a key header elsewhere.
- Keys are never placed in URLs; a request whose URL contains the key is refused.
- Provenance and error messages are scrubbed. Solana RPC provenance records the origin only, because provider URLs often embed keys.

**What PASS means here:** the endpoint answered 200 to one request with this key, on this date. It does **not** establish response-schema stability, the field coverage for arbitrary long-tail tokens, data freshness, or behaviour under sustained load.

## Known limitations

| Area | Limitation | Consequence for the product |
|---|---|---|
| CoinGecko pool fields | `reserve_in_usd` is a marked inventory value (TVL), not depth at a price band. | Concentration built on it is **TVL-weighted** only ([METRICS.md](METRICS.md)). |
| CoinGecko pool list | Paginated; page size and maximum pages per token aren't yet confirmed for this plan. | G1 must record how many pools were retrieved vs. reported, and flag truncation. |
| Discovery feeds | Verified 2026-12-12: `trending_pools` and `new_pools` accept `page` and `include=base_token,quote_token`; 20 pools per page. `tokens/multi/{a,b,…}` returns name, symbol, price, total reserve, 24h volume; unknown mints are silently omitted; new-pool tokens often have null `total_reserve_in_usd`. The 30-address cap is from CoinGecko docs and not exercised. | Radar uses these (D15). |
| Megafilter | 200 on the default query only. Filter parameters (liquidity, volume, age, sort) aren't yet exercised. | G1 fixture tests per filter actually used. |
| Trades / OHLCV | Window length, timeframe granularity and history depth aren't yet confirmed. | Activity metrics state their window explicitly. |
| Jupiter price impact | Resolved: V2 `priceImpact` is in percentage points (÷100). `priceImpactPct` is deprecated. | Unit pinned by `test/jupiterV2.test.ts`. |
| Jupiter slot | V2 doesn't document `contextSlot`. | Cross-rung state drift can't be bounded by slot; record quote times. |
| Jupiter rate limit | Keyless 0.5 RPS; keyed tiers are higher and per organisation. | Key needed for a usable ladder. |
| Solana public RPC | Rate-limited and not suitable for demo load. | Use a provider URL via `SOLANA_RPC_URL` for the demo. |

## Remaining unknowns

- Whether plan label `Other` includes every Analyst-tier feature beyond the 11 CoinGecko checks above.
- Megafilter filter/sort parameter support and result caps.
- Behaviour of token/pool endpoints for very new or very thin tokens (empty vs. 404 vs. partial).
- CoinGecko response caching on the provider side (how stale a 200 can be).
- Jupiter key's rate tier (not reported by the probe); V2 no-route error shape; whether non-AMM routers (`okx`, `dflow`, `jupiterz`) return enough `routePlan` detail for fragmentation views.
- LLM provider is MiniMax (D6). Verified 2026-12-12. The **repeatable** smoke test, `npm run probe:minimax`, covers exactly three models by default: MiniMax-M3, MiniMax-M4, MiniMax-M2.7 (pass a comma list to test others). Rows marked manual were checked once by hand and are not re-run by the script.

| Check | Result |
|---|---|
| Host (manual) | `https://api.minimaxi.com/v1` works; `api.minimax.io` returns 401 "invalid api key (2049)" for this key. Only `api.minimaxi.com` is allowlisted. |
| Auth | `authorization: Bearer <key>` header; never in URL |
| `GET /v1/models` (**manual one-off check**, not part of the probe script) | 200. Lists MiniMax-M4, M3.1-Flash, M3, M2.7(-highspeed), M2.5(-highspeed). M2.5 also answered one manual chat call (200). M2 and M1 returned 404 "no longer available". M3.1-Flash and the -highspeed variants were listed only, not called. |
| Chat (probe) | PASS on M4 / M3 / M2.7. Content may start with `<think>…</think>`; `stripThink` removes it for display, the raw message is kept for multi-turn. |
| Tool call (probe; `tools`, `tool_choice: auto`) | PASS on all three: `finish_reason: tool_calls`, correct function name and JSON arguments |
| Tool-result round trip (probe; `role: tool`) | PASS: final answers quote the tool's numbers |
| Asked for a figure absent from the tool result (probe; market cap) | PASS: all three say unknown instead of inventing a number |
| Latency (one run) | chat 0.7–1.4 s; tool call 1.3–1.7 s; round trip 2.9–7.5 s |

Default model `MiniMax-M4` (override `MINIMAX_MODEL`). For long structured output see D21: on the research prompt M4/M3.1-Flash/M3 exhausted the output budget on reasoning (`finish_reason: length`, empty content), M2.7 completed; research uses M2.7. A probe is a small sample: the agent still validates every figure against tool results (G2).
- Token-2022 mint parsing on the configured RPC.

## Reproduce

```bash
cp .env.example .env   # add COINGECKO_API_KEY; .env is git-ignored
npm run probe:apis     # prints PASS/FAIL/UNKNOWN; never prints keys
```
