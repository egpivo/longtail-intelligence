# CORDIS Evolution Engine: Stage 0 + Stage 1 (D29)

This implements the Owner-approved first stages of the CORDIS evolution-engine design:

- capability manifests with a compiled registry;
- a deterministic intent resolver;
- principal-isolated execution traces verified against the research journal.

There is no installation, no external discovery, no learning, no new OAuth scope and no new infrastructure.

## Stage 0: manifests and registry

| Path | Role |
|---|---|
| `capabilities/manifests/*.json` | One Owner-reviewed manifest per MCP tool (6); final acceptance recorded after the PR #15 follow-up review (D30) |
| `capabilities/intents.json` | Owner-reviewed intent table (D30): intent → fact → manifest id |
| `capabilities/manifest.schema.json` | Generated, versioned JSON Schema of the manifest format (`urn:cordis.capability/v1`) |
| `src/cordis/manifest.ts` | Manifest zod schema and cross-validation |
| `src/cordis/contracts.ts` | Runtime tool contracts: JSON Schema from the enforced zod schemas, plus output envelopes |
| `scripts/registry.ts` | `check` (CI), `build`, `sync-schemas` |
| `src/cordis/registry.generated.ts` | Read-only index for the Worker: by id, intent, fact and status; manifest and index hashes |

**Status and review are separate fields.**
- `status: "active"` means implementation availability in the registry: the capability exists in this repository and the resolver may select it.
- `provenance.reviewedBy: "Wen-Ting Wang (Owner; ChatGPT-assisted review)"` records final Owner acceptance after the PR #15 follow-up review. `reviewedAt: "2026-12-14"` is the actual review date (D30).

**Manifest ids are not OAuth scopes.** `longtail.run_router_loo` is a capability id; its `permissions.scopes` is `["longtail.routing_probe"]`, the existing Auth0 permission.

| Manifest id | Tool | Required scope | Side effects |
|---|---|---|---|
| `longtail.discover_tokens` | `discover_tokens` | `longtail.read` | upstream requests (CoinGecko, ≤ 13 counted calls), journal write, receipt write |
| `longtail.inspect_route_composition` | `inspect_route_composition` | `longtail.read` | none (journal read) |
| `longtail.get_research_evidence` | `get_research_evidence` | `longtail.read` | none (journal read) |
| `longtail.run_router_loo` | `run_router_loo` | `longtail.routing_probe` | upstream requests (Jupiter + CoinGecko, ≤ 30), journal write, receipt write |
| `cordis.resolve_capabilities` | `resolve_capabilities` | `longtail.read` | none |
| `cordis.record_execution_trace` | `record_execution_trace` | `longtail.read` | trace write (own metadata), receipt write (marks the receipt consumed) |

All six manifests have `onChain: none`. Every tool call also records a limiter event (`limiter_event`). `receipt_write` is declared separately because call receipts are persisted independently of journal records and traces.

**Request bounds.**
- `discover_tokens`: 2 discovery feed calls + ceil(limit / 30) token summary calls + up to `limit` token-pool calls; at the maximum `limit` of 10 that is 13 (`maxRequestsPerCall: 13`). In-memory caching can reduce actual outbound HTTP traffic.
- `run_router_loo`: `sizesUsd × observationsPerSize × (2 + routers) + 1` reference-price call. The 7/13/19 examples assume `observationsPerSize=1` and four routers. `observationsPerSize=2` is allowed on direct tool calls, but a computed budget above 30 is rejected before any upstream request.

**Dedupe (`run_router_loo`).** Identical normalized arguments deduplicate within 600 s. A matching `idempotencyKey` with otherwise identical normalized arguments extends reuse beyond 600 s. A key alone never deduplicates calls with different execution arguments. `traceId` is excluded from the execution arguments and the dedupe identity.

**Request accounting.** CoinGecko counting records client method calls, including SourceClient cache hits. Jupiter counting records quote requests handed to the transport. `requestsIssued` in journals and trace totals are therefore conservative provider-accounted call counts, not guaranteed exact wire-level HTTP request counts. Field names are unchanged.

**Schema integrity.**
- `interface.inputSchema` is `z.toJSONSchema(TOOL_SCHEMAS[tool], { io: "input" })`: the zod schema is the source of truth, and no new dependency is added.
- `interface.outputSchema` is the result envelope. For the four research tools, `data` is **opaque**: its shape is defined by `provider.ts` and the engines, and this contract does not type it. The CORDIS tools' `data` is fully typed (Resolution, ExecutionTrace).
- `schemaHash` is `sha256` over the canonical `{ inputSchema, outputSchema }`.
- zod refinements that JSON Schema cannot express (distinct routers, distinct sizes) are listed in `interface.notes`.

