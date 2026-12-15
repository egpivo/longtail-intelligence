# Routing Research Harness (D26)

**Question.** How much does a token's *quoted* sell-to-USDC output depend on each routing source, and how good is the quote you get when that source is excluded?

The terms used here are *quote-stage dependency* and *fallback quality*. The harness does not measure realized execution, executable capacity, production router share or outage resilience. See [Limitations](#limitations).

## Verified API capability (Jupiter Swap API V2 `GET /swap/v2/order`, 2026-12-13, 7 live requests)

| Behaviour | Observed | Consequence |
|---|---|---|
| Plain request | `mode: "ultra"`, router `jupiterz` (RFQ), one JupiterZ step | — |
| Any optional parameter (even `slippageBps`) | `mode: "manual"` | Every arm sends the same `slippageBps`. A mode mismatch rejects the set. |
| `excludeRouters=jupiterz` | Router `metis`: 49.01% Whirlpool / 50.99% Scorch, plus a SOL→USDC leg | Exclusion is honoured by the API |
| `excludeRouters=notarouter` | HTTP 200; the value is silently ignored | Router ids are validated client-side against `metis, jupiterz, dflow, okx` |
| `contextSlot` | Not returned | Same-state comparison relies on the A1/A2 bracket only |
| `taker` omitted | `transaction: null` | A response carrying a transaction is rejected |
| Rate limit | Keyless 0.5 RPS; keyed (Free) 1 RPS per organisation | Adapter pacing: 1.1 s keyed, 2.1 s keyless |

## Method

- **Matched set** = A1 (all routers) → each router excluded via `excludeRouters`, in seeded random order (mulberry32) → A2 (all routers).
- `q_all = floor((A1 + A2)/2)`. Drift = `|A1 − A2| / q_all`. Span = A1 request time to A2 response time.
- **Stable** if drift < 5 bps and span ≤ 20 s (`--drift-bps`, `--max-span-s`). Unstable sets are kept in the output with their reasons; medians use stable sets only.
- **Rejection reasons:**
  - a missing baseline;
  - drift;
  - span;
  - missing timestamps;
  - API mode mismatch;
  - duplicate `requestId` (a cached or replayed response).
- **Formulas:** `LOO_r = 10,000 × (q_all / q_−r − 1)` bps. `fallback_r = q_−r / q_all`. Both use exact BigInt division and are never clamped: a negative LOO means the exclusion improved the quote.
- **Arm status:** `ok`, `failed` (with the upstream reason), `blocked` (adapter cannot exclude), `exclusion_not_honoured` (the API selected the excluded router), `baseline_unavailable`, or `mode_mismatch`. A metric is computed only for `ok`; every other status gives `null`, never 0.
- **Entities kept apart:**
  - the selected **router** (`metis` = AMM aggregator, `jupiterz` = RFQ, `dflow`/`okx` = external aggregators, anything else = `unknown`);
  - **venue** labels and market keys per route step (not pools);
  - **intermediate mints**;
  - **route allocation**: the routePlan `bps` per step, kept as reported. `partialAllocationSteps` = the number of steps with `bps < 10000`. This is not capacity or pool liquidity.

### Route allocation semantics

The Jupiter V2 OpenAPI describes routePlan `bps` as the share of the total swap routed through a step. The live responses from 2026-12-13 do not match that description. In the $100 set below, a 1478-bps BONK→SOL step is followed by a SOL→USDC step reported at 10000. So the base of the field is unverified, and the harness does not interpret it:

- `partialAllocationSteps` is a step count. In a multi-hop split route, one branch can contribute several steps or none, so the count is not the number of branches, pools or venues.
- No branch reconstruction, pool count or liquidity share is inferred from allocation.
- `percent` is not converted to bps.
- The regression fixture is in `test/routing.test.ts` ("multi-hop split route").

## Report sections

| Section | Content |
|---|---|
| A. Dependency | Median LOO by router × size |
| B. Fallback | Median fallback ratio, plus which router took over |
| C. Composition | Per-observation routing |
| D. Size sensitivity | LOO across sizes |
| E. Availability | All arm statuses, including failures |
| F. Evidence | Drift, span, API modes, issues, seed, request count, reference price, limitations |

Raw observations (`run.json`) are kept separate from derived metrics (`report.json`).

## Running

```bash
npm run probe:routing -- --mint <MINT> --sizes 100,1000,10000          # dry run: prints the request plan only
npm run probe:routing -- --mint <MINT> --sizes 100,1000 --live         # sends requests; writes routing-runs/<ts>_<mint>/
```

- Options: `--routers metis,jupiterz`, `--obs 2`, `--seed`, `--drift-bps`, `--max-span-s`, `--max-requests` (default 60).
- **Request budget** = sizes × obs × (2 + routers) Jupiter requests, plus 1 CoinGecko request for the reference price and decimals. Example: 3 sizes × 1 × 6 = 18 + 1.
- A budget above `--max-requests` is refused before any request is sent.
- If the reference price or decimals are missing, the probe stops before any Jupiter request.

One small illustrative live run (BONK, $100 and $1000, one set each, 12 + 1 requests; not a statistical result): [samples/routing-bonk-2026-12-13.md](samples/routing-bonk-2026-12-13.md).

- **$100 set: stable.** Drift 0.00 bps; excluding JupiterZ cost 4.40 bps (fallback 0.9996, via Metis across 4 venues; 2 partial-allocation steps).
- **$1000 set: rejected.** A1/A2 drift was 8.09 bps, so the set was kept with its reason and left out of the medians.

## Limitations

These are printed in every report:

- Quotes are not executions.
- An exclusion is not an outage.
- Probe frequency is not market share.
- Quote output is not capacity.
- Route allocation is not pool liquidity.
- `manual` mode results may differ from `ultra` mode.
- Excluding JupiterZ may not remove JupiterZ liquidity that is embedded elsewhere.
- There is no context slot.
