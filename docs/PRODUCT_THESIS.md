# Product Thesis

**Question the product answers:** *How much of this token can I exit at different trade sizes, and how fragile is the available liquidity?*

LongTail Exit Radar is an AI research agent for long-tail Solana tokens. It separates three things that dashboards usually collapse into one number:

| What dashboards show | What it actually is | What we show instead |
|---|---|---|
| TVL / "liquidity" | Capital parked in pools | Pool-level distribution and concentration of that capital, labelled as TVL-weighted |
| 24h volume | Past activity | Turnover (volume/TVL), explicitly *not* an execution cost |
| Price | Marginal price for an infinitesimal trade | A size ladder of router quotes: output, effective price, impact, route |
| "N pools" | Nominal multiplicity | Effective number of pools (1/HHI), top-1 share |

## Not this product
- Not a token scanner, rug detector, price chatbot, or news agent.
- No composite "risk score". Each metric is shown with its basis, timestamp and source.
- No trades, no signing, no wallet in the MVP.

## Users
Holders, treasury managers and researchers who already hold or are sizing a position in a thin Solana token and need to know the exit, not the entry.

## Epistemic rules (carried from prior research)
1. TVL is not executable liquidity.
2. Historical volume is not an execution quote.
3. Multiple pools do not imply independent executable capacity.
4. Token symbols are not identifiers; the mint address is.
5. A quote is not a realized execution.
6. Missing evidence stays explicitly unresolved.
