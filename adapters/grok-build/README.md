# Grok Build adapter

**Status: not yet supported.**
- No Auth0 client is approved for Grok.
- No authenticated connection or tool call has been made.

The adapter is thin: config and instructions only, using the same `/mcp` endpoint. It does no direct xAI API orchestration. Details and sources are in docs/MULTI_AGENT_COMPATIBILITY_V1.md §6.

Grok Build has two interfaces, and they are configured differently.

## Terminal UI (`grok` CLI): `config.toml.example`
- **Install the config** to `~/.grok/config.toml`, or to the project's `.grok/config.toml`. A project config applies only after the folder is trusted (`grok --trust` or the interactive grant).
- **OAuth:**
  - The `[mcp_servers.longtail.oauth]` table uses camelCase keys: `clientId`, `callbackPort = 8767`, `scopes`.
  - The redirect is `http://127.0.0.1:8767/callback`. This is verified in the source and validated offline, but not yet observed in a real login.
  - Do not use the flat `oauth_client_id` form, which gives a random port, or snake_case keys, which are silently ignored.
- **Approval:** `[permission] ask` for `longtail__run_router_loo`, `longtail__discover_tokens` and `longtail__record_execution_trace`. Never use `--always-approve`/`--yolo` with LongTail. Since D32 the remote server also requires its own browser approval for every `run_router_loo` call, which host auto-approval cannot satisfy.
- **Skill:**
  - Grok discovers the generated `.agents/skills/longtail-exit-research/` in a trusted folder (validated offline).
  - For other projects, run `npm run skills:install -- <project-dir>`.
- **Validate offline:** `GROK_BIN=/path/to/grok npm run agents:check-grok`.
  - It loads the config and skill in an isolated `GROK_HOME` and a temporary trusted project.
  - It checks the parsed OAuth fields, the 3 ask rules (none skipped) and skill discovery.
  - It skips when `grok` is not installed.

## Agents Window (desktop app): `agents-window.mcp.json.example`
- **Install the config** to `.cursor/mcp.json` or `~/.cursor/mcp.json`. The fields are the documented `auth.CLIENT_ID` and `scopes`.
- **Redirect** is fixed by the vendor: desktop `http://localhost:8787/callback`.
- **Not validated.** The desktop app was not installed.

## Blockers (Owner decisions)
1. Create a Grok Auth0 Native client (public, PKCE):
   - callback `http://127.0.0.1:8767/callback`;
   - plus `http://localhost:8787/callback` only if the Agents Window is in scope.

   Then add it to `AUTH0_ALLOWED_CLIENT_IDS` and deploy. Never reuse the Claude Code client.
2. Run an authenticated read-only E2E:
   - the expected tools (six before D32; eight once D32 is deployed);
   - deterministic `resolve_capabilities`;
   - `get_research_evidence` on an existing run;
   - a clarification trace.

   No probe without an Owner-confirmed budget.
3. Only then mark it supported.

## Installing `grok`
- **Official installers.** `https://x.ai/cli/unified/install.sh` is the documented one. It edits shell rc files and `~/.local/bin`, and links `agent`/`cursor-agent`. Read it before running it.
- **What V1 did instead.** It fetched `agent-host-<version>-<platform>` plus `.sha256` from `https://x.ai/cli/unified/`, verified the SHA-256 and the code signature, and ran the binary from a scratch directory with an isolated `GROK_HOME`.
