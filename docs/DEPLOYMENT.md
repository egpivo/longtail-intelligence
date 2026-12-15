# Deployment (Cloudflare Workers)

**Status as of the v0.9.0 public release (2026-12-15):** deployed. The live instance is https://longtail-exit-radar.proofmeter.workers.dev. It is deployed by the Owner from the original private source, which still names the LLM settings `MINIMAX_*`; this public repository names them `LLM_*` (`LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL`, `LLM_RESEARCH_MODEL`). If you deploy this repository, set the secrets under the `LLM_*` names, or `/api/research` falls back to `facts_only`. The steps below are the original deployment record; every step marked **Owner** needs Owner authorization.

## Architecture
```
browser ─────────────► Cloudflare ──┬─ /api, /api/*  ──► Worker (src/entry.ts → src/worker.ts handle())
                                    │                      └─ /api/research ─► RESEARCH_LIMITER Durable Object ─► research workflow
MCP client (Claude Code, Codex) ───►├─ /mcp (POST, Bearer Auth0 JWT) ─► Worker handleMcp ─► MCP_STATE Durable Object
                                    │                                     (McpResearchState: limits + evidence journal)
                                    ├─ /.well-known/oauth-protected-resource[/mcp] ─► Worker (RFC 9728 metadata → Auth0)
                                    └─ everything else ──► Workers static assets (dist/), SPA fallback to index.html
```
- `run_worker_first`: `/api`, `/api/*`, `/mcp` and `/.well-known/oauth-protected-resource[/*]` always reach the Worker, so an unknown API path returns JSON 404 rather than the SPA.
- `not_found_handling: "single-page-application"`: `/token/:mint` and `/token/:mint/research` load correctly on refresh. A missing static file also returns `index.html` (HTTP 200).
- The browser receives only `dist/`. API keys exist only as Worker secrets.

## Bindings (`wrangler.jsonc`)
| Binding | Type | Purpose |
|---|---|---|
| `ASSETS` | Static assets (`./dist`) | UI |
| `RESEARCH_LIMITER` | Durable Object `ResearchRateLimiter` (SQLite, migration `v1`) | Rate limit for `/api/research` |
| `MCP_STATE` | Durable Object `McpResearchState` (SQLite, migration `v2`) | Remote MCP: one instance holds MCP limits, concurrency and the evidence journal (D28) |
| `RESEARCH_LIMIT_PER_CLIENT`, `RESEARCH_LIMIT_GLOBAL`, `RESEARCH_LIMIT_WINDOW_SEC` | vars | Limit policy |
| `AUTH0_DOMAIN`, `AUTH0_AUDIENCE`, `AUTH0_ALLOWED_CLIENT_IDS` (optional) | vars (not secrets) | Remote MCP auth. Committed in `wrangler.jsonc` (approved tenant, dedicated API, Claude Code client only). If they are emptied, `/mcp` returns 503 |
| `APPROVAL_AUTH0_CLIENT_ID` | var (not a secret) | Human approval channel `/approvals/*` (D32): the client id of the Auth0 Regular Web Application "LongTail Approval (web)", `ssRsahSbdqFjfl5rfZnNoJbuG19nTbrV`. **Not** an MCP client: it is not in `AUTH0_ALLOWED_CLIENT_IDS`, so its tokens cannot call `/mcp`. Without it, or without its secret, remote `run_router_loo` returns `approval_unavailable` and `/approvals/*` returns 503 |

## Secrets (names only; set by Owner with `wrangler secret put <NAME>`)
| Name | Required | Notes |
|---|---|---|
| `COINGECKO_API_KEY` | yes | All `/api/*` data |
| LLM API key (see `.env.example`) | for research | Without it, `/api/research` returns `facts_only` |
| `RATE_LIMIT_HASH_KEY` | **yes** for research | `openssl rand -hex 32`. HMAC key for client IPs; must be ≥ 32 UTF-8 bytes, otherwise `/api/research` returns 503 (fails closed). |
| `JUPITER_API_KEY` | recommended | Keyless Jupiter is 0.5 RPS |
| `APPROVAL_AUTH0_CLIENT_SECRET` | **yes** for remote probes (D32) | Client secret of "LongTail Approval (web)", used only by the Worker for the `/approvals/callback` code exchange (`client_secret_post`). Never committed, logged or sent to the browser. Without it the approval channel fails closed (503). |
| `SOLANA_RPC_URL` | recommended | Provider URL (may embed a key, so treat it as a secret). Default public RPC is rate-limited. |
Optional vars: `COINGECKO_BASE_URL`, and the LLM base URL and model overrides (see `.env.example`).

