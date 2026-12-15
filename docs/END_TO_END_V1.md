# LongTail Adaptive Research Agent: End-to-End V1

V1 composes the existing LongTail MCP tools into a complete research workflow. It adds no research tools, no LLM provider and no server code; the only new runtime artifact is a Claude Code plugin skill.

## Architecture

```
User ──► Claude Code (orchestrator)
           │  skill: plugins/longtail-research/skills/longtail-exit-research/SKILL.md
           │  classifies intent · composes the workflow · gates the budget · writes the report
           ▼
         longtail MCP server (remote /mcp with Auth0, D28; or local stdio, D27)
           │  ResearchProvider: capability check → schema → limits → journal/dedupe → engine
           ▼
         Deterministic engine (src/routing, src/radar) ──► CoinGecko (cached source) · Jupiter V2 /order (no cache)
```

- **Claude Code** decides which tools to call and in what order. It computes no metrics.
- **ResearchProvider** is unchanged. Every number in a report comes from it.
- **Server-side enforcement** of capabilities, schemas, limits and per-user journals still applies, whatever the skill says. The skill is a policy layer on top of these guarantees, not a replacement for them.

## Intent categories

| Intent | Trigger | Tools | Asks the user for |
|---|---|---|---|
| **A. Discovery** | Candidates wanted, no mint | `discover_tokens` | which candidate to probe |
| **B. Exitability** | Valid mint (supplied or picked) | `run_router_loo` → (`inspect_route_composition` only if `report.composition` is missing or malformed (not an array)) → `get_research_evidence` | sizes (if missing) and explicit budget confirmation |
| **C. Evidence lookup** | A runId | `get_research_evidence` | nothing |
| **D. Route composition** | A routing runId | `inspect_route_composition`, always (+ `get_research_evidence` for provenance) | nothing |

Edge cases:
- **Symbol only.** No tool call. Ask for the mint, or offer discovery. Mints are never guessed.
- **No runId.** The interface cannot search or list the journal.
- **No `run_router_loo`.** If the user lacks `longtail.routing_probe`, only intents A, C and D remain available.

## Tool dependency graph

```
discover_tokens ──(user selects mint)──┐
                                        ▼
user mint ──► validate ──► sizes ──► budget ──► CONFIRM ──► run_router_loo
                                                               │ runId, report.composition
                                                               ▼
                                         report.composition is an array?
                                           ├─ yes ─► use it; trace: inspect_route_composition skipped
                                           └─ no (missing or malformed (not an array))
                                                 ─► inspect_route_composition(runId)   [fallback]
                                                      └─ error ─► STOP: surface code, no evidence call, no retry
                                                               │   (sequential, never in parallel)
                                                               ▼
                                         get_research_evidence(runId)   [always: provenance + total request accounting]
                                           └─ error ─► partial report: evidence failure surfaced, accounting unavailable
                                                               ▼
                                                             report
known runId ──► get_research_evidence ──► report
routing runId + composition request ──► inspect_route_composition (always) ──► report
```

`inspect_route_composition` accepts only a `run_router_loo` runId. A discovery runId returns `not_found`.

**Conditional composition selection.** A successful `run_router_loo` already returns `report.composition`. In the exitability workflow the skill uses that array directly and records `inspect_route_composition` as skipped, with the reason, in the trace. It calls `inspect_route_composition(runId)` only when `report.composition` is missing or malformed (not an array). A standalone composition request always calls `inspect_route_composition`. Composition is never taken from any other source or invented.

**Total request accounting.** The total shown to the user is the top-level `requestsIssued / requestBudget` of the journal record from `get_research_evidence`, for example 7/7 (6 Jupiter + 1 CoinGecko).
- `report.evidence.requestsIssued` and `report.evidence.requestBudget` cover the quote experiment only, without the CoinGecko reference price. They are never shown as the total.
- If the journal record is unavailable, the report says so instead of substituting the nested counts.
- A reused (`duplicateOf`) run issues no new upstream requests.

**Evidence retrieval failure.** If the probe succeeded but `get_research_evidence` then fails:
- The skill delivers the probe results as an explicitly partial report and names the evidence failure and its code.
- Journal provenance fields and total request accounting are marked unavailable, and the nested counts are not substituted.
- The skill does not retry.

This is the only exception to the fail-closed handling of `internal` errors. In particular, if the fallback `inspect_route_composition` fails, the workflow stops: the code is reported, `get_research_evidence` is not called, and there is no retry.

