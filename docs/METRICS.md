# Metrics

Every metric carries its basis, source(s), timestamp, evidence level and caveats. There is no composite score.

Status key: the stage that implemented each section is in its heading.

## Liquidity distribution: `src/liquidity/metrics.ts` (implemented, G0)

`concentration(pools, basis)` over rows `{poolId, weight}`.

**Supported bases: `tvl` and `volume` only.** Any other basis throws `UnsupportedBasisError`.

| basis | weight (source) | required label |
|---|---|---|
| `tvl` | CoinGecko `reserve_in_usd` | "TVL-weighted concentration". Describes where marked capital sits. Never "capacity" or "executable". |
| `volume` | CoinGecko `volume_usd` over a stated window | "Volume-weighted concentration (activity)". |

Capacity-weighted concentration is **not implemented**. It would need per-pool, size-dependent quotes, which the MVP doesn't collect.

Procedure:
1. **Duplicates:** the first row per `poolId` is kept. Later rows are counted in `duplicatePoolCount` and listed in `duplicatePoolIds`, and are never summed.
2. **Exclusions:** a distinct pool with a zero, negative, NaN or infinite weight is excluded and counted in `excludedPoolCount`.
3. **Shares** over included pools: `s_p = w_p / Σw`.
4. `top1Share = max s_p`, `hhi = Σ s_p²`, `effectivePools = 1 / hhi`.
5. If no pool is included, `hhi`, `top1Share` and `effectivePools` are `null`, never `0`.

Returned counts: `inputPoolCount` (rows given), `includedPoolCount`, `excludedPoolCount`, `duplicatePoolCount`. So `inputPoolCount = includedPoolCount + excludedPoolCount + duplicatePoolCount`.

`turnover(volumeUsd, tvlUsd) = volume / TVL`, or `null` when TVL ≤ 0 or an input is non-finite. Label: activity, not execution cost. Our denominator is a reported TVL, not a block-exact balance.

Tests: `test/metrics.test.ts`.

## Exit Ladder: Jupiter Swap V2 (implemented, G1): `src/quotes/ladder.ts`

Source: `GET https://api.jup.ag/swap/v2/order` **without `taker`** (quote only). `src/quotes/jupiterV2.ts::parseOrder` rejects any response with a non-null `transaction`.

Per rung (default USD 100 / 1k / 10k / 50k / 100k, token → USDC):

| Field | Definition | Status |
|---|---|---|
| `outAmountRaw` | V2 `outAmount` | parser (G0) |
| `minOutAmountRaw` | V2 `otherAmountThreshold`: the quote's minimum output after slippage. **Not an on-chain guarantee**, since no transaction is built or submitted. | parser (G0) |
| `priceImpact` | V2 `priceImpact` (percentage points) ÷ 100, as a decimal fraction. Deprecated `priceImpactPct` is ignored. | parser (G0) |
| `router` | Winning router (`metis`, `jupiterz`, `dflow`, `okx`) | parser (G0) |
| `routeLabels`, `routeHops` | `routePlan[].swapInfo.label`; hops = number of steps | parser (G0) |
| `contextSlot` | Kept if supplied; V2 doesn't document it, so usually `null` | parser (G0) |
| `requestId`, `quotedAt` | Provenance | parser (G0) |
| `effectivePrice` | USDC out ÷ tokens in, using RPC-verified mint decimals | G1 |
| `valueRetention` | USDC out ÷ rung notional (USD at the reference price). 0.95 = the quote returns 95% of reference value | G1 |
| `degradationVsFirst` | `1 − effPrice_k / effPrice_first`, where first = the smallest rung that returned a quote | G1 |
| `distinctVenues`, `intermediateMints` | Unique route labels; mints other than input/USDC in the route | G1 |
| `ammRoute` | `false` when the winning router is RFQ/external (`jupiterz`, `dflow`, `okx`). Then route labels are not AMM pools and must not be read as pool fragmentation | G1 |
| USD → raw input | `usdToRaw`: exact decimal-string math. Reference price = CoinGecko onchain `price_usd` **for this mint**, with fetch time as `observedAt` (D8). No price or no verified decimals → no quotes, `screening_only` | G1 |
| No-route rung | `level: unresolved`, all outputs `null`, `failureReason` = router's error text; never interpolated | G1 |
| Slippage | Fixed `slippageBps = 50` so `otherAmountThreshold` is comparable across rungs | G1 |

