# Research tools (deterministic Agent tools)

Status: Tools A and B are implemented and tested. The execution evidence sheet exists, but **no endpoint calls it** (proposal, D25). D19 is unchanged: `/api/research` still sends zero RPC and zero Jupiter requests.

## Tool A: Quote Quality Auditor (`src/agent/tools/quoteAudit.ts`)
`auditExitQuoteLadder(ladder, { directionTolerance = 0.0001, maxQuoteSpanMs = 15000 })` takes a `LadderResult` that Token Detail already fetched. It makes no requests.

| Output | Definition |
|---|---|
| `outputRate` | `outAmountRaw / inAmountRaw`: an exact BigInt ratio, rendered to 12 dp |
| `deteriorationVsBaseline` | `1 − rate_i / rate_baseline`, computed as an exact integer fraction. The baseline is the smallest successful rung. Positive means fewer output units per input unit. |
| `apiPriceImpact` | The Jupiter V2 value as stored (fraction). **Never overwritten.** |
| `apiDirection` vs `derivedDirection` | API: `impact_baseline − impact_i`. Derived: deterioration. Values within ±1 bp count as `flat`. `directionMismatch` means both are non-flat and they disagree. |
| `routeComplexity` | Max hops, routers, intermediate mints, and route changes between consecutive successful rungs (router, hops, venues, intermediate mints). Reported separately from deterioration. |
| `timing` | Quote-time span (flagged above `maxQuoteSpanMs`), slot span, `slotsAvailable`. If any slot is missing, the audit states that same-state comparison is unavailable. |
| failed rungs | `status: "failed"`, the original `failureReason`, and all derived values `null`. No interpolation. |

**Jupiter V2 sign semantics (validated on fixtures):** `priceImpact` is in percentage points. The parser divides by 100. It equals `outUsdValue / inUsdValue − 1`:
- `jup_order_bonk_usdc.json`: −0.0807 pp vs (1.88852 / 1.89004 − 1) × 100.
- `jup_order_huge.json`: −99.93 pp vs 108616 / 151203403 − 1.

So a **negative value means the seller receives less**. A positive value is flagged as needing interpretation; it is not proof of improvement. Directional agreement is the diagnostic, and numerical equality with cross-rung deterioration is not expected: the API compares against a USD reference, while the audit compares against the first rung.

Recorded live snapshot (`docs/evidence/token_NV2RYH95_…json`): 5/5 rungs quoted, no direction mismatch, the router switches metis → okx at $1,000, and no rung reports a slot.

## Tool B: Market Formation Auditor (`src/agent/tools/marketSurface.ts`)
`assessMarketSurface(mint, tokenReport)` returns five separate stages. Each has `status`, `level`, `detail`, `doesNotProve[]` and `provenance[]` (the RPC, CoinGecko or Jupiter records the stage rests on, as Token Detail recorded them; empty when nothing was observed). There is no score. It throws `MintMismatchError` if `mint` differs from `tokenReport.mint`.

| Stage | Statuses | Does not prove |
|---|---|---|
| Mint identity | `rpc_verified` / `unavailable` | that a market formed or the token is tradable |
| Public pool surface | `pools_observed` / `no_pools_observed` / `unavailable` (distinct pools, duplicate rows, truncation, DEXes) | activity, executable depth |
| Historical activity | `activity_reported`: some reported 24h volume > 0. `no_activity_reported`: only explicit zeros. `unavailable` (level `unresolved`): no numeric volume at all, even if token or pools were returned, because missing is not zero. Uses distinct pools only. | execution cost, capacity |
| Execution access | `quotes_available` / `partial` / `no_quotes` / `not_requested` / `unavailable` | realized execution, landing, capacity |
| Settlement | always `not_requested` (no signature input) | any realized execution |

## Agent integration (proposal, D25)
`buildExecutionFacts(audit, surface)` (`src/agent/tools/executionFacts.ts`) produces `Fact[]` (ids `E1…`, section `execution`) that the existing `validateModelReport` already enforces. Tests show a statement that quotes a cited display passes, and an invented percentage fails.

- **Provenance.** Every fact carries `sources` (endpoint paths) and `fetchedAt` from the records it rests on:
  - stage facts use the stage's provenance;
  - rung facts use that rung's Jupiter quote;
  - deterioration facts use the baseline and the rung;
  - cross-rung facts use every quoted rung.
- **Levels.** Each fact's level comes from its evidence: stage facts keep the stage level (`not_requested` → `structural`), and missing values are `unresolved`, with no sources and no fetch time.
- **Percent displays** use 2 decimals, or more for values under 0.01 percentage points, so a non-zero value is never shown as `0.00%`.