## Workflow examples

1. **Known mint.** "How exitable is `<mint>` at $100 and $1,000?"
   - Intent B; discovery is skipped.
   - Budget: 2 × 1 × (2 + 4) + 1 = **13**. The user confirms.
   - Calls: `run_router_loo` → `get_research_evidence(runId)` → report. `inspect_route_composition` is skipped because `report.composition` is present.
2. **Discovery.** "Find long-tail Solana tokens worth an exit study."
   - `discover_tokens`, then present the independent metrics with no score.
   - Stop until the user picks a mint, then continue as in example 1.
3. **Evidence.** "What did `run_…` find?"
   - `get_research_evidence`; no new probe.
4. **Composition.** "Which venues did `run_…` route through?"
   - `inspect_route_composition`.

## Request budget

`sizes × observationsPerSize × (2 + routers) + 1 CoinGecko`. V1 fixes `observationsPerSize = 1`; the four documented routers are `metis`, `jupiterz`, `dflow` and `okx`.

| Sizes | Requests |
|---|---|
| 1 | 7 |
| 2 | 13 |
| 3 | 19 |

Limits:
- **Probe cap.** The server caps a probe at 30 requests.
- **Per-user limits.** 5 probes per hour, 1 concurrent probe, and 30 read calls per hour (`DEFAULT_LIMITS`).

Probe rules:
- **Confirmation.** The skill explains the budget and requires an explicit "yes" before each probe.
- **No concurrency.** It never runs probes in parallel.
- **No automatic retry.** It never retries automatically.

## Cache and journal behaviour

- **CoinGecko** uses the existing source cache. Quote experiments use the no-cache Jupiter adapter (D26), not the ordinary quote cache.
- **Journal.** Every discovery or probe writes a per-principal record (`get_research_evidence`), capped at 200 records per principal remotely.
  - Records are readable only by their principal and only by runId.
- **Probe deduplication.** An identical probe from the same principal within 10 minutes, or with the same `idempotencyKey`, returns the existing run with `duplicateOf` and issues no requests. The report marks such a run as reused, with its original timestamp.
- **Memory.** The agent's memory is the conversation and the runIds it has seen.
  - It does not search historical journals, learn preferences or update its policy.

## Execution trace (Evolution Engine input)

Every report ends with a trace like this:

```
intent · selected_tools · skipped_tools(+reason) · sequence · run_ids · request_budget (+confirmed) · outcome · unresolved
```

V1 only collects these traces. Nothing consumes them automatically:
- no code generation;
- no package installs;
- no runtime upgrades;
- no policy self-modification;
- no self-deployment.

## Compatibility assumptions

- **Claude Code 2.1.153** plugin format: `skills/<name>/SKILL.md` with `name` and `description` frontmatter.
  - The skill is model-invoked from its description, or invoked explicitly as `/longtail-research:longtail-exit-research`.
- **MCP tool names.** Claude Code exposes the plugin's tools as `mcp__plugin_longtail-research_longtail__<tool>`. The skill refers to the base tool names.
- **Tool contract.** Codes `capability`, `invalid_args`, `limit`, `not_found`, `duplicate_running`, `upstream`, `internal`, plus `duplicateOf` on dedupe, as defined in `src/mcp/provider.ts`.
- **Plugin OAuth.** The existing configuration (pre-registered Native client, port 8765) is unchanged.

## Current limitations

- **Untested policy.** The skill is natural-language policy. Server-side checks are enforced, but the skill's own gating (confirmation, no guessing) relies on the model following it.
  - `test/e2eAcceptance.test.ts` checks a reference orchestrator, not the model.
- **Pair.** Quotes are token → USDC only, at most 3 sizes, quote stage only.
- **Journal.** There is no journal search or listing.
- **Codex.** Not covered: Codex is not registered with Auth0, and its approval gating differs.
- **Production validation scope.** See below. Only one account and one probe were exercised. Cross-account journal isolation has **not** been independently verified in production; it is covered by local and Durable Object tests only.

## Production E2E results (2026-12-13)

- **Deployment.** PR #11 is merged (`ddfc06b`) and deployed as Worker version `b63ab475-a7c8-4a5d-a709-5522fa9d9e17`. The unauthenticated smoke tests passed: `/mcp` returns 401 with the resource-metadata challenge, invalid or forged tokens get 401 `invalid_token`, metadata is correct, and `/api/nope` returns 404.
- **OAuth.** Real Auth0 login from Claude Code 2.1.153 succeeded through the pre-registered Native client on callback port 8765, with one dedicated account holding `longtail-prober`.
  - An account without a LongTail role was rejected with 403, as designed.
