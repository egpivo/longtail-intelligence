# MCP research provider (D27)

## Architecture

```
Agent hosts                       Provider (src/mcp)                                  Research Engine (LLM-free)
 stdio MCP  scripts/mcp-stdio.ts ─┐
 remote HTTP src/mcp/http.ts (D28)┼─▶ ResearchProvider.call(principal, tool, args)
 (CLI uses the engine directly) ──┘     1 capability check (fail closed)
                                        2 strict zod schema (bounded)
                                        3 ResourceLimiter (rate, budget, concurrency)   ─▶ src/routing (LOO harness)
                                        4 Journal (dedupe, principal-scoped, scrubbed)  ─▶ src/radar (discovery)
                                        5 deadline + request-capped adapter             ─▶ src/sources (allowlisted HTTP)
```

- The LLM never computes metrics. Tools return the engine's deterministic output.
- `npm run probe:routing` and the MCP tool `run_router_loo` call the same `runExperiment` / `buildReport` code.

## Capabilities and tools

| Capability | Tool | Live requests | Arguments (all `.strict()`) |
|---|---|---|---|
| `longtail.read` | `discover_tokens` | CoinGecko only (radar budget, D16); writes a discovery record | `limit` 1–10, `sort?` (radar fields), `order` |
| `longtail.read` | `inspect_route_composition` | none (journal) | `runId` (`run_…`), `setId?` |
| `longtail.read` | `get_research_evidence` | none (journal; routing and discovery records) | `runId`, `includeRaw` (bool) |
| `longtail.read` | `get_research_report` | none (journal; completed `run_router_loo` records). MCP Apps UI `ui://longtail/research-report-v1.html`; see [MCP_APPS.md](MCP_APPS.md) | `runId` |
| `longtail.routing_probe` | `run_router_loo` | ≤ sizes × obs × (2 + routers) Jupiter + 1 CoinGecko | `mint` (base58), `sizesUsd` 1–3 values in [10, 100000], `routers` ⊆ documented, `observationsPerSize` 1–2, `seed`, `maxDriftBps` 0.5–50, `maxBracketSpanSec` 5–60, `idempotencyKey?` |

- Missing, empty, unknown or duplicate capabilities fail closed. The stdio server refuses to start in that case.
- Only tools allowed by the granted capabilities are registered.
- **MCP annotations:**
  - `run_router_loo` and `discover_tokens` are `readOnlyHint: false`, `destructiveHint: false`, `openWorldHint: true`: they consume provider API quota and write a local journal record, but change no on-chain state. Their descriptions say so.
  - `inspect_route_composition`, `get_research_evidence` and `get_research_report` are `readOnlyHint: true`, `openWorldHint: false`.
- No tool accepts a URL, header, HTTP method or arbitrary provider parameter.
- There is no signing, submission, wallet or swap tool, and a quote response that carries a transaction is rejected.

## Limits (defaults, `src/mcp/limits.ts`)

| Limit | Default |
|---|---|
| Requests per probe (budget reserved up front, then hard-capped in the adapter) | 30 |
| Probes per principal per rolling hour | 5 |
| Probe requests per hour, global | 300 |
| Read calls per principal per hour | 30 |
| Concurrent probes per principal / global | 1 / 2 |
| Probe deadline (see below) | 120 s |

- **Deadline semantics:**
  - At the deadline, an `AbortSignal` is fired.
  - The signal is passed through the adapter and `SourceClient` to `fetch`, where it is combined with the 20 s per-request timeout, so an in-flight Jupiter request is aborted. That arm is recorded as `failed: timeout: in-flight request aborted at probe deadline`.
  - Arms after the deadline are not sent and are recorded as `failed: … request not sent`.
  - The run stays visible with the issue "probe deadline reached".
  - The CoinGecko reference call is not aborted; it has its own 20 s timeout.
- **Request accounting:** `requestsIssued` counts every attempted upstream call: each CoinGecko client call, including failed ones, plus each quote handed to the transport, including failed or aborted ones. It cannot exceed the reserved budget, because the adapter refuses requests past its cap.
- **Cleanup:** the concurrency slot is released in `finally`, which also covers a journal write failure on the first record.
- Limit errors carry `retryAfterSec`.
- A full-size probe (3 sizes, 2 observations, 4 routers) costs 36 Jupiter + 1 CoinGecko requests, so it is refused at the 30-request cap.
- At 1 RPS, a 25-request probe takes about 28 s.

## Evidence journal