**Validation.** Manifests are checked against the generated JSON Schema (`@cfworker/json-schema`) and against the zod schema. The script then checks:
- exactly one manifest per exposed tool, and no unknown tools;
- unique ids and semver versions;
- scopes exist and equal the tool's required capability;
- `schemaHash` and both schemas equal the runtime;
- dependencies resolve;
- every intent mapping targets a manifest that declares that fact and intent.

`npm run registry:check` (in CI and in `test/cordis.test.ts`) fails on any drift or a stale generated file. After changing a tool schema, run `npm run registry:sync-schemas`, then `npm run registry:build`, and review the manifest diff.

## Stage 1: `resolve_capabilities`

**Input** (strict):
- `intentType` (A discovery, B exitability, C evidence lookup, D route composition);
- `requestedFacts` (≤ 8, `^[a-z][a-z0-9_]+$`; empty means the intent's defaults);
- optional `mint`, `symbol`, `runId`, `sizesUsd`, `routers`.

URLs, headers and provider parameters are rejected as unknown keys.

**Order of decisions.**
1. Each fact is mapped through `capabilities/intents.json`, and the intent's workflow template capabilities are added.
2. Hard constraints apply: status `active`, every scope held by the **verified** principal, `onChain: none`. A failure becomes a **CapabilityGap** (`fact`, `why_unmet`, `candidates_rejected`, `nearest_existing`, `component_that_would_change`). A missing `longtail.routing_probe` is a gap, never a workaround.
3. Entity checks: a failure becomes a **Clarification**. Codes: `missing_mint`, `symbol_without_mint` (never resolved), `invalid_mint`, `missing_sizes`, `invalid_sizes`, `missing_run_id`, `invalid_run_id`, `ambiguous_intent`, `budget_exceeds_cap`.
4. **ExecutionPlan**, by intent:

   | Intent | Steps |
   |---|---|
   | A | `discover_tokens` → `stopAfter: user_selection` (budget not invented: bounded by the radar, known from the journal afterwards) |
   | B | s1 `run_router_loo` (user confirmation; budget from `probeBudget()` = `requestBudget()` + 1: 7/13/19) → s2 `inspect_route_composition` only if `report.composition` is missing or malformed (not an array), `dependsOn: [s1]`, `onError: stop` → s3 `get_research_evidence`, `dependsOn: [s1]`, `afterIfExecuted: [s2]`, `onError: partial_report` |
   | C | `get_research_evidence`; no probe |
   | D | `inspect_route_composition` → `get_research_evidence`; no probe |

**Dependencies.** `dependsOn` steps must have succeeded. `afterIfExecuted` steps must have succeeded *if they ran*: a legitimately skipped s2 leaves s3 executable, while a failed s2 has already stopped the workflow (`onError: stop`), so s3 does not run. Duplicate `routers` are rejected by the input schema, the same rule as `run_router_loo`, so no plan carries arguments the tool would reject.

Each plan also lists capabilities with version and manifest hash, required scopes, approvals, skipped steps with reasons, per-capability decisions with reasons, and the registry `indexHash`.

`resolutionId` (and `planId` for plans) is a hash over the canonical outcome, with no timestamps: the same input, scopes and index give the same id. The resolver executes no tool, makes no request, writes no journal record and uses no LLM. Like every read tool, it counts against the per-principal read limit.

## Stage 1: `record_execution_trace` and storage

**Input** (strict): `traceId` (`trace_<uuid>`, caller-generated), `resolverInput`, `resolutionId`, `runIds` (≤ 16), `steps` (≤ 16: `stepId`, `tool`, `status`, optional `runId`, `callId`, `errorCode`, `note`), `status` and `unresolved` (≤ 32 × 200 chars). `callId` is required on s1 of a successful A or B trace and is not allowed elsewhere.

**Workflow binding.**
- `discover_tokens` and `run_router_loo` accept an optional `traceId`. It is not an execution parameter: it is stripped before the dedupe key, the journal args and the parameter comparison.
- Every successful call writes a server receipt `{callId, principalId, tool, runId, kind: executed|reused, traceId, consumedBy}` and returns `callId` (required in both output contracts).

There is no `principalId` and no request-accounting field: sending either is `invalid_args`.

**Server verification.**
1. The principal comes from the verified caller (Auth0 `sub` remotely, `local` on stdio).
2. `resolverInput` is re-resolved with the caller's scopes and must reproduce `resolutionId`. The stored snapshot is the server's resolution, not the client's.
3. Every step must exist in the plan, and a step's runId must be listed in `runIds`.
4. Every runId must exist in the caller's own journal; another principal's run is `not_found`. runIds must be distinct, and a non-plan resolution may not reference runs. Verification depends on the intent:

   | Intent | Admissible runIds | Journal check | Role |
   |---|---|---|---|
   | A | at most 1 | tool `discover_tokens`, plus the s1 call receipt | executed |
   | B | at most 1 | tool `run_router_loo` **and** the same effective parameters as plan step s1, both sides normalized through the tool's zod schema (mint, sizes, routers, observations, seed, thresholds; `idempotencyKey` ignored) | executed |
   | C | only `resolverInput.runId` | tool `discover_tokens` or `run_router_loo` (the tools that write evidence records) | source |
   | D | only `resolverInput.runId` | tool `run_router_loo` | source |

   A step reported `ok` must reference the verified run, so a failed lookup is recorded without runs and cannot claim success. Every listed runId must be referenced by a step.
   - **Step structure.** A plan's `steps` list every plan step exactly once, in plan order, with the plan's tool. Duplicate, missing, reordered or retooled steps are rejected. A clarification or gap trace carries no steps and has status `clarification` or `capability_gap`.
   - **Step semantics** (in plan order):
     - A step after an `onError: stop` error, after an earlier stop, with an unmet `dependsOn`, or whose `afterIfExecuted` step failed must be `not_reached`.
     - `skipped` is valid only for a conditional step (B s2). It is checked against the journal: if the run's `result.composition` is an array, s2 must be `skipped`; otherwise it cannot be.
     - An eligible step may be `not_reached` only when the status is `stopped`.
   - **Status** is derived and must match:
     - any `onError: stop` error → `failed`;
     - otherwise any `partial_report` error → `partial`;
     - otherwise any `not_reached` → `stopped`;
     - otherwise `awaiting_user` for intent A (`stopAfter: user_selection`) or `completed`.

     So a successful A must reference exactly one verified `discover_tokens` run, a `completed` A is rejected, and a failed discovery (s1 `error`, no run) is `failed`.
5. Run summaries (role, tool, status, outcome, timestamps, `requestBudget`, `requestsIssued`) are read from the journal. Totals count **executed** runs only. Source runs (C, D) and **reused** runs keep their historical totals but are not counted as this workflow's new requests.
   - **Executed versus reused (A and B)** is server evidence from the s1 call receipt. Every `run_router_loo` call, fresh or a dedupe hit, gets its own receipt; `discover_tokens` receipts are always `executed`. An agent-supplied duplicate flag is never trusted.
   - Store keys: `c:<principalKey>:<callId>` in the DO, `.longtail/receipts/p<principalKey>/<callId>.json` on stdio. All three stores keep the newest 200 per principal.
   - The receipt must belong to the principal, come from the intent's tool, have returned that runId, and carry `traceId` equal to the trace's `traceId`. A call made without a `traceId`, or bound to another workflow, cannot back the trace (`conflict`).
   - So workflow 2 cannot present workflow 1's executing receipt as its own, and a discovery run cannot be counted by two A traces. The receipt's `kind` sets the role.
   - **Guarantee scope.** The binding is declared by the caller at call time, before the server decides whether to execute or reuse. The server then records the outcome. The accounting is verified per call and per declared workflow. It does not authenticate the workflow boundary itself beyond that declaration.
   - **Write-ahead consumption.** Before writing the trace, the server marks the receipt `consumedBy: traceId`, and the trace is written after. A failure between the two writes leaves a receipt that can back no other trace, and retrying the same `traceId` completes the write. In the reverse order, a crash could leave the receipt reusable. On stdio, each file write (receipt and trace) goes to a temporary file in the same directory, is fsynced, then renamed over the target, so a failed or interrupted write leaves the previous file complete. Readers ignore leftover dot-prefixed `.tmp` files.
6. Agent-reported fields are stored under `reported` with the label `agent-reported; not verified by the server`. A failed step without a run is kept only as a bounded, labelled report; no verified record is fabricated.
7. Free text (step notes, unresolved) is sanitized **before** hashing and storage: credential assignments (`password=`, `secret=`, `client_secret=`, `api_key=`, `x-api-key:`, `access_token=`, `refresh_token=`, `authorization:` and others), Bearer and Basic values, JWTs, and key-prefix strings are replaced. The content hash is computed over the sanitized canonical input, so idempotency stays deterministic and no raw secret is persisted in any field. Size is capped at 32 KB.

**Idempotency.**
- Same principal, same `traceId`, same content: the stored trace is returned (`duplicateOf`).
- Different content under the same id: `conflict`.
- Different principals: separate records.
- Concurrency: the store is synchronous. After all asynchronous verification, the server checks the `traceId` again and writes with no `await` in between, so two concurrent requests cannot overwrite each other: one creates the trace, and the other gets the duplicate or `conflict`. In the DO this holds because no other request can interleave inside a synchronous section. Stronger per-key serialization would only be needed with an asynchronous store.

**Storage and isolation.**

| Host | Store | Key |
|---|---|---|
| Remote `/mcp` | `KvTraceStore` in the existing single `McpResearchState` DO | `t:<principalKey>:<traceId>` (journal stays under `j:`) |
| Local stdio | `FileTraceStore` | `.longtail/traces/p<principalKey>/<traceId>.json` |
| Tests | `MemoryTraceStore` | in memory |

Every read re-checks the exact `principalId`; the FNV-1a `principalKey` only partitions keys. Retention (MVP, not a permanent policy) is 200 traces per principal, oldest removed first. There is no trace-retrieval tool in this stage.

## Security review

| Concern | Handling |
|---|---|
| Scope escalation | No new scopes. The resolver only reads the verified scopes; capability checks still run per call in the provider and the DO. `run_router_loo` still needs `longtail.routing_probe`. |
| `longtail.read` now writes | Approved (D29). It writes only the caller's own trace records: no upstream request, no on-chain effect, idempotent, size and count capped. |
| Forged plans or accounting | Plans are re-resolved server-side; totals come from the journal only; the strict schema rejects principal and accounting fields. |
| Cross-user leakage | Per-principal keys, an exact principal check on every read, journal ownership verification, and no listing tool. |
| Secrets | `scrub()` plus text redaction; no transcripts or raw upstream payloads are stored. |
| Untrusted text | Notes are stored as agent-reported and never used as data by the server. |
| Supply chain | No new dependency. Only local, repository-committed, Owner-reviewed manifests are admissible (D30); there is no network discovery. |

## Known limitations

- **Re-resolution timing.** If the user's scopes or the registry change between `resolve_capabilities` and `record_execution_trace`, re-resolution yields a different id and the trace is rejected. Resolve again in that case.
- **Opaque research output.** The `data` contract of the four research tools stays opaque.
- **Review provenance.** All six manifests and the intent table received final Owner acceptance on 2026-12-14 after the PR #15 corrections. This does not imply live-host validation or deployment approval (D30).
- **Human approval is not server-enforced** *(Stage 0/1 statement; superseded for remote callers by D32, docs/SHARED_AGENT_HARNESS_V1.md)*. `approval: per_call` means the Skill/Agent must obtain user confirmation before invoking the probe. The Provider does not independently verify a human approval token. Scopes, budgets, rate limits and concurrency remain server-enforced.
- **Request counts are not wire-level.** Journal and trace totals are conservative provider-accounted call counts (see Request accounting), not exact external HTTP request counts.
- **Receipt write failure after a completed run.** The journal record stays `completed`, and the call returns `internal` naming the run.
  - For a probe, the skill retries the identical call once. The retry reuses the run with a `reused` receipt, so that workflow's trace counts 0 new requests, though the original call did issue them. The journal keeps the real totals.
  - For a discovery, there is no retry; without a receipt, skip `record_execution_trace` for this workflow and report trace persistence as unavailable.
- **Receipt retention.** A receipt older than the newest 200 per principal is evicted. A trace for such an old call is then rejected (`not_found`) rather than recorded without proof.
- **Status of a reused run's original call.** A reused run's original executing call may itself still be unrecorded. Each call's receipt backs at most one trace, so the requests are counted at most once across this principal's traces.
- **Model compliance.** Intent extraction is still done by the model, and the skill's adherence to the plan relies on the model. The server enforces scopes, schemas, limits and trace integrity.
- **Bundle size.** The registry index (about 100 KB) is bundled into the Worker.
- **Single DO instance.** The single `McpResearchState` instance remains a throughput limit; sharding is a later stage.

## Deviations from PR #13

| Design (PR #13) | Implemented | Reason |
|---|---|---|
| Manifest `runtime.mode` M1/M2/M3, `platforms`, provenance digest and signature | `mode: "bundled"` only; provenance is the git path plus a reviewer field | No installation in this stage, and first-party capabilities only |
| Resolver placement (open decision 7) | MCP tool in the Worker and on stdio | Owner decision |
| Traces in a per-principal DO, with export to R2 | Existing single DO, `t:` namespace | Owner decision: no sharding or new infrastructure |
| Plan integrity by plan hash | Server re-resolves `resolverInput` and compares `resolutionId` | Stronger than a client-computable hash |
| `planId` only | `resolutionId` for every outcome, plus `planId` for plans | Clarification and gap traces need a verifiable id too |
| Procedural statistics, compatibility cache, install records | Not implemented | Later stages |