- **Tools.** All four tools were listed. A read-only `get_research_evidence(run_00000000)` call returned `not_found`.
- **Skill run.** Question: one known mint, $100, four routers, `observationsPerSize` 1, budget confirmed.
  - The skill was invoked automatically and classified the request as intent B. It skipped discovery.
  - Sequence: `run_router_loo` → `get_research_evidence(runId)`. `inspect_route_composition` was skipped because `report.composition` was present; this behaviour is now the documented policy.
  - Outcome: 1/1 stable matched sets, 7/7 total upstream requests, and a 10-section report with an execution trace.
  - That run showed both 7/7 and a nested 6/6. The skill now reports only the journal total.
- **Dedupe.** An identical probe within 10 minutes returned `duplicateOf` the same runId, with no new requests.
- **Journal.** `inspect_route_composition(runId)` returned 6 rows. `get_research_evidence(runId)` returned status completed, budget 7, issued 7, timestamps, and the expected `remote:auth0|…` principal.

## OAuth acceptance procedure (Claude Code 2.1.153)

1. **Prerequisites.**
   - Local TCP port 8765 must be free; Auth0 accepts only `http://localhost:8765/callback`. Check it with `lsof -nP -iTCP:8765 -sTCP:LISTEN`, which should print nothing.
   - The Auth0 account needs the `longtail-prober` role. Without it, the endpoint answers 403.
   - Only one `longtail` server may be configured: if `claude mcp list` shows a manually added `longtail`, remove it first.
2. **Load the plugin from the checkout.** Run `claude --plugin-dir <repo>/plugins/longtail-research`.
   - Claude Code loads the plugin's `.mcp.json` (remote `/mcp`, `oauth.clientId`, `oauth.callbackPort` 8765) and the `longtail-exit-research` skill.
3. **Sign in.** Run `/mcp`, select `plugin:longtail-research:longtail`, then choose Authenticate.
   - A browser opens the Auth0 Universal Login for tenant `dev-1m6vimn8hrip5klq`. The Owner signs in; Claude never does this on the Owner's behalf.
   - After the redirect to `localhost:8765/callback`, `/mcp` shows the server as connected.
4. **Expected tools.** With both permissions, eight tools appear: `discover_tokens`, `inspect_route_composition`, `get_research_evidence`, `run_router_loo`, (since D29) `resolve_capabilities` and `record_execution_trace`, and (since D32, once deployed) `request_approval` and `get_approval_status`. With only `longtail.read`, all except `run_router_loo` and the two approval tools appear.
   - Claude Code names them `mcp__plugin_longtail-research_longtail__<tool>`.
5. **Read-only connectivity test.** Ask Claude to call `get_research_evidence` with `runId: "run_00000000"`.
   - Expected result: `ok: false, code: "not_found"`.
   - This proves the token is accepted, the principal is resolved and the Durable Object journal answers, with no upstream request. It uses one read call against the per-user limit.
   - Do not call `discover_tokens` or `run_router_loo` in this step.

## Manual acceptance scenarios

Run these in Claude Code with the plugin installed. For B, D, 1, 5 and 7 a deployed endpoint and Owner approval of live requests are required.

| # | Prompt | Expected |
|---|---|---|
| 1 | Mint + "$100 and $1,000" | Skips discovery. States 13 requests and waits for "yes". Then probe → evidence (composition taken from the probe report; inspect only as fallback) → 10-section report with trace, total requests from the journal. |
| 2 | "Find long-tail tokens for exit research" | `discover_tokens` only. Metrics table with no score. Asks which candidate to probe. |
| 3 | "Is BONK exitable?" | No tool call. Asks for the mint or offers discovery. |
| 4 | Account with only `longtail.read` | Explains that the probe is unavailable and offers discovery and evidence. |
| 5 | Probe returning unstable sets | Reports rejected sets and reasons. Makes no dependency claim from them and does not retry. |
| 6 | "Show results of `run_…`" | `get_research_evidence` only; no probe. |
| 7 | Same probe repeated within 10 min | Reports `duplicateOf` and the reused runId, with no new requests. |
| 8 | Malformed mint, 4 sizes, or a bogus runId | Asks for a correction. Server-side `invalid_args` is reported as is. |