- **Record contents:**
  - run id, principal, tool, validated args, dedupe key (SHA-256 of principal + tool + canonical args), timestamps;
  - status: running, completed or failed;
  - request budget and requests issued;
  - config;
  - raw observations;
  - derived report;
  - validation (`ok`, issues);
  - unresolved arms;
  - outcome.
- **Discovery records** (`tool: discover_tokens`) hold:
  - the run id and validated args;
  - `generatedAt`, the request bound and requests issued;
  - the selected candidate mints;
  - per-feed status, errors and CoinGecko provenance;
  - per-candidate provenance and coverage, as returned by the sources, with no invented entries;
  - unresolved fields and caveats.

  Metric values are stored once, in `result`. Discovery records are never deduped, because every call is a new observation.
- **Scrubbing:** credential-named keys (`authorization`, `x-api-key`, `apiKey`, `bearer`, `*_token`, `secret`, `password`, …) are redacted before anything is stored.
- **Storage:** `MemoryJournal` for tests; `FileJournal` at `.longtail/journal/<principal-dir>/<runId>.json` (gitignored) for stdio. Reads are always principal-scoped.
- **Dedupe:**
  - an identical completed request within 10 minutes, or one carrying the same `idempotencyKey`, returns the existing run;
  - an identical running request is refused with `duplicate_running`;
  - failed runs are not reused.

## Local use (stdio)

```bash
LONGTAIL_MCP_CAPABILITIES=longtail.read npm run mcp:stdio
LONGTAIL_MCP_CAPABILITIES=longtail.read,longtail.routing_probe npm run mcp:stdio
```

- Example Claude Code registration: `claude mcp add longtail -e LONGTAIL_MCP_CAPABILITIES=longtail.read -- npm --prefix <repo> run -s mcp:stdio`.
- Keys are read from `.env` by Node and never appear in tool output.
- **Identity:** the principal is `local`, i.e. the process owner. stdio has no authentication; the trust boundary is the local user account.

## Remote MCP (D28): Streamable HTTP on the Worker, Auth0 sign-in

```
Claude Code / Codex ──HTTPS POST /mcp──▶ Worker: handleMcp (src/mcp/http.ts)
   (plugin: plugins/longtail-research)     1 Auth0Verifier: Bearer JWT, RS256, JWKS, exact iss/aud,
                                             lifetime cap, optional azp allowlist
                                           2 principal = remote:<sub>; capabilities = Auth0 RBAC
                                             permissions (longtail.*), parsed fail-closed
                                           3 stateless MCP server with only the allowed tools
                                             (SDK WebStandard transport, cfworker JSON-schema validator)
                                         ──▶ Durable Object McpResearchState (one instance)
                                           4 re-validates principal + capabilities
                                           5 ResearchProvider.call: same code as stdio
                                             (limits and journal in the object's SQLite KV)
```

- **Discovery.**
  - `GET /.well-known/oauth-protected-resource[/mcp]` returns RFC 9728 metadata: the resource `<origin>/mcp`, the authorization server `https://<AUTH0_DOMAIN>/`, and the scopes `longtail.read` and `longtail.routing_probe`.
  - An unauthenticated `/mcp` request gets a 401 with `WWW-Authenticate: Bearer resource_metadata="…"`, so MCP clients can start the OAuth flow.
  - A token that carries no `longtail.*` permission, or an unknown one, gets a 403 with `insufficient_scope`.
- **Shared state.**
  - One Durable Object instance holds the limiter events and every remote principal's journal, so limits, concurrency and dedupe are global across isolates.
  - Journal keys use a 64-bit FNV-1a hash of the principal id. FNV-1a is a non-cryptographic key partition, not anonymization: the stored records still contain `principalId`, and isolation comes from the exact `principalId` check on every read, not from the hash.
  - Each principal keeps at most 200 records.
- **Fail closed.** With an empty `AUTH0_DOMAIN` or `AUTH0_AUDIENCE`, `/mcp` and the metadata endpoint answer 503. Both values are now set in `wrangler.jsonc`, so this applies only if they are removed or misconfigured.
- **Request size.** Request bodies are capped at 64 KiB by counting the bytes actually streamed; a missing or false `Content-Length` cannot bypass this. Oversize requests get a 413.
- **Limits.** Remote calls use the same limits as stdio, now global. A probe runs inside the Durable Object: at most 30 + 1 upstream requests and a 120 s deadline.

### Owner setup in Auth0 (approved plan)

