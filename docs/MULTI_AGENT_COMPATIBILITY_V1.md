# LongTail Agent Kit: Multi-Agent Compatibility V1

**Status as of the v0.9.0 public release (2026-12-15):** Claude Code is supported (production E2E on 2026-12-14). Claude Chat and ChatGPT clients are allowed in the production configuration; Claude Chat connects and lists tools, ChatGPT is not verified. Codex and Grok Build are **not supported** (no approved OAuth client). The rest of this document is the original analysis, done on **2026-12-14**.

**Principle:** one core, multiple agents, shared research memory. Every host uses the same Remote MCP endpoint, capability registry, CORDIS resolver, journal, receipts and traces. A host adapter only connects, authenticates and installs the skill.

## 1. Layers

| Layer | What | Where | Per host? |
|---|---|---|---|
| **A. LongTail Core** | `ResearchProvider`, `/mcp`, the six tools (eight since D32: plus `request_approval`, `get_approval_status`), capability registry, CORDIS resolver, journal, receipts, traces, dedupe, limits | `src/`, `capabilities/`, `https://longtail-exit-radar.proofmeter.workers.dev/mcp` | No: one deployment |
| **B. Agent adapters** | MCP connection config, OAuth instructions, skill installation, tool approval settings | `adapters/claude-code/`, `adapters/codex/`, `adapters/grok-build/` | Yes, thin, with no research logic |
| **C. Shared skill** | One canonical workflow | `plugins/longtail-research/skills/longtail-exit-research/SKILL.md` | No: generated copies only |

## 2. Status levels

| Level | Meaning |
|---|---|
| **Documented** | Stated in official host documentation or source. Not run by us. |
| **Validated offline** | The real host binary parsed our config or discovered our skill, in an isolated home directory, with no login and no request to LongTail. **This says nothing about connectivity.** |
| **Authenticated and tool-tested** | A real OAuth login against the LongTail Auth0 tenant, then real LongTail tool calls. |
| **Production-supported** | Authenticated and tool-tested on the production Worker, with an approved Auth0 client in `AUTH0_ALLOWED_CLIENT_IDS`. |

## 3. Compatibility matrix

| Capability | Claude Code | Codex (CLI 0.172.0) | Grok Build TUI (`grok` 2.0.21 / public 1.0.112) | Grok Build Agents Window (desktop) |
|---|---|---|---|---|
| Remote MCP, streamable HTTP | Production-supported | Validated offline (`codex mcp list`: `streamable_http`) | Validated offline (`grok mcp list`: parsed, project scope) | Documented (`.cursor/mcp.json`) |
| OAuth with a pre-registered client | Production-supported (port 8765) | Documented and source-verified; redirect derived below | Source-verified and validated offline (`[oauth] clientId`, `callbackPort`) | Documented (`auth.CLIENT_ID`, fixed redirect) |
| Skill discovery (`.agents/skills`) | n/a (plugin skill) | Documented | Validated offline (`grok inspect`, trusted folder) | Documented |
| Project-level config | Production-supported (plugin) | Documented (`.codex/config.toml`, trusted projects only) | Validated offline (`.grok/config.toml`, trusted folders only) | Documented (`.cursor/mcp.json`) |
| Tool approval for MCP tools | Production-supported | Validated offline (strict `approval_mode` enum) | Validated offline (3 `ask` rules loaded, 0 skipped) | Not verified |
| Authenticated and tool-tested | **Yes** (2026-12-14) | No | No | No |
| **Status** | **Production-supported** | **Not yet supported** | **Not yet supported** | **Not yet supported** |

**Sources:**