## Remote MCP (D28)

**What deploying this branch adds:**

- the Durable Object class `McpResearchState`, via migration `v2`, which is additive;
- the routes `/mcp` and `/.well-known/oauth-protected-resource[/mcp]`.

**Before deploying:**

1. Done: `fetch_redirect_error` is in `wrangler.jsonc` on main (PR #8), with its regression test in `test/deploy.test.ts`.
2. Auth0 setup (docs/MCP.md, status table).
   - **Configuration committed in `wrangler.jsonc`** (f3f33f6): the tenant `dev-1m6vimn8hrip5klq.us.auth0.com`, the API identifier `https://longtail-exit-radar.proofmeter.workers.dev/mcp`, and the client allowlist (the Claude Code Native app only).
   - **Dashboard settings verified** (Owner screenshots): Enable RBAC ON, Add Permissions in the Access Token ON, Resource Parameter Compatibility Profile ON (tenant-wide), DCR OFF, CIMD Registration and Dynamic CIMD Registration OFF. The Default Audience and ProofMeter are unchanged.
   - **Client:** a manually pre-registered Auth0 Native application, `ZjR3NH1gLbp0Czf7VAjZvz80EqL8ViX8`. It is a public client with no secret, uses Authorization Code + PKCE, has the fixed callback `http://localhost:8765/callback`, and holds an explicit grant for both permissions. No domain-level connection is required.
   - **Codex:** not authorized; a separate future decision.
   - **Unverified:** a real Auth0 browser login, and the production deployment.
3. Done (committed configuration): `AUTH0_DOMAIN`, `AUTH0_AUDIENCE` and `AUTH0_ALLOWED_CLIENT_IDS` are in `wrangler.jsonc`. The allowlist holds only the Claude Code Native app; Codex is not authorized yet. `wrangler deploy` overwrites the Worker's vars with the file's values, so change them only in reviewed commits. A value set in the dashboard is lost on the next deploy, because `keep_vars` is not used.
4. No new secrets are needed: the Durable Object reuses `COINGECKO_API_KEY` and `JUPITER_API_KEY`.

If the Auth0 vars are emptied or misconfigured, `/mcp` returns 503 (fail closed).

## Human approval channel (D32)

The browser approval pages `/approvals/*` use their own Auth0 client, separate from the MCP clients.

| Setting (Owner, Auth0 dashboard) | Value |
|---|---|
| Application | "LongTail Approval (web)", Regular Web Application, `ssRsahSbdqFjfl5rfZnNoJbuG19nTbrV` |
| Allowed Callback URL | `https://longtail-exit-radar.proofmeter.workers.dev/approvals/callback` (exact) |
| Token endpoint authentication | Client Secret (Post) |
| Grant types | Authorization Code only |
| ID token signing | RS256, OIDC Conformant |
| Connections | the same as the Claude Code Native client, so the human's `sub` equals the agent's `sub` |
| APIs | none (it requests only `openid`) |

**Configuration:**

1. Committed: `APPROVAL_AUTH0_CLIENT_ID` in `wrangler.jsonc` vars. `AUTH0_DOMAIN` is reused as the issuer.
2. Owner only: `npx wrangler secret put APPROVAL_AUTH0_CLIENT_SECRET` (paste at the prompt; never in a file, flag or shell history).
3. The web client is **not** added to `AUTH0_ALLOWED_CLIENT_IDS`. That allowlist stays the Claude Code Native client only; `test/deploy.test.ts` checks both.

**What deploying main adds:** the harness (`request_approval`, `get_approval_status`, gated `run_router_loo`) and the `/approvals/*` routes. No new Durable Object class or migration: approvals live in `McpResearchState`.

**Smoke test after deploy (no approval needed):**

- `curl -s -o /dev/null -w "%{http_code}\n" https://longtail-exit-radar.proofmeter.workers.dev/approvals/apr_00000000000000000000000000000000` prints `404` when configured, `503` when the id or secret is missing. `200` means the SPA answered (routing broken).
- Then one real browser approval (docs/CLAUDE_E2E.md) before claiming the channel works in production.

## Rate limit (`/api/research`, D23)
- **Owner-approved production policy (D23, 2026-12-14):** **5 per client per hour, 50 globally per hour, 3600-second fixed window**.
- Each research run makes at most 2 LLM calls, so the global cap bounds LLM spend at 100 calls per hour.
- One coordinated Durable Object instance holds the global and all per-client counters. Both limits are checked first; both counters are incremented only if both pass, in one synchronous step. **A rejected request consumes neither quota**, and concurrent requests cannot exceed either limit.
- Windows are fixed and epoch-aligned: with `RESEARCH_LIMIT_WINDOW_SEC=3600`, every UTC clock hour (hh:00:00–hh:59:59) is one window, so a client can make up to 5 runs at 10:59 and 5 more at 11:00. `Retry-After` is the number of seconds until the window ends. An alarm deletes finished windows.
- Client identity: `CF-Connecting-IP` only. `X-Forwarded-For` and similar headers are ignored. Requests without it share one `anonymous` bucket.
- Stored key: `HMAC-SHA-256(RATE_LIMIT_HASH_KEY, ip)`, truncated to 128 bits. The raw IP is never stored.
- Over the limit: `429 {"error":"rate limit exceeded","scope":"client"|"global","retryAfterSec":n}` plus a `Retry-After` header. The check runs after input validation and before any upstream call.
- Fails closed with 503 in these cases: missing binding; `RATE_LIMIT_HASH_KEY` missing or shorter than 32 UTF-8 bytes (`openssl rand -hex 32` gives 64); invalid vars; a Durable Object error or malformed reply. There is no in-memory fallback in production. (`src/ratelimit/memory.ts` is used only by `scripts/dev-api.ts` and the tests.)
- To change the policy, edit `vars` in `wrangler.jsonc` and redeploy. Changing the window length starts fresh counters, because the window length is part of the key.

## Commands
```bash
npm ci && npm run typecheck && npm run build && npm test
npx wrangler deploy --dry-run --outdir /tmp/wr      # bundle + config check, no upload (runs in CI)
# Owner only:
npx wrangler login
npx wrangler secret put COINGECKO_API_KEY            # repeat for each secret above
npx wrangler secret put APPROVAL_AUTH0_CLIENT_SECRET # D32 approval web client
npx wrangler deploy                                  # deploys dist/ + Worker + DO migrations v1 (ResearchRateLimiter) and v2 (McpResearchState)
```
Local full-stack (real workerd and Durable Object, no `.env` keys):
`npx wrangler dev --env-file <empty file> --var RATE_LIMIT_HASH_KEY:$(openssl rand -hex 32)`.
The day-to-day dev loop is unchanged: `npm run dev:api` + `npm run dev:web`.

## Smoke test (after deploy)
1. `GET /` and `GET /token/DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263` return 200 HTML.
2. `GET /api/nope` returns 404 JSON.
3. `GET /api/radar` returns 200 with `candidates`; `GET /api/radar?sort=bogus` returns 400.
4. `GET /api/token/<mint>` returns 200 with `exitLadder`.
5. `GET /api/research?mint=bad` returns 400 and does not consume quota.
6. One explicit research run from the UI returns `complete` or `facts_only`. Repeat past the per-client limit and expect 429 with `Retry-After`.
7. `wrangler tail`: no secrets and no IPs in the logs.

## Rollback
- `npx wrangler deployments list`, then `npx wrangler rollback <version-id>` (Owner). Rollback covers code and assets.
- Durable Object migrations do not roll back.
  - `v1` only creates the class, and its stored state is transient (at most one window).
  - `v2` creates `McpResearchState`, whose state is **persistent**: remote MCP evidence-journal records, up to 200 per principal (oldest deleted first), and the MCP limiter events.
  - Rolling back the Worker code does not remove the class or that data. Deleting it needs a separate `deleted_classes` migration, an Owner decision.
- Emergency stop for research spend: set `RESEARCH_LIMIT_GLOBAL` to `"0"` and redeploy, or delete the LLM API key (research then returns `facts_only`).

## Known limitations
- No custom domain or routes configured; the Worker will be on `*.workers.dev` until the Owner adds DNS.
- Abandoned research requests are not cancelled server-side.
- Isolate-local CoinGecko/Jupiter TTL caches and request spacing remain per isolate, and upstream rate limits are not coordinated across isolates.
- Two paths have Durable Object-backed cross-isolate limits: `/api/research` (`RESEARCH_LIMITER`, D23) and remote `/mcp` (`MCP_STATE`, D27 limits, D28).
- Remote MCP probes run inside the single `MCP_STATE` instance, so their Jupiter request spacing is shared.
- `/api/radar`, `/api/token` and `/api/resolve` have no per-client limit (a separate Owner launch decision). Each request costs up to 33 CoinGecko or 6 RPC/Jupiter calls.
