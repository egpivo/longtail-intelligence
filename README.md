# LongTail Intelligence

An AI research agent for long-tail Solana tokens. It answers one question: **how much can I actually exit at different sizes, and how fragile is that liquidity?**

Every number carries its source, timestamp and evidence level. What it cannot evidence is marked unresolved. It produces no risk score, and it never signs or sends transactions.

Built for the Superteam × CoinGecko AI Agents track.

- **Live app:** https://longtail-exit-radar.proofmeter.workers.dev (deployed by the Owner from the original private source; see [Deployment](docs/DEPLOYMENT.md) for setting names)
- **Demo video:** https://www.youtube.com/watch?v=8KPllKr8Cbk
- **Screenshots:** [docs/screenshots/](docs/screenshots/)

## Architecture
![Architecture](docs/architecture.svg)

## What it does
- **Radar:** discovers candidate tokens from CoinGecko trending and new pools, with liquidity metrics side by side.
- **Token analysis:** pool concentration (top-1 share, HHI, effective pools), turnover, and an exit-quote ladder by trade size.
- **Research report:** a fact sheet whose prose is written by an LLM API; every number is checked against the facts.
- **MCP tools for AI agents:** a remote MCP server with Auth0 sign-in, usable from the Claude Code plugin, Claude and ChatGPT. Includes a router leave-one-out experiment and route composition, with a per-user evidence journal.

## Status
- **Implemented:** everything above, plus the capability registry (`capabilities/`) and the interactive MCP Apps report.
- **Partially verified:** the human-approval flow is implemented and tested but has not been run end to end; MCP Apps host support is listed in [docs/MCP_APPS.md](docs/MCP_APPS.md).
- **Not supported yet:** Codex and Grok adapters (config only).
- **Planned:** hypothesis/evidence-gap loop, time-series liquidity models.

## How CoinGecko is used
The CoinGecko onchain Pro API is the main market source: trending and new pools for discovery, `tokens/multi` for token summaries, and token pools, trades and OHLCV for per-token liquidity. The key stays server-side.

## How Solana is used
- **Solana JSON-RPC (read-only):** mint decimals, supply, mint and freeze authority.
- **Jupiter Swap API V2 `/order` without a taker:** returns quotes only, used for exit quotes by size and route composition.
- No wallet, no signing, no transactions.

## Built from December 1, 2026
Everything in this repository was built during the hackathon (December 1–15, 2026). Earlier open-source work by the author ([rwa-audit](https://github.com/egpivo/rwa-audit), [onchain-execution-lineage](https://github.com/egpivo/onchain-execution-lineage), both MIT) was reused as concepts only; no code was copied.

## Setup
Requires Node.js ≥ 22.12.

```bash
npm ci
cp .env.example .env   # add COINGECKO_API_KEY; the Jupiter and LLM API keys are optional
npm test
npm run dev:api        # API on http://127.0.0.1:8787
npm run dev:web        # UI on http://localhost:5173
```

Claude Code plugin:
```
/plugin marketplace add egpivo/longtail-intelligence
/plugin install longtail-research@longtail-intelligence
```

To deploy your own copy, replace the Auth0 values in `wrangler.jsonc` with your own (they are public IDs, not secrets) and set secrets with `wrangler secret put`: `COINGECKO_API_KEY`, optionally `JUPITER_API_KEY`, and `LLM_API_KEY` (without it, research reports are facts only). The live instance is deployed from the original private source and may differ from this repository; this release has not been deployed as-is. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Docs
[Architecture](docs/ARCHITECTURE.md) · [Metrics](docs/METRICS.md) · [MCP](docs/MCP.md) · [Deployment](docs/DEPLOYMENT.md) · [Decisions](docs/DECISIONS.md)

## License
MIT