| Host | Source | Notes |
|---|---|---|
| Claude Code | this repository's plugin and the 2026-12-14 production E2E | |
| Codex docs | https://learn.chatgpt.com/docs/extend/mcp, https://learn.chatgpt.com/docs/config-file/config-reference, https://learn.chatgpt.com/docs/build-skills | `developers.openai.com/codex/*` redirects here |
| Codex source | `github.com/openai/codex` tag `rust-v0.172.0`, `codex-rs/rmcp-client/src/perform_oauth_login.rs` and `oauth_callback.rs` | Same logic on main `2cf1fa1`, 2026-12-14 |
| Grok docs | https://docs.grok.com/build/overview, https://docs.grok.com/build/features/mcp-servers, https://docs.grok.com/build/features/skills-plugins-marketplaces, https://docs.grok.com/build/agents-window/mcp, https://docs.grok.com/build/agents-window/skills | No page dates shown |
| Grok source | `github.com/xai-org/grok-build` `2bdd1d6` (2026-09-29): `crates/codegen/xai-grok-mcp/src/oauth.rs`, `xai-grok-config/src/mcp_server_config.rs`, user guide `08-skills.md`, `10-hooks.md`, `22-permissions-and-safety.md` | The source predates the binary, so every conclusion is re-checked on the binary |

## 4. Portable skill

- **One source.** The canonical file stays where the Claude plugin loads it.
- **Generated copy.** `npm run skills:build` writes **one** byte-identical copy, `.agents/skills/longtail-exit-research/SKILL.md`.
- **CI check.** `npm run skills:check` runs in CI and in tests.
- **Other projects.** Use `npm run skills:install -- <project-dir>`.
- **Discovery:**
  - Codex: documented to scan `.agents/skills` from the working directory up to the repo root.
  - Grok TUI: validated offline. `grok inspect` lists `longtail-exit-research` from `.agents/skills` once the folder is trusted.
  - Grok Agents Window: documented to scan `.agents/skills` and `.cursor/skills`.
- **No `.grok/skills` copy.** The TUI also reads `.grok/skills`, but does not require it. With both present, Grok keeps only the `.grok/skills` one (validated offline), so a second copy would only add drift risk.
- **Folder trust (Grok TUI).** Project skills and `.grok/config.toml` load only in trusted folders (`grok --trust` or the interactive grant; stored in `~/.grok/trusted_folders.toml`). An untrusted checkout silently loads neither.
- **SHA-256 repositories.** This repository uses SHA-256 git objects. Grok 2.0.21 reports `projectRoot: null` for it, but still discovers `.agents/skills` from the repository root when started there. Starting from a subdirectory is not verified.

## 5. Codex

**Config:** `adapters/codex/config.toml.example`. It has:
- six-tool `enabled_tools`;
- `default_tools_approval_mode = "writes"`;
- `run_router_loo` set to `approval_mode = "prompt"`;
- an `[oauth]` table with `client_id` (placeholder), `callback_url = "http://127.0.0.1/callback"` and `callback_port = 8766`.

`npm run agents:check-codex` validates it with the real CLI in an isolated `CODEX_HOME`.

### Redirect URI (verified from source; not yet observed in a real login)
In `rust-v0.172.0`, `perform_oauth_login.rs`:
1. The listener binds `127.0.0.1:<callback_port>`, or an ephemeral port if `callback_port` is unset.
2. **Without `callback_url`**, a pre-registered client gets a server-specific callback id appended to the path: `http://127.0.0.1:8766/callback/<id>`. The id is the base64url of the first 9 bytes of SHA-256 over the MCP URL; for LongTail it is `wjR46qNVhivo`.
3. **With `callback_url`** and no port in it, Codex inserts the listener port (RFC 8252 loopback) and uses the URL unchanged. That only holds if the authorization server supports issuer binding. Otherwise Codex falls back to the default callback with the id appended.
4. The LongTail Auth0 tenant advertises `authorization_response_iss_parameter_supported: true` (checked on the public metadata), so issuer-bound mode applies.

The result with our config is `redirect_uri = http://127.0.0.1:8766/callback`.
- The host is `127.0.0.1`, not `localhost`.
- The path is `/callback`.
- `callback_port` changes only the port. `callback_url` controls the full URI.

