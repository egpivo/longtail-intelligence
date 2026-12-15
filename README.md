# LongTail Intelligence

An AI research agent for long-tail Solana tokens. It answers one question: **how much can I actually exit at different sizes, and how fragile is that liquidity?**

It reports pool-level liquidity distribution, concentration (top-1 share, HHI, effective number of pools), turnover, and a size ladder of router exit quotes. Each number carries its source, timestamp and evidence level. Anything it cannot evidence is listed as unresolved. It produces no risk score, and it never signs or sends transactions.

Built for the Superteam × CoinGecko AI Agents track (Long Tail Hackathon).

- **Production app:** https://longtail-exit-radar.proofmeter.workers.dev
- **Remote MCP endpoint:** `https://longtail-exit-radar.proofmeter.workers.dev/mcp` (OAuth via Auth0; tools require an account with a LongTail role)
- **Demo video:** _link to be added_

## Screenshots
| Radar | Token analysis |
|---|---|
| ![Radar](docs/screenshots/radar.png) | ![Token](docs/screenshots/token.png) |
| **Research report** | **Research (before generation)** |
| ![Research](docs/screenshots/research.png) | ![Research idle](docs/screenshots/research-idle.png) |

## Status

### Implemented
- **Web app** (React, served by the Worker): Radar (`/`), Token analysis (`/token/:mint`), Research report (`/token/:mint/research`), Agent workflow (`/agent`), Reports (`/reports`).
- **HTTP API:** `GET /api/radar`, `GET /api/token/:mint`, `GET /api/resolve?q=`, `GET /api/research` (rate-limited by a Durable Object).
- **Data layer:** secure source transport (per-source host allowlist, header-only keys, `redirect: "error"`, secrets scrubbed from provenance), CoinGecko onchain client, read-only Solana mint verifier, Jupiter Swap V2 exit ladder (quotes only), liquidity metrics.
- **Research report:** deterministic selection and fact sheet; MiniMax writes the prose; every number is validated against the facts, with a facts-only fallback.
- **Remote MCP** (`/mcp`, Streamable HTTP, Auth0 OAuth, capability allowlist) with 9 tools: `discover_tokens`, `inspect_route_composition`, `get_research_evidence`, `run_router_loo`, `resolve_capabilities`, `record_execution_trace`, `request_approval`, `get_approval_status`, `get_research_report`.
- **Router leave-one-out (LOO) experiment** and route composition, with a per-user evidence journal.
- **CORDIS capability registry:** capability manifests (`capabilities/`), a compiled registry and a deterministic intent resolver.
- **Claude Code plugin** `longtail-research` and a portable agent skill (`.agents/skills/`).

### Implemented, limited verification
- **MCP Apps interactive report** (`get_research_report` + `web/mcp-app/`): see [docs/MCP_APPS.md](docs/MCP_APPS.md) for the host matrix of what was verified.
- **Shared approval harness** (`request_approval` / browser approval at `/approvals/*`): implemented and tested; a full gated-probe run through human approval has **not** been completed end to end.
- **Cross-agent evaluation scorer:** tested on fixture transcripts only.

### Not supported / planned
- **Codex and Grok Build adapters:** config and instructions only; not production-supported (no approved OAuth client). See `adapters/`.
- **Planned:** hypothesis and evidence-gap loop, spatio-temporal liquidity models, snapshot store, web-hosted agent loop. Today `/api/research` is a single-pass fact sheet with LLM narration.
- **Exit ladder on the public RPC:** when the configured Solana RPC rejects requests, the token page falls back to `screening_only` mode.

## Architecture
```
Browser (React SPA)          MCP hosts (Claude Code plugin, Claude, ChatGPT)
        │ /api/*                        │ /mcp (OAuth, Auth0)
        ▼                               ▼
┌──────────────────── Cloudflare Worker ─────────────────────┐
│ radar/ · api/token · agent/ (research report, MiniMax)      │
│ mcp/ (capabilities, tools) · cordis/ (registry, resolver)   │
│ routing/ (router LOO) · harness approvals · evidence journal│
│ sources/ transport: host allowlist, header-only keys        │
│ Durable Objects: research rate limiter, MCP state + journal │
└───────┬───────────────┬──────────────┬──────────────┬───────┘
   CoinGecko onchain  Solana RPC   Jupiter V2 /order  MiniMax
   (Pro API)          (read-only)  (quotes, no taker) (prose)
```
Details: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/MCP.md](docs/MCP.md), [docs/ROUTING_HARNESS.md](docs/ROUTING_HARNESS.md), [docs/SHARED_AGENT_HARNESS_V1.md](docs/SHARED_AGENT_HARNESS_V1.md).

## How CoinGecko is used
CoinGecko's onchain API (paid Pro host, server-side key; plan label reported by `/key`: `Other`) is the primary market and pool source. Trending and new pools (with `include=base_token,quote_token`) are used for discovery, `tokens/multi` for batched token summaries, and token-pools, trades and OHLCV for per-token liquidity and activity. Megafilter is not used yet: its filters are unverified. All 11 CoinGecko checks pass (see [docs/API_CAPABILITIES.md](docs/API_CAPABILITIES.md)). The client itself is G1 work.

