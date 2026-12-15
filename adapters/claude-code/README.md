# Claude Code adapter

**Status: production-supported.** Verified on 2026-12-14 with an authenticated E2E on Worker `05e39c63`.

The Claude Code adapter is the existing plugin. Nothing is duplicated here.

- **MCP and OAuth:** `plugins/longtail-research/.mcp.json`. It points at the remote `/mcp` with the pre-registered Auth0 Native client and callback port 8765 (see docs/MCP.md).
- **Skill:** the canonical `plugins/longtail-research/skills/longtail-exit-research/SKILL.md`.
- **Install:** `/plugin marketplace add egpivo/longtail-intelligence`, then `/plugin install longtail-research@longtail-intelligence` (as in the plugin README). For local development, use `claude --plugin-dir plugins/longtail-research`.
- **Validate:** `claude plugin validate plugins/longtail-research` and `claude plugin validate .`.
- **Status and sign-in:** `/mcp`.
