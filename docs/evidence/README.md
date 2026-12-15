# Live report snapshots

Raw `GET /api/token/:mint` output captured with `npm run token -- <mint>` (keyed CoinGecko Pro, keyed Jupiter V2, public Solana RPC). Each file name has the mint prefix and the UTC capture time. Every number in it carries its provenance (request URL without keys, fetch time) and evidence level. Market state moves: re-running gives different numbers, and these files are the record of one run.

| File | Mint | Captured (UTC) | TVL N_eff | 24h-volume N_eff | Retention $100 → $50k → $100k | Routers |
|---|---|---|---|---|---|---|
| `token_NV2RYH95_20261212T110201Z.json` | `NV2RYH954cTJ3ckFUpvfqaQXU4ARqqDH3562nFSpump` (pump.fun, Token-2022) | 2026-12-12T11:02Z | 13.5 (60 pools, truncated) | 2.1 | 99.96% → 87.1% → 78.8% | $100 metis (amm); ≥$1k okx (rfq_external) |

The figures in the G1 PR description (N_eff 16 vs 2; 99.6% / 87.6%) came from an earlier run that was not saved. They are superseded by this file.

N_eff = 1/HHI over **reported** TVL or 24h volume, not executable depth. Retention = quoted USDC out / notional; it is a router quote, not an execution, and a ladder of quotes is not total market capacity.