## What the numbers mean
| Kind | Examples | Where | What it is not |
|---|---|---|---|
| **Market discovery** | trending/new feed membership, discovery order | Radar | Not a ranking of quality, safety or opportunity |
| **Reported liquidity** | total reserve (TVL), TVL-weighted top-1 share and N_eff, pool count | Radar, Token Detail | Not executable depth |
| **Historical trading activity** | 24h volume, volume-weighted concentration, turnover | Radar, Token Detail | Not execution cost or future capacity |
| **Router exit quotes** | value retention, degradation, router per USD size | Token Detail only (`/api/token/:mint`) | Not an execution or total market capacity |

## How Solana is used
- **Read-only JSON-RPC** (POST `getAccountInfo`): mint decimals, supply, mint and freeze authority. G1.
- **Jupiter Swap API V2** `GET api.jup.ag/swap/v2/order`, called **without `taker`**, so it returns a quote and no transaction. Used for size-dependent exit quotes and route composition. A quote is not an execution, and `otherAmountThreshold` is the quote's minimum output, not an on-chain guarantee.
- No wallet, no signing, no transaction building or submission.

## Built from December 1, 2026
Everything in this repository was built during the hackathon, from December 1 to 15, 2026: the CoinGecko onchain integration, the liquidity metrics and concentration engine, the Jupiter exit ladder, the read-only mint verifier, the research agent, the React UI, the Cloudflare deployment, the remote MCP server with Auth0, the router leave-one-out experiment, route composition, the evidence journal, the CORDIS registry and resolver, the approval harness, MCP Apps, the Claude Code plugin and the host adapters. Earlier work was reused only as concepts (see below).

## Reused work and licenses
| Component | License | How it's used |
|---|---|---|
| [egpivo/rwa-audit](https://github.com/egpivo/rwa-audit) | MIT, © 2026 Joseph (Wen-Ting) Wang | Source-adapter, cache, provenance and claim-status concepts, ported to TypeScript. No code copied. |
| [egpivo/onchain-execution-lineage](https://github.com/egpivo/onchain-execution-lineage) | MIT | Evidence-level and unresolved-field semantics. No code copied. |
| Author's prior research notes (egpivo.dev) | — | Methodology only; no datasets. |


## Setup
Requirements: Node.js ≥ 22.12.

```bash
npm ci
cp .env.example .env     # add COINGECKO_API_KEY (required); JUPITER_API_KEY and MINIMAX_API_KEY optional
npm run probe:apis       # PASS/FAIL/UNKNOWN per endpoint; never prints keys
npm run typecheck && npm test
npm run token -- <mint>  # JSON report for one token (live APIs)

# UI (two terminals): the Node wrapper runs the Worker handler; Vite proxies /api/* to it
npm run dev:api          # http://127.0.0.1:8787, reads keys from .env server-side
npm run dev:web          # http://localhost:5173
npm run build            # static bundle in dist/

# Consistency checks
npm run registry:check && npm run skills:check && npm run app:check
```

### Using the MCP tools from Claude Code
```
/plugin marketplace add egpivo/longtail-intelligence
/plugin install longtail-research@longtail-intelligence
```
See [plugins/longtail-research/README.md](plugins/longtail-research/README.md).

### Deploying your own instance
`wrangler.jsonc` holds the production deployment's public configuration: the Auth0 tenant domain, API audience and public OAuth client IDs (none of these are secrets). To deploy your own copy, replace `AUTH0_DOMAIN`, `AUTH0_AUDIENCE`, `AUTH0_ALLOWED_CLIENT_IDS` and `APPROVAL_AUTH0_CLIENT_ID` with your own values, and set secrets with `wrangler secret put`. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Dependencies
Backend: the data sources, metrics and transport use only Web-standard APIs, with no runtime dependencies. The remote MCP endpoint (`/mcp`, D28) adds Worker runtime dependencies: `@modelcontextprotocol/sdk`, `zod`, `jose` and `@cfworker/json-schema` (all MIT). The local stdio MCP (D27) uses the same SDK and `zod`. UI (G2.3): `react`, `react-dom` (MIT). Dev: `typescript` (Apache-2.0), `vitest`, `vite`, `@vitejs/plugin-react`, `@testing-library/react`, `@testing-library/dom`, `jsdom`, `@types/*` (all MIT). No router, state, chart or CSS library. Deploy: `wrangler` (MIT OR Apache-2.0, dev dependency). The research agent calls MiniMax over HTTPS from the Worker; no vendor SDK is planned.

Runtime: Cloudflare Workers in production; Node 22 for local scripts and tests only. Production secrets are Worker secrets.

## Docs
[Product thesis](docs/PRODUCT_THESIS.md) · [Architecture](docs/ARCHITECTURE.md) · [Metrics](docs/METRICS.md) · [API capabilities](docs/API_CAPABILITIES.md) · [Decisions](docs/DECISIONS.md) · [Routing harness](docs/ROUTING_HARNESS.md) · [MCP](docs/MCP.md) · [MCP Apps](docs/MCP_APPS.md) · [Research tools](docs/RESEARCH_TOOLS.md) · [Deployment](docs/DEPLOYMENT.md) · [Claude Code plugin](plugins/longtail-research/README.md)

## License
MIT