The Owner's approved setup reuses the existing tenant and adds a separate API. The existing ProofMeter APIs and applications are **not** modified.

| Setting | Value |
|---|---|
| Tenant | `dev-1m6vimn8hrip5klq.us.auth0.com`, reused (`AUTH0_DOMAIN`) |
| API name | LongTail Exit Radar MCP (new, dedicated) |
| API identifier | `https://longtail-exit-radar.proofmeter.workers.dev/mcp` (`AUTH0_AUDIENCE`, equal to the MCP resource URL) |
| Signing algorithm | RS256 |
| RBAC | enabled, with **Add Permissions in the Access Token** enabled |
| Permissions | `longtail.read`, `longtail.routing_probe` |
| Resource Parameter Compatibility Profile | enabled |
| Default Audience | **unchanged** |

1. **Resource Parameter Compatibility Profile.**
   - MCP clients name the API with the RFC 8707 `resource` parameter, not Auth0's `audience` parameter. The profile makes Auth0 issue the access token for the API named by `resource`, so the Default Audience does not need to change and must not be changed.
   - **The profile is tenant-wide.** It also applies to ProofMeter's applications in this tenant. Check that ProofMeter's flows do not send a `resource` parameter that would now be interpreted differently.
2. **Permissions (RBAC).**
   - The verifier reads only the `permissions` claim (it falls back to `scope`), and only `longtail.*` values.
   - Give `longtail.routing_probe` only to trusted users: each call spends the operator's Jupiter and CoinGecko quota, within the D27 limits.
3. **Application grants are not user permissions.** Both are needed:
   - The **client grant** decides whether an application (the MCP client) may request tokens for this API, and with which scopes at most. MCP clients are **third-party applications** in Auth0, and a third-party application gets no access unless you create an **explicit client grant** for it.
   - **User permissions** (RBAC) decide what a signed-in user's token contains.
   - A user's token carries a permission only if the user holds it **and** the application's grant allows it.
4. **Registering MCP clients (Owner decision: a pre-registered Native application).**
   - **Claude Code** uses a manually created Auth0 **Native** application, "LongTail MCP - Claude Code":
     - fixed client id `ZjR3NH1gLbp0Czf7VAjZvz80EqL8ViX8`;
     - a **public client** with **no client secret** (token endpoint auth method `none`);
     - **Authorization Code + PKCE (S256)**, with Refresh Token;
     - a fixed loopback callback, `http://localhost:8765/callback`, so the client must use callback port 8765;
     - an explicit user-delegated client grant for both permissions.
   - **Registration endpoints are off.** Dynamic Client Registration is OFF, and Client ID Metadata Document (CIMD) Registration and Dynamic CIMD Registration are both OFF. The authorization server metadata advertises neither a `registration_endpoint` nor CIMD support, so no client can register itself.
   - **Domain-level connections are not needed.** The Native app is a first-party application with its own enabled connections (Username-Password and Google).
   - **Codex** registration is a separate, future decision. Its method (another Native app, CIMD or anything else) is not decided and should not be assumed.
5. **`AUTH0_ALLOWED_CLIENT_IDS`.**
   - It currently contains only the Claude Code Native app. Add another client id only after that client is approved and registered.
   - The allowlist is optional in the code. When it is empty, any client with a valid token for this audience is accepted. When it is set, tokens from other clients are rejected even if they carry the right permissions.

### Setting the Worker vars (`AUTH0_DOMAIN`, `AUTH0_AUDIENCE`, `AUTH0_ALLOWED_CLIENT_IDS`)

These values are not secrets, and they are committed in `wrangler.jsonc`.

- **Wrangler overwrites the dashboard.** `wrangler deploy` treats `wrangler.jsonc` as the source of truth and replaces the Worker's vars with the file's values. A value entered in the Cloudflare dashboard is therefore lost on the next deploy, replaced by the file's value. The only exception is `keep_vars: true`, which this project does not set.
- **Approach used:** the tenant domain, API identifier and client allowlist are in `wrangler.jsonc`, changed only in reviewed commits.
- **Alternatives:**
  - pass `--var AUTH0_DOMAIN:… --var AUTH0_AUDIENCE:…` on every `wrangler deploy`; forgetting it once disables `/mcp`;
  - enable `keep_vars`, which makes the deployed configuration differ from the repository, so it is not recommended.
- The approved values are now in `wrangler.jsonc`: the tenant domain, the API identifier, and `AUTH0_ALLOWED_CLIENT_IDS` = the Native app "LongTail MCP - Claude Code". Add the Codex client id there when it is registered.