Proposed fixed plan for a **separate, explicitly requested** execution scope (not implemented as an endpoint):
```
market discovery (mint input; no radar) → Token Detail (full) → quote audit (A) → market surface (B)
→ facts (liquidity + execution) → MiniMax interpretation (≤ 2 attempts) → validation → report
```
Request budget per run, from existing code paths:

| Source | Requests | Basis |
|---|---|---|
| CoinGecko | 3–5 | token, info, pools ×1–3 pages |
| Solana RPC | 1 | mint account |
| Jupiter V2 `/order` | ≤ 5 | `DEFAULT_RUNGS_USD`, quote only (no `taker`) |
| MiniMax | ≤ 2 | `MAX_LLM_ATTEMPTS` |

Owner decisions before wiring:
1. Endpoint shape (e.g. `GET /api/research?scope=execution&mint=`).
2. Its own rate-limit bucket. It costs more than liquidity-only research, so it should not share the D23 limits.
3. A working provider `SOLANA_RPC_URL` in production: the public RPC returns 403 from Workers.
4. Prompt and UI wording for execution facts.

## Future tools (documented only; not implemented)

| Tool | Basis | Interface sketch | Blockers |
|---|---|---|---|
| `verifyExecutionLineage(signature)` | `egpivo/onchain-execution-lineage` (MIT, © 2026 Wen-Ting (Joseph) Wang): `ExecutionContext` stages, `checks/settlement.rs`, `checks/solana.rs` | `→ { stages: {intent?, quote?, route?, transaction?, settlement?}, checks: {id, status: pass/fail/unknown/not_applicable/candidate}[] }` | Needs `getTransaction` + ALT resolution (Rust port or service). Balance deltas for realized-vs-minimum are UNKNOWN even upstream. Any port must keep the copyright notice and include only the required modules. |
| `compareRouterDependency(mint, sizes)` | "Who Owns Execution on Solana?" (router leave-one-out) | `→ per size: output with all routers vs with router r excluded` | **Superseded by D26 (PR #10):** `excludeRouters` was verified live and the matched leave-one-out harness is implemented in `src/routing/` (MCP tool `run_router_loo`). |
| `monitorExecutionAdjustment(pool, window)` | "When Onchain Price Adjustment and Execution Run on Different Clocks" | `→ time series of quote vs pool-state price with slot alignment` | Needs slot-stamped pool state and repeated quotes (V2 quotes carry no slot here), plus storage/scheduling. |
| Capacity-weighted HHI | "When Multiple Pools Behave Like One" (Uniswap v3, Ethereum) | HHI over per-pool impact-constrained capacity | No valid per-pool Solana capacity evidence. TVL is not capacity, and the article's results are Ethereum, not Solana findings. |

## Source mapping
| Source | Used for | Reuse |
|---|---|---|
| `blog-research/experiments/dex_quote_stress/scripts/audit_price_impact.py` (`derived_price_impact_pct`, `audit_note` sign mismatch) | Tool A deterioration and direction diagnostic | METHOD. Ethereum study; rewritten in TS with integer math. |
| `…/build_ladder.py` (`count_*_route_legs`, per-size route summary) | Tool A route complexity by size | METHOD |
| `…/quote_diagnostics.py` (header redaction) | Already covered by the G0 transport redaction | none |
| Post "The Price Moves First. DEX Routes Fray Before the Exit" | Hops vs output as separate axes | METHOD (Ethereum quotes) |
| Post "Pool Turnover Isn't Execution Cost" (egpivo.dev, 2026-10-20; Uniswap v3 on Ethereum) | Turnover is historical, not cost. Tool B's activity stage says so. | CONCEPT only; no Ethereum numbers used |
| Post "TVL, Marginal Price, and Liquidity in an AMM" | TVL ⇏ depth (`doesNotProve`) | CONCEPT |
| Post "The Token Appeared Twice. The AMM Market Formed Once" | Mint ≠ market; separate stages | CONCEPT |
| Post "What Can a Landed Solana Transaction Actually Prove?" + `onchain-execution-lineage` | Settlement stage; a signature is a pointer | DESIGN (no code copied) |
| Post "Who Owns Execution on Solana?" | Router classification (D13 exists); future `compareRouterDependency` | DOC only |
| Post "When Onchain Price Adjustment and Execution Run on Different Clocks" | Slot/time-span diagnostics; future monitor | METHOD (timing) + DOC |
| Post "When Multiple Pools Behave Like One" (Ethereum) | Future capacity-weighted HHI | DOC only |

`amm-curve-design-simulator` is not used.