Labelled on every rung: *quote, not a realized execution. Excludes landing fees, MEV and state drift between rungs.*

A ladder of quotes is not market capacity. Nothing here estimates total executable capacity.

## Solana verification (implemented, G1): `src/solana/mint.ts`
Mint `decimals`, raw `supply`, `mintAuthority`, `freezeAuthority`, program (`spl-token` / `spl-token-2022`), Token-2022 extension names and the context slot via `POST getAccountInfo` (jsonParsed, `confirmed`), at evidence level `rpc_observation`. `null` authority = disabled. A non-mint or missing account stops the report before any quote. When CoinGecko and RPC disagree on decimals, RPC is used and the conflict is listed as unresolved. Authorities are facts, not scores.

## Pool table (implemented, G1)
CoinGecko token pools, up to 3 pages (60 pools); a full last page sets `truncated: true` and adds an unresolved entry. Pools that don't contain the mint are dropped and counted in a caveat. `reserve_in_usd` is the whole pool's reported TVL (both sides). Per-pool and aggregate turnover use 24h volume. Aggregate turnover sums only pools that report **both** h24 volume and reserve (missing values are never read as 0); it reports included/excluded pool counts and is `unresolved` when no pool qualifies.

## Explicitly not computed
Composite risk score; "safe exit size"; TVL-derived capacity; capacity-weighted HHI; the routing-frictions metrics (gross/net gain G, access cost k, θ, ρ), which need per-venue quotes; holder concentration.

## Shared pool metrics: `src/liquidity/poolMetrics.ts` (G2.1)

`poolMetrics(rows, provenance)` is used by both Token Detail and the Radar, so the two never disagree on rules:
- TVL- and 24h-volume-weighted `concentration()` (level `derived`, or `unresolved` when no pool is included).
- Aggregate 24h turnover over pools with finite volume ≥ 0 **and** finite reserve > 0. Other rows leave both numerator and denominator; included/excluded counts are reported.
- **De-duplication first:** rows are de-duplicated by `poolId` (first occurrence kept). TVL and volume concentration, both sides of turnover, and the radar pool count all use that one distinct set; included/excluded counts are over distinct pools. Duplicate rows are reported (`duplicatePoolCount`/`duplicatePoolIds`, `coverage.duplicatePoolRows`) and never used.

## Radar fields (G2.1)

| Field | Kind | Source | Level |
|---|---|---|---|
| `discoverySources`, `selectionOrder`, `discoveryOrder`, `discoveryPoolCount` | Market discovery | trending/new pools feeds; round-robin selection | (structural) |
| `referencePriceUsd` | Reported price | `tokens/multi` `price_usd` | `aggregator_report` / `unresolved` |
| `totalReserveUsd` | Reported liquidity, all the token's pools | `tokens/multi` `total_reserve_in_usd` | `aggregator_report` / `unresolved` |
| `volumeUsdH24` | Historical activity | `tokens/multi` `volume_usd.h24` | `aggregator_report` / `unresolved` |
| `poolCount` | Reported liquidity | pools fetched that contain the mint; `isLowerBound` when truncated | `aggregator_report` |
| `concentration.tvl` / `.volume` | Reported liquidity / activity | `poolMetrics` over fetched pools | `derived` |
| `turnoverH24` | Historical activity | `poolMetrics` | `derived` / `unresolved` |
| `coverage` | Data coverage | summary found, metadata source, pages, pools fetched/dropped, truncated, fetch failure | — |

`totalReserveUsd` covers all pools CoinGecko knows; concentration and turnover cover only the fetched page(s). With 1 page (20 pools) a widely traded token is usually truncated. Missing values are `null` + an `unresolved` entry, never 0. There is no composite score; sort by one field at a time.