### Proposed Codex Auth0 client (Owner decision, not done)

| Setting | Value |
|---|---|
| Application | Native, "LongTail MCP - Codex", separate from the Claude Code client |
| Client type | Public: no secret, token endpoint auth `none` |
| Grant | Authorization Code + PKCE (S256), Refresh Token |
| Allowed Callback URL | `http://127.0.0.1:8766/callback` (exact) |
| API grant | Explicit user-delegated grant for `longtail.read` and `longtail.routing_probe` |
| Registration | DCR and CIMD stay off |
| Allowlist | Add the id to `AUTH0_ALLOWED_CLIENT_IDS` (reviewed PR plus Owner deploy) |

**Still not verified** (needs the first real login):
- that Auth0 accepts the request and the redirect exactly as derived;
- the token audience derived from the protected-resource metadata;
- the Codex IDE extension and desktop app. We validated the CLI only; the docs say they share `config.toml`.

## 6. Grok Build

Grok Build has **two interfaces with different configuration**. The docs are explicit:
- **Terminal UI** (`grok` CLI):
  - config: `~/.grok/config.toml` or the project's `.grok/config.toml`;
  - skills: `.grok/skills` and `.agents/skills`, plus Claude and Cursor compatibility directories.
- **Agents Window** (desktop app; download via cursor.com):
  - config: `.cursor/mcp.json` or `~/.cursor/mcp.json`;
  - skills: `.agents/skills` and `.cursor/skills`;
  - fixed OAuth redirects: desktop `http://localhost:8787/callback`; web/agents `https://www.cursor.com/agents/mcp/oauth/callback`.

### Terminal UI OAuth (source-verified and validated offline; not authenticated)
- **Redirect.** `xai-grok-mcp/src/oauth.rs` binds `127.0.0.1:<callbackPort>` (port 0 = random when unset) and sends `redirect_uri = http://127.0.0.1:<port>/callback`.
- **Where `callbackPort` comes from.** Only from the `[mcp_servers.<name>.oauth]` table, with camelCase keys `clientId`, `callbackPort` and `scopes` (`xai-grok-config/src/mcp_server_config.rs`).
- **Pitfalls, validated on the binary:**
  - The flat `oauth_client_id` form never sets a callback port (random port).
  - snake_case keys inside `[oauth]` are silently ignored.
  - A value of the wrong type silently drops the server.
  - `agents:check-grok` therefore compares the parsed result exactly; a test shows it catches the snake_case mistake.
- **Pre-registered client.** With `clientId` set, Grok skips dynamic registration ("Using BYO client credentials"). Without it, it attempts DCR, which LongTail has off.
- **Our config:** `clientId` (placeholder), `callbackPort = 8767`, both scopes, giving `http://127.0.0.1:8767/callback`. The transport is streamable HTTP (the `url` form).
- **Approval:** `[permission] ask` for `MCPTool(longtail__run_router_loo)`, `…discover_tokens` and `…record_execution_trace`. All three load, none skipped.

### Agents Window (documented only)
- `adapters/grok-build/agents-window.mcp.json.example` uses the documented `auth.CLIENT_ID` and `scopes`.
- It is not validated: the desktop app is not installed.
- Its redirect is fixed by the vendor (`http://localhost:8787/callback`), so a Grok Auth0 client would need that as an additional allowed callback.

### Proposed Grok Auth0 client (Owner decision, not done)
Mirror the Codex client: Native, public, PKCE.
- Allowed callbacks: `http://127.0.0.1:8767/callback` for the TUI, plus `http://localhost:8787/callback` only if the Agents Window is approved.
- Same API grant. DCR/CIMD off. Allowlist entry.

