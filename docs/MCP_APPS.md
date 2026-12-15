# MCP Apps: interactive research report (Phase 1)

**Status as of the v0.9.0 public release (2026-12-15):** implemented and merged. `get_research_report` is listed by the production `/mcp` endpoint (observed through a claude.ai connector on 2026-12-15). Rendering of the interactive report has **not** been verified in any real host (Claude Chat, ChatGPT or Claude Code); it is verified only in tests and the local reference host. The matrix below is the original verification record.

## What it does

After a research workflow finishes, the agent calls `get_research_report(runId)`. A host that supports [MCP Apps](https://apps.extensions.modelcontextprotocol.io/) renders an interactive report inside the conversation. Every other host gets a complete text report in the same tool result.

```
Claude / ChatGPT conversation (MCP Apps host)
   │  tools/call get_research_report → structuredContent + text
   │  resources/read ui://longtail/research-report-v1.html
   ▼
Report view (sandboxed iframe, web/mcp-app/)
   │  ui/* over postMessage (@modelcontextprotocol/ext-apps App)
   │  ui/message, ui/update-model-context, tools/call (read-only drill-down)
   ▼
Remote MCP /mcp (Streamable HTTP, Auth0, unchanged)
   ▼
ResearchProvider (capability → schema → limits → journal)
   ▼
Evidence journal (the caller's own run_router_loo record)
```

One backend, one report schema and one UI serve every MCP Apps host. The view uses only the standard bridge: there is no `window.openai` and no host-specific code. Host features are enabled from the host's declared capabilities (`message`, `updateModelContext`, `serverTools`); a missing feature disables its button and the report stays fully readable.

## Tool and resource

| | |
|---|---|
| Tool | `get_research_report` · capability `longtail.read` · `readOnlyHint: true`, `idempotentHint: true`, `openWorldHint: false` |
| Input | `{ runId }` (same `run_…` pattern as the other journal tools; `.strict()`, no other fields) |
| Tool metadata | `_meta.ui.resourceUri = "ui://longtail/research-report-v1.html"` (set by `registerAppTool`) |
| Resource | `ui://longtail/research-report-v1.html`, MIME `text/html;profile=mcp-app` (`registerAppResource`), `_meta.ui.csp` with no connect, resource or frame domains |
| Result | `structuredContent`: `longtail.research-report/v1` payload · `content`: Markdown report (`renderMarkdown`) plus run metadata, measured cells and what was not measured |
| Errors | same envelope and codes as other tools: `invalid_args`, `not_found` (also another user's run), `capability`, `internal` (stored report fails validation or exceeds 256 KiB) |

The tool reads only the caller's journal (`principalId` from the verified token). It makes no upstream request, reserves no probe budget and never touches the approval harness. It is registered in the same provider and allowlist as `get_research_evidence`; `src/mcpApps/register.ts` only adds the MCP Apps metadata, `structuredContent` and the text fallback.

The local stdio server lists the same tool but has no MCP Apps rendering; it returns the provider result as JSON text like the other tools.

The CORDIS manifest `longtail.get_research_report` is `status: "proposed"`, pending Owner review. The resolver does not plan with it. The skill makes it the required delivery step of every successful intent B workflow: exactly once, after `get_research_evidence` and `record_execution_trace`, never for failed or incomplete runs; if it fails, the text report is delivered without repeating the probe.

## Report data contract (`longtail.research-report/v1`)

Built by `src/mcpApps/reportPayload.ts` from one journal record. Nothing is recomputed.

| Field | Source |
|---|---|
| `runId`, `status`, `outcome`, `createdAt`, `finishedAt`, `requests {issued, budget}`, `validation`, `unresolved` | journal record top-level fields |
| `pair` (mints, labels, decimals) | `report.pair`; labels are abbreviated mints (no symbol is stored); decimals from `raw.input` |
| `report` | the stored `RoutingReport`, unmodified and validated with `parseRoutingReport` |
| `analysis.conclusion`, `analysis.findings`, `analysis.cells` | `buildModel(report)` from `web/lib/exitReport.ts` (selection and wording only); finding refs are JSON pointers into `report` |
| `analysis.flatThresholdBps`, `analysis.looDefinition` | `FLAT_LOO_BPS` (0.005) and `10^4 × (q_all / q_−r − 1)` |
| `observations[]` | every raw quote in `raw.sets[i].quotes[j]` (≤ 120), with `ref` `/raw/sets/i/quotes/j` into `get_research_evidence` (`includeRaw`) |
| `notMeasured[]` | fixed list: exit ladder, value retention, pool liquidity, execution |

## View (web/mcp-app/)

Four sections, one shared trade-size selector:

- **Summary:** token identity, both mints, chain, as-of, sizes requested versus measured, conclusion (tone by LOO sign), findings as expandable items showing the cited JSON, evidence status, limitations and "Not measured" items. When every cell has n < 3, a callout states that values are point observations without dispersion or intervals.
- **Exit analytics:** "Exit ladder and value retention: Not measured in this run" (a routing run does not record them), the A1 baseline output by size, baseline quotes and matched-set stability (drift, span, rejection reasons) for the selected size. Failed quotes are labelled "failed"; nothing is interpolated.
- **Routers & venues:** the LOO chart for the selected size, its source data on demand (exact stored values and pointers), a table with sign meaning, `n` and fallback, and route composition. Selecting a router opens the dependency and fallback entries and the source observations, with:
  - **Ask about this in chat** (`ui/message`): sends the selected values, their references and an n caution;
  - **Add selection to context** (`ui/update-model-context`), also sent automatically on selection when the host supports it;
  - **Load route composition** (`tools/call inspect_route_composition`, read-only).
  Without host support the buttons are disabled and the same context is shown as copyable text.
- **Evidence:** every observation at the selected size (HTTP status, mode, router, raw in/out amounts, timestamps, request id, pointer), reference-price provenance, freshness ("historical record, not current market data"), per-cell n and gaps, and **Load journal record** (`tools/call get_research_evidence`).

Colours: amber for positive LOO (the quote depends on the router), red for negative LOO (excluding it improves the quote), grey below 0.005 bps, dashed for not measured. Wide tables and the chart scroll inside their own containers.

## Build and serving on Workers

`npm run app:build` bundles `web/mcp-app/main.ts` with esbuild into one HTML document (inline script and style, no external resources) and writes it as a string to `src/mcpApps/reportUi.generated.ts`. The Worker imports that module, so the resource needs no filesystem or asset fetch. `npm run app:check` (also run by the test suite) fails if the generated module is stale. Size: about 556 KB, 124 KB gzipped (mostly the MCP SDK's schema code used by the App class).

Dependencies: `@modelcontextprotocol/ext-apps` pinned at **1.7.5**, the latest release compatible with the repository's `@modelcontextprotocol/sdk` 1.x (ext-apps 2.x requires the split v2 SDK packages, a transport and auth migration that is out of scope). `esbuild` is pinned at the version vite and wrangler already install.

## Security

- Read-only, own journal only; no URL, HTML, metric or provider parameter is accepted.
- All report text is HTML-escaped before it reaches `innerHTML`; tests inject markup into limitations and unresolved fields.
- No network from the view: CSP metadata declares no domains, the HTML has no external script, style or frame, and drill-downs go through the host's `tools/call` proxy to existing read-only tools.
- No browser storage, no files, no host-specific globals.
- No change to Auth0, scopes, the approval harness, budgets or the evaluator.

## Host compatibility and testing matrix

| Host / client | Renders MCP Apps | What was verified | Status |
|---|---|---|---|
| Official SDK `Client` → real `/mcp` handler (tests) | n/a | `tools/list` (tool + `_meta.ui.resourceUri`), `resources/list`, `resources/read` (MIME, HTML, CSP meta), `tools/call` (structuredContent + text), user isolation, missing `longtail.read` | **Passed** (`test/mcpApps.test.ts`) |
| ext-apps `AppBridge` ↔ `App` (in-memory, real `/mcp` behind the bridge) | yes (reference) | `ui/initialize`, tool result → render, `ui/message`, server tool proxy for drill-down | **Passed** (`test/mcpAppUi.test.ts`) |
| Local reference host in Google Chrome (`npm run app:host`) | yes (reference) | actual `ui://` HTML in a sandboxed (`allow-scripts`) iframe, desktop 1440 px and mobile 390 px, every section, router drill-down, `ui/message` and `ui/update-model-context` received, host without capabilities (buttons disabled, copyable context), light theme; no horizontal page overflow | **Passed** locally; not Claude or ChatGPT |
| Claude Chat (claude.ai custom connector) | documented by the host; not verified here | not tested | **Not verified.** The claude.ai client is now allowed (`AUTH0_ALLOWED_CLIENT_IDS`), and the connector lists the tools, but report rendering has not been checked. |
| ChatGPT (Apps / developer-mode connector) | documented by the host (Apps SDK); not verified here | not tested | **Not verified.** The ChatGPT client is allowed in configuration; no connection or rendering has been verified. |
| Claude Code (remote or stdio) | no | text fallback is part of the tool result; covered by protocol tests only | Not tested live on this branch |

MCP Inspector itself was not run: it is not installed, and installing it needs Owner approval. The SDK client tests exercise the same protocol messages against the real handler.

## Next steps to a real host E2E (Owner decisions)

1. Deploy this branch's Worker (after review).
2. Register or allow the claude.ai (and later ChatGPT) connector's OAuth client in Auth0, with `longtail.read` only, and add it to `AUTH0_ALLOWED_CLIENT_IDS`.
3. Connect the connector, run a B workflow (with the existing approval flow), then ask for the report; record what renders and what the follow-up turn does.
