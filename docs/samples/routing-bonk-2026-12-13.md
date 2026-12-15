> **One small illustrative experiment** (BONK → USDC, $100 and $1000, one matched set each, 12 Jupiter + 1 CoinGecko requests, 2026-12-13). Not a statistical result. Re-rendered from the stored raw observations after the `splitLegs` → `partialAllocationSteps` rename; no new requests.

# Routing research report (routing-harness/1)

Pair: `DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263` → `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`. Generated 2026-12-13T01:58:06.612Z. Seed 20260823. Requests 12/12.

Matched sets: 1/2 stable (drift < 5 bps, span ≤ 20000 ms). Quote-stage dependency only; see limitations.

## A. Router dependency (median LOO bps, stable sets)

| Router | $100 | $1000 |
|---|---|---|
| metis | 0.00 (n=1) | n/a (n=0) |
| jupiterz | 4.40 (n=1) | n/a (n=0) |
| dflow | 0.00 (n=1) | n/a (n=0) |
| okx | 0.00 (n=1) | n/a (n=0) |

## B. Fallback quality (median q₋ᵣ/q_all, stable sets)

| Router | $100 | $1000 | Fallback routers |
|---|---|---|---|
| metis | 1.0000 (n=1) | n/a (n=0) | jupiterz |
| jupiterz | 0.9996 (n=1) | n/a (n=0) | metis |
| dflow | 1.0000 (n=1) | n/a (n=0) | jupiterz |
| okx | 1.0000 (n=1) | n/a (n=0) | jupiterz |

## C. Route composition

| Set | Arm | Selected router | Class | Venues | Intermediate mints | Partial-allocation steps |
|---|---|---|---|---|---|---|
| s100-1 | A1 | jupiterz | rfq | JupiterZ | — | 0 |
| s100-1 | exclude:okx | jupiterz | rfq | JupiterZ | — | 0 |
| s100-1 | exclude:dflow | jupiterz | rfq | JupiterZ | — | 0 |
| s100-1 | exclude:metis | jupiterz | rfq | JupiterZ | — | 0 |
| s100-1 | exclude:jupiterz | metis | amm_aggregator | Scorch, Deriverse, Whirlpool, HumidiFi | Es9v…, So11… | 2 |
| s100-1 | A2 | jupiterz | rfq | JupiterZ | — | 0 |
| s1000-1 | A1 | jupiterz | rfq | JupiterZ | — | 0 |
| s1000-1 | exclude:jupiterz | metis | amm_aggregator | Scorch, Whirlpool, Meteora DLMM, ZeroFi | So11… | 3 |
| s1000-1 | exclude:metis | jupiterz | rfq | JupiterZ | — | 0 |
| s1000-1 | exclude:dflow | jupiterz | rfq | JupiterZ | — | 0 |
| s1000-1 | exclude:okx | jupiterz | rfq | JupiterZ | — | 0 |
| s1000-1 | A2 | jupiterz | rfq | JupiterZ | — | 0 |

## D. Size sensitivity

- metis: $100 → 0.00 bps (n=1); $1000 → n/a bps (n=0)
- jupiterz: $100 → 4.40 bps (n=1); $1000 → n/a bps (n=0)
- dflow: $100 → 0.00 bps (n=1); $1000 → n/a bps (n=0)
- okx: $100 → 0.00 bps (n=1); $1000 → n/a bps (n=0)

## E. Quote availability (all sets)

| Router | ok | failed | blocked | not honoured | no baseline | mode mismatch |
|---|---|---|---|---|---|---|
| metis | 2 | 0 | 0 | 0 | 0 | 0 |
| jupiterz | 2 | 0 | 0 | 0 | 0 | 0 |
| dflow | 2 | 0 | 0 | 0 | 0 | 0 |
| okx | 2 | 0 | 0 | 0 | 0 | 0 |

## F. Evidence quality

- API modes: manual
- Reference price: $0.000001885255662 at 2026-12-13T01:57:54.091Z
- s100-1: drift 0.00 bps, span 5886 ms
- s1000-1: drift 8.09 bps, span 6630 ms
- REJECTED s1000-1: A1/A2 drift 8.09 bps ≥ 5 bps

### Limitations

- Quote-stage dependency only: quotes are not realized executions, and no transaction was built, signed or submitted.
- An API exclusion experiment is not a router outage: it does not measure outage resilience.
- Selected-router frequency in this probe is not production router market share.
- Quote output is not executable capacity; fallback ratio is the quality of the replacement quote, not liquidity.
- Route allocation (routePlan bps per leg) is not pool liquidity concentration; venue labels are not pools; RFQ (JupiterZ) and external aggregators (DFlow, OKX) are not AMM pools.
- All arms carry the same optional parameters, so the API reports mode "manual"; results may differ from the default "ultra" mode.
- Excluding JupiterZ may not remove JupiterZ liquidity embedded elsewhere; exclude-r identifies execution-path dependence, not a standalone router valuation.
- Jupiter V2 /order returns no context slot: same-state comparison relies on the A1/A2 bracket only.