### Install (users)

- **Claude Code plugin:**
  - `/plugin marketplace add egpivo/longtail-intelligence`
  - `/plugin install longtail-research@longtail-intelligence`
  - The repository is private, so only users with access to it can add the marketplace.
- **Claude Code plugin OAuth.** The plugin's `.mcp.json` carries the pre-registered client: `"oauth": { "clientId": "ZjR3NH1gLbp0Czf7VAjZvz80EqL8ViX8", "callbackPort": 8765 }`. These are the `oauth` fields of Claude Code's HTTP MCP server schema, as found in Claude Code 2.1.153. There is no secret. On the first call, Claude Code gets a 401, reads the protected-resource metadata, and opens the Auth0 login with that client id and the 8765 callback. Use `/mcp` to authenticate again.
- **Claude Code without the plugin** (an alternative, not in addition to it):
  - `claude mcp add --transport http longtail https://longtail-exit-radar.proofmeter.workers.dev/mcp --client-id ZjR3NH1gLbp0Czf7VAjZvz80EqL8ViX8 --callback-port 8765`
  - Do not register both the plugin server and a manual `longtail` server; remove one with `claude mcp remove longtail` or `/plugin uninstall`.
- **Codex:** not authorized. Its client id is not in `AUTH0_ALLOWED_CLIENT_IDS`, so Codex tokens are rejected until a separate decision registers and approves a Codex client.

### Verified locally (2026-12-13)

**Setup:**

- `wrangler dev`, with the Durable Object in workerd.
- A local RS256 JWKS issuer that signs test tokens.
- Claude Code 2.1.153 connected over HTTP, with the token in a `--mcp-config` header.

**Results:**

- **Tool lists:**
  - a read token showed 3 tools;
  - a probe token showed 4.
- **Discovery:** `discover_tokens` (limit 1, 4 CoinGecko requests) succeeded and was read back by the same principal. Another principal got `not_found`.
- **Routing probe:**
  - invalid `run_router_loo` arguments were rejected by the schema;
  - one minimal live probe ran inside the Durable Object: `jupiterz` excluded, 3 Jupiter + 1 CoinGecko requests, 1/1 stable.
- **Not verified:** the browser OAuth flow against a real Auth0 tenant.

**Found during the local run (since resolved):** at that time main lacked `compatibility_flags: ["fetch_redirect_error"]`, so every upstream fetch failed in workerd, and the run used `--compatibility-flags fetch_redirect_error`. PR #8 has since been merged; the flag is in main's `wrangler.jsonc` and covered by `test/deploy.test.ts`.

### Auth0 status (2026-12-13)

| Item | Status |
|---|---|
| Values committed in `wrangler.jsonc` (`AUTH0_DOMAIN`, `AUTH0_AUDIENCE`, `AUTH0_ALLOWED_CLIENT_IDS` = Claude Code Native app only) | **Committed** (f3f33f6) |
| Tenant issuer `https://dev-1m6vimn8hrip5klq.us.auth0.com/`, RS256 JWKS, PKCE S256 and auth method `none` advertised, no `registration_endpoint`, no CIMD advertised | **Verified** via public discovery |
| Enable RBAC | **Verified ON** (Owner screenshot) |
| Add Permissions in the Access Token | **Verified ON** (Owner screenshot) |
| Resource Parameter Compatibility Profile (tenant-wide) | **Verified ON** (Owner screenshot) |
| Dynamic Client Registration | **Verified OFF** (Owner screenshot and metadata) |
| CIMD Registration and Dynamic CIMD Registration | **Verified OFF** (Owner screenshot) |
| Native app "LongTail MCP - Claude Code" (`ZjR3NH1gLbp0Czf7VAjZvz80EqL8ViX8`): public client, no secret, Authorization Code + PKCE, Refresh Token, callback `http://localhost:8765/callback`, grant 2/2 | Reported by the Owner (dashboard) |
| Role `longtail-prober` assigned to the Owner's account | Reported by the Owner (dashboard) |
| Default Audience; ProofMeter APIs and applications | **Unchanged** |
| Codex client | **Not registered, not authorized**; a separate future decision |
| Real Auth0 browser login | **Unverified** |
| Production deployment | **Unverified** |

## Not done
- No frontend page and no MiniMax workflow.
- Not deployed, and no secrets or Cloudflare settings changed. Auth0 tenant setup is an Owner action.