### Grok CLI installation (V1 evidence)
- **Installers inspected, not run.** Both official installers (`https://x.ai/cli/install.sh` and `https://x.ai/cli/unified/install.sh`) were downloaded and read. Neither uses sudo, but both edit shell rc files and `~/.local/bin`. The unified installer also links `agent`/`cursor-agent`, which can take over another tool's commands.
- **What we did instead:**
  - followed the unified installer's own verification step by hand: fetched `agent-host-2.0.21-macos-aarch64` and its `.sha256` from `https://x.ai/cli/unified/`;
  - checked the SHA-256 (PASS) and the Apple code signature (TeamIdentifier `5Y6N3AJ54S`);
  - kept the binary in a scratch directory and ran it only with an isolated `GROK_HOME`.
- **Not done:** no PATH change, no rc edit, no login. The classic installer has no checksum step.

## 7. Shared identity and memory

- **Human identity** is the Auth0 `sub`. The journal, receipts and traces are keyed by principal = `sub` in the single `McpResearchState` DO. The same Auth0 user from any host has the same `sub`, so research memory is shared with **no change**. Different users stay isolated: every read re-checks the exact principal.
- **Capabilities** are Auth0 RBAC permissions, intersected with the client grant. A host cannot gain capabilities.
- **Agent identity** (host and model): the token's `azp` identifies the client application, and therefore the host, but it is not stored today.
- **Workflow identity** is `traceId`, already bound to call receipts.

### Proposal: optional agent metadata (not implemented)
- **Shape.** An optional, strict `agent` object on `record_execution_trace`: `{ agentHost, agentVersion?, modelId?, skillVersion?, workflowId? }`.
- **Validation.** Agent-reported, bounded and sanitized like notes. `agentHost` is cross-checked against the server-derived host from `azp`.
- **Storage.** `reported.agent` plus `verified.client`.
- **Backward compatibility:**
  - The field is optional; existing traces, receipts and journal records are untouched.
  - It enters the content hash only when present.
  - The manifest is bumped to 1.1.0.
  - No stored-record migration is needed.
- **Approval.** Requires Owner approval, because it changes a production tool schema.

## 8. Security

**Unchanged:**
- DCR and CIMD off;
- scopes;
- secrets;
- Auth0 and Cloudflare settings;
- user isolation;
- the `azp` allowlist (Claude Code only);
- adapters configure only the LongTail endpoint.

**Known limitation (superseded on the remote server by D32, Shared Agent Harness V1; see docs/SHARED_AGENT_HARNESS_V1.md: once the approval channel is configured, remote `run_router_loo` needs a server-issued single-use approval token, so host auto-approval cannot run it; until configured it is unavailable).** Before D32, `approval: per_call` was enforced by the skill, the agent and host-side prompts: Claude permissions, Codex `approval_mode = "prompt"`, Grok `ask` rules. The provider does not verify a human approval. A host run in an auto-approve mode can call `run_router_loo` without a human prompt (Grok `--always-approve`/`bypassPermissions`, Codex `approve`), though only within the server-enforced scopes, budgets, rate limits and concurrency.

### Proposal: server-side approval (future, not implemented)
1. `run_router_loo` without an `approvalToken` returns `approval_required`, with a short-lived `approvalRequestId` bound to: principal, normalized args, budget and `traceId`.
2. The human approves out of band, on a LongTail page behind the same Auth0 login that shows the mint, sizes, routers and budget. This is independent of the agent's token.
3. The server issues a single-use `approvalToken` (DO, TTL about 5 minutes, consumed write-ahead like receipts).
4. The probe is accepted only with a matching, unconsumed token. Dedupe hits need none.

**Open question:** headless UX. MCP elicitation is answered by the host, so it is not independent of the agent.

## 9. Not in V1
- New algorithms, routing or strategies.
- Supabase or new databases.
- Auth0, Cloudflare or secret changes.
- Deploys or logins on Codex/Grok.
- Direct xAI API orchestration. The xAI API "Remote MCP tools" is a separate product with static tokens only.
- Cross-agent delegation.
- Evolution Engine changes.
