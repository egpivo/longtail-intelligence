# longtail-research (Claude Code plugin)

Connects Claude Code to the LongTail Exit Radar remote MCP endpoint (D28).

```
/plugin marketplace add egpivo/longtail-intelligence
/plugin install longtail-research@longtail-intelligence
```

- **Sign-in.** On first use, Claude Code receives a 401 from `/mcp`. It follows the endpoint's OAuth protected-resource metadata to Auth0 and opens a browser sign-in. Run `/mcp` to see or redo the authentication.
- **OAuth client.** The plugin uses a pre-registered Auth0 Native application, configured in `.mcp.json` as `oauth.clientId` = `ZjR3NH1gLbp0Czf7VAjZvz80EqL8ViX8` with `oauth.callbackPort` = `8765`. It is a public client using Authorization Code + PKCE, and there is no client secret.
  - Port 8765 must be free during sign-in, because Auth0 accepts only `http://localhost:8765/callback`.
  - Your Auth0 account needs a LongTail role, `longtail.read` and optionally `longtail.routing_probe`. Without one, the endpoint returns 403.
- **One server only.** Do not also add a manual `longtail` server with `claude mcp add`; use either the plugin or the CLI registration in docs/MCP.md.
- **Tools.** You see only the tools your Auth0 permissions allow:
  - `longtail.read`: `discover_tokens`, `inspect_route_composition`, `get_research_evidence`, and the CORDIS control-plane tools `resolve_capabilities` (deterministic planning, no requests) and `record_execution_trace` (writes your own execution metadata only);
  - `longtail.routing_probe`: `run_router_loo`, a live quote experiment that uses the operator's API quota and is rate-limited per user.
- **No wallet, signing or transactions.** Nothing builds, signs or submits a transaction, and credentials stay on the server.
- **Side effects of the research tools:**
  - they make upstream API requests (CoinGecko, and Jupiter for `run_router_loo`), which consume the operator's quota within per-user limits;
  - every discovery or probe writes an evidence-journal record that only you can read back.

## Research skill: `longtail-exit-research`

The plugin ships a skill, [`skills/longtail-exit-research/SKILL.md`](skills/longtail-exit-research/SKILL.md), that resolves a research request with `resolve_capabilities` into a plan over the four research tools, executes it, and ends with an evidence-backed report and a persisted execution trace (`record_execution_trace`). Claude Code loads it automatically for questions about Solana token exitability, long-tail liquidity, router dependency, exit quote quality, token discovery, or past runIds. You can also invoke it with `/longtail-research:longtail-exit-research`.

- "Find long-tail Solana tokens for an exit study."
  - Runs discovery, shows the reported metrics (no score), and asks you to pick a token.
- "How exitable is `<mint>` at $100 and $1,000?"
  - Tells you the request budget (13 requests) and waits for your "yes".
  - Then runs the probe and retrieves its evidence (route composition comes from the probe result; `inspect_route_composition` is called only if that is missing or malformed (not an array)), and writes the report.
- "What did `run_…` find?" or "Which venues did `run_…` use?"
  - Reads the journal only; no new probe.

The skill never guesses a mint from a symbol, never probes without confirmation, never retries or parallelizes probes, and never produces a risk score. See [docs/END_TO_END_V1.md](../../docs/END_TO_END_V1.md).
