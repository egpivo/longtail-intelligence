# Codex adapter

**Status: not production-supported. Blocked on an Owner-approved Auth0 client.**

The Codex adapter is thin: it carries config and instructions only. It talks to the same `/mcp` endpoint, registry and journal as every other host.

## Redirect URI
- Verified from the Codex source (`rust-v0.172.0`); not yet observed in a real login.
- With `callback_url = "http://127.0.0.1/callback"` and `callback_port = 8766`, Codex sends `redirect_uri = http://127.0.0.1:8766/callback`. This holds because the LongTail Auth0 tenant advertises issuer binding.
- Without `callback_url`, Codex would append a server-specific id: `.../callback/wjR46qNVhivo`.
- Details: docs/MULTI_AGENT_COMPATIBILITY_V1.md §5.

## What works now
- `config.toml.example` loads in the real Codex CLI. `npm run agents:check-codex` checks it with codex-cli 0.172.0 offline: the transport is `streamable_http`, approval enums are validated, and the result is `auth_status: not_logged_in`.
- The skill is in `.agents/skills/longtail-exit-research/` in this repository. Codex scans `.agents/skills` from the working directory up to the repo root. For another project, run `npm run skills:install -- <project-dir>`.

## Blocked
- LongTail has registration (DCR/CIMD) off.
- The server's `azp` allowlist contains only the Claude Code client.
- A Codex Native client with the exact callback `http://127.0.0.1:8766/callback` must be created by the Owner. The proposed settings are in docs/MULTI_AGENT_COMPATIBILITY_V1.md §5.
- Do **not** use the Claude Code client id.

## After approval (Owner)
1. Create the Auth0 Native app with the settings in §5, then add its id to `AUTH0_ALLOWED_CLIENT_IDS` through a reviewed PR and deploy.
2. Put the config in `~/.codex/config.toml`, or in `<project>/.codex/config.toml` for a trusted project, with the real `client_id`.
3. Run `codex mcp login longtail` and complete the Auth0 login. `codex mcp list` should show the server as logged in.
4. Run a read-only E2E: list the tools (six before D32; eight once D32 is deployed), `resolve_capabilities` (B, BONK, $100) twice with identical ids, `get_research_evidence` on an existing run, and a clarification trace. Run no probe without an Owner-confirmed budget.
5. Only after step 4 passes is Codex production-supported.

## Approval
- `run_router_loo` always prompts (`approval_mode = "prompt"`), and other writing tools prompt under `writes`.
- Do not run LongTail in an auto-approve mode. Since D32 the remote server also requires its own browser approval for every `run_router_loo` call (host auto-approval cannot satisfy it), but host prompts remain the first line for the other write tools.
