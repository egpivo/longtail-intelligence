# Shared Agent Harness V1 (D32)

**Status as of the v0.9.0 public release (2026-12-15):** implemented, tested in-process and deployed with the approval web client configured (`APPROVAL_AUTH0_CLIENT_ID`). A complete gated probe through human approval has **not** been completed end to end. Without its client secret the server **fails closed**: remote `run_router_loo` is unavailable. The rest of this document is the original design record.

## 1. Scope

| In scope | Out of scope (not in this PR) |
|---|---|
| One provider-independent harness core in `src/harness/` | Codex plugin, Grok plugin |
| Server-enforced `approval: per_call` for remote (http) callers | A second backend, registry or database |
| Independent human approval channel `/approvals/*` | Production deploy, production Auth0 changes |
| Host-adapter interface and a simulated adapter (tests only) | Real Claude / Codex / Grok end-to-end runs |
| Evaluator compatibility (PR #17 invariants unchanged) | Approval for the local stdio transport |

The local stdio transport (`scripts/mcp-stdio.ts`) is the operator running the server at their own terminal with their own launch config. It is **not gated** in V1, and the approval tools return `approval_unavailable` there. Gating stdio would need a local human channel; that is a separate decision.

## 2. Architecture

```mermaid
flowchart LR
  subgraph Hosts["Agent hosts (thin adapters)"]
    CC["Claude Code plugin"]
    CX["Codex config (no plugin)"]
    GB["Grok Build config (no plugin)"]
    SIM["Simulated adapter (tests)"]
  end
  subgraph Worker["Cloudflare Worker (one backend)"]
    MCP["/mcp handleMcp<br/>Auth0Verifier: sub, scopes, azp"]
    APR["/approvals/* handleApprovals<br/>separate Auth0 web login"]
  end
  subgraph DO["McpResearchState Durable Object (one KV)"]
    GATE["HarnessGate"]
    POL["PolicyEngine<br/>(from CORDIS registry)"]
    WF["WorkflowEngine"]
    AM["ApprovalManager"]
    RP["ResearchProvider<br/>journal · receipts · traces · limits"]
  end
  Human(["Human in a browser"])
  Hosts -- "bearer access token" --> MCP
  MCP -- "principal + host(azp) + origin" --> GATE
  GATE --> POL
  GATE --> WF
  GATE --> AM
  GATE --> RP
  Human -- "fresh OIDC login + CSRF form" --> APR
  APR -- "decide / revoke" --> AM
```

There is one backend: the existing Worker, its Auth0 API, the existing tools, and the one `McpResearchState` Durable Object. Approvals, workflow runs and approval sessions live in that object's KV, under the `h:` prefix, next to the journal, receipts and traces.

### Responsibilities

| Concern | Shared core (`src/harness`, server) | Host adapter |
|---|---|---|
| Workflow orchestration and run state | `workflow.ts`, `gate.ts` | no |
| Policy | `policy.ts` (one engine, no host input) | no |
| Approval lifecycle, tokens | `approval.ts`, `humanApproval.ts` | no; it cannot approve |
| Tool-call contracts, error codes | `contracts.ts`, CORDIS manifests | no |
| Execution, evidence, traces | `ResearchProvider` (existing) | no |
| Evaluation | `src/agentkit/evaluate.ts` (offline) | no |
| Host identity | derived server-side from the verified `azp` | descriptive `identity()` only |
| Init, config, credentials, connection | — | yes (own OAuth client) |
| Tool discovery and invocation | — | yes (MCP `tools/list`, `tools/call`) |
| Transcript and evidence contracts | `transcript.ts` (`longtail.transcript/v1`), `evidence.ts` (`longtail.evidence/v1`), `redactTranscript()`, harness events from `runGatedProbe()` | no |
| Transcript ingestion and presentation | — | yes: `ingestTranscript` converts only host-native records (message, call, user_confirmation, report); `present` |

The interface is `HostAdapter` in `src/harness/hostAdapter.ts`. `runGatedProbe()` is the provider-independent client sequence for one approval-gated call over any adapter.

## 3. Workflow lifecycle

```mermaid
stateDiagram-v2
  [*] --> created
  created --> running
  created --> cancelled
  created --> blocked
  running --> waiting_approval
  running --> executing: tool needs no approval
  running --> completed
  running --> failed
  running --> cancelled
  running --> blocked
  waiting_approval --> executing: token consumed
  waiting_approval --> rejected
  waiting_approval --> expired
  waiting_approval --> cancelled: revoked
  waiting_approval --> blocked
  executing --> running: next step
  executing --> completed
  executing --> failed
  completed --> [*]
  rejected --> [*]
  expired --> [*]
  failed --> [*]
  cancelled --> [*]
  blocked --> [*]
```

- The table in `TRANSITIONS` is the only source. Any other transition throws `illegal_transition`.
- The server generates all ids: `wf_<uuid>`, `hrun_<uuid>`, `tc_<uuid>`, `apr_<128-bit hex>`.
- Runs are stored per principal, and every read re-checks the record's own `principalId`.
- **Recovery.** A run left in `executing` for more than `STALE_EXECUTION_MS` (5 min) is moved to `failed` with the reason `interrupted`. Nothing is ever re-executed.

## 4. Policy

`PolicyEngine` (`src/harness/policy.ts`) is the single authoritative engine. It is derived from the Owner-reviewed CORDIS manifests: each tool's one scope and its `resources.approval`.

- **Version.** `POLICY_VERSION = longtail.policy/v1@<registry indexHash>`. Any manifest change is a new version, and approvals issued under the old version stop working.
- **Fail closed.** The engine denies on:
  - an unknown tool;
  - a tool with no manifest;
  - a duplicate, missing or invalid scope;
  - an unknown approval mode;
  - an unknown capability;
  - a version mismatch.
- **No host input.** `evaluate(tool, capabilities, expectedVersion?)` has no host parameter. A host cannot override, relax or downgrade a decision.
- **Current rules.** `run_router_loo` → `require_approval` (per_call). Every other tool → `allow`, subject to its scope.

## 5. Server-side approval protocol

```mermaid
sequenceDiagram
  autonumber
  participant A as Agent (host)
  participant M as /mcp (Worker)
  participant D as Durable Object (gate, approvals)
  participant H as Human (browser)
  participant W as /approvals (Worker)
  participant O as Auth0 (approval web app)
  A->>M: request_approval {tool, exact args} + bearer
  M->>D: principal remote:sub, host client:azp, origin
  D->>D: policy = require_approval; validate args; new run, toolCallId; argsHash; PENDING
  D-->>A: requestId, workflowId, runId, toolCallId, approvalUrl, server-written description
  A->>H: "Open approvalUrl"
  H->>W: GET /approvals/apr_… (no session)
  W-->>H: 302 /approvals/login
  H->>O: authorize (PKCE, nonce, state, prompt=login, max_age=300)
  O-->>H: code → /approvals/callback
  H->>W: callback (state cookie)
  W->>O: code exchange (client secret)
  W->>W: verify ID token (iss, aud=approval client, RS256, nonce, auth_time ≤ 300 s)
  W-->>H: __Host- session cookie (HttpOnly, Secure, SameSite=Strict)
  H->>W: GET request page (args, budget, host, ids)
  H->>W: POST decision=approve + CSRF (Origin, Sec-Fetch-Site checked)
  W->>D: decide(requestId, remote:sub == requester) → HUMAN_APPROVED
  A->>M: get_approval_status {requestId}
  D->>D: generate 256-bit token, store SHA-256 only → TOKEN_ISSUED
  D-->>A: approvalToken (once)
  A->>M: run_router_loo {args, traceId, harness{workflowId, runId, toolCallId, approvalToken}}
  D->>D: hash token; check binding and policy; CONSUMED (atomic) → execute once → record result
  D-->>A: result (runId, callId)
```

**Host auto-approval cannot bypass approval.** A host's settings cannot change any of this:

- auto-approve, `--always-approve`, `bypassPermissions`, Codex `approve`, allow-lists;
- the agent's MCP access token.

The reasons:

- There is no MCP tool that approves.
- The approval routes reject any request with an `Authorization` header.
- They accept only an ID token whose audience is the separate approval web client, obtained through a fresh interactive login.

### Lifecycle states

`REQUESTED → PENDING → HUMAN_APPROVED → TOKEN_ISSUED → CONSUMED`, and the terminal states `REJECTED`, `EXPIRED` and `REVOKED`.

`INVALID` and `REPLAYED` are outcomes of a presentation attempt. They are recorded as audit events and returned as error codes. They never overwrite the stored status, so a replay cannot "un-consume" a token.

### Request record

`ApprovalRecordSchema` holds:

- the principal, host, workflowId, runId, toolCallId and tool;
- the canonical args (deterministic JSON, binding fields removed) and the args hash `sha256(canonical({tool, args}))`;
- the policy version;
- a server-written description, built only from validated args and never from agent text;
- the timestamps, status and audit events.

### Token lifecycle

| Property | Value |
|---|---|
| Format | `lta_` + 32 random bytes, base64url (256 bits), opaque |
| Created | When the requester first calls `get_approval_status` after `HUMAN_APPROVED` |
| Returned | Exactly once, only to the same principal and the same host |
| Stored | Only its SHA-256 (index `h:tok:<hash>` → request), plus a random `jti` |
| Expiry | 5 min after issue (`TOKEN_TTL_MS`); the request itself expires 10 min after creation if not decided or retrieved |
| Bound to | sub, host, workflowId, runId, toolCallId, tool, argsHash, policyVersion, requestId, exp, jti |
| Use | Single use, consumed atomically in the Durable Object |
| Redaction | `[redacted-approval-token]` in traces (`redactText`) and transcripts (`redactTranscript`); `approvalToken` keys are scrubbed from journal records |

### Validation at execution (`ApprovalManager.consume`)

1. The provider parses the args, then hashes the presented token and the canonical args (async, before any state read).
2. Synchronously, with no `await` (one uninterruptible unit in the Durable Object), the manager:
   - looks up the request by the token hash and checks it in constant time;
   - checks the status;
   - compares every binding field;
   - re-evaluates the current policy with the current capabilities and the approved policy version;
   - marks the request `CONSUMED`, with an execution record in state `executing`.
3. The gate moves the run to `executing`, runs the tool once, records the result (`completed` or `failed`) and moves the run on.

### Idempotent recovery semantics

| Situation | Result |
|---|---|
| Exact retry (same token, same toolCallId, same args) after the call finished | The recorded result is returned. Nothing executes. |
| The same, while the first call is still executing | `approval_in_progress` |
| The same, with an execution record older than 5 min and no result (crash) | `approval_interrupted`. Never re-executed; a new approval is required. |
| The token presented for any other call (other toolCallId, args, run, workflow, host or principal) | `approval_replayed` if already consumed, `approval_mismatch` if not. Nothing executes. |
| Receipt-failure retry (`run … completed and is journaled, but its call receipt could not be stored`) | Needs a new approval. The approved retry then hits the provider's dedupe path, issues no upstream request, and returns `duplicateOf` and a new `callId`. |

### Error codes

`approval_required`, `approval_pending`, `approval_rejected`, `approval_expired`, `approval_revoked`, `approval_invalid`, `approval_mismatch`, `approval_replayed`, `approval_in_progress`, `approval_interrupted`, `approval_unavailable`, `policy_denied`, `illegal_transition`.

They are part of the tool error envelope (`ERROR_CODES`) and of every manifest's output schema.

## 6. Threat model

| Threat | Control |
|---|---|
| The agent approves its own request | There is no approve tool. `/approvals/*` refuses bearer credentials and requires an ID token for a different client, from a fresh interactive login. |
| The agent reuses its access token as an ID token | Wrong `aud` (the API, not the approval client), no `nonce`, no `auth_time`: rejected. |
| Stale or borrowed browser session | `prompt=login` and `max_age=300`. Freshness is checked on **every** page view and decision, not only at sign-in: `auth_time` must be ≤ 300 s old and not more than 30 s in the future, otherwise the session is deleted and the human signs in again. A session expires at `auth_time + 300 s` at the latest (cookie `Max-Age` likewise). Only the SHA-256 of the session id is stored. |
| Storage abuse through the public login route | `/approvals/login` stores a login state only for an existing request that a human can still act on (PENDING, HUMAN_APPROVED, TOKEN_ISSUED); unknown or closed ids get 404 and store nothing. Bounds: 3 live login states per request, 100 in total, 30 starts per minute (429 with `Retry-After`). Expired login states and sessions are pruned on every start, so their storage is bounded. |
| Oversized decision bodies | `Content-Length` above 1 KiB is refused (413) before reading; without it, the stream is read with a 1 KiB cap and cancelled when exceeded. |
| Approval routes answered by the SPA | `wrangler.jsonc` lists `/approvals` and `/approvals/*` in `assets.run_worker_first`; `test/deploy.test.ts` simulates the asset router (with a negative control) so the routes cannot silently fall through to `single-page-application`. |
| Duplicate requests from network retries | Optional `idempotencyKey` on `request_approval`: the same key with the same tool and args returns the same request (no second run or tool call); the key with a different call is `approval_mismatch`. Keys are per principal. |
| Login CSRF or code injection | `state` bound to a `__Host-` login cookie, single-use server-side login record, PKCE S256, `nonce` check. |
| Decision CSRF or clickjacking | POST only; exact `Origin`; `Sec-Fetch-Site: same-origin` when present; per-session CSRF token; `SameSite=Strict`; CSP `frame-ancestors 'none'`; `X-Frame-Options: DENY`. |
| Another user approves | The human `sub` must equal the requester's `sub`. Other users get 404. |
| Token theft from storage | Only the SHA-256 is stored. Tokens are redacted from traces and transcripts. |
| Replay or race | Atomic consume in the single Durable Object; single use; exact-binding check; replays never execute. |
| Argument substitution | The args hash is bound to the token. The human sees the exact canonical args and the server-written description. |
| Host spoofing | The host is `client:<azp>` from the verified token. The Durable Object accepts only `client:` hosts from the Worker's internal call. |
| Policy drift after approval | The policy version is embedded and re-evaluated at execution; scopes are re-checked. |
| Approval service not configured | Fail closed: `approval_unavailable`, and `/approvals` answers 503. |
| Prompt injection in the description | The description is server-generated, and every page value is HTML-escaped. |

### Known limitations

- **Trust boundary.** The human approves on the same Auth0 tenant. Anyone who controls the user's Auth0 login can approve.
- **Retention.** Login states and sessions are pruned (above). Approval and run records have no retention sweep yet; they are bounded by rate limits (and 5 active requests per principal) and need a retention job before wide use.
- **Active-request limit.** At most 5 active requests per principal: PENDING, HUMAN_APPROVED and TOKEN_ISSUED, unexpired (an expired TOKEN_ISSUED or PENDING request is marked EXPIRED and does not count). CONSUMED, REJECTED, REVOKED and EXPIRED do not count. A sixth request is `approval_pending`.
- **stdio.** The local stdio transport is not gated (see Scope).

## 7. Contracts and schemas

- **Harness objects.** `HARNESS_SCHEMA_VERSION = "longtail.harness/v1"`. The zod schemas are `HarnessBindingSchema`, `HarnessExecBindingSchema`, `ApprovalRecordSchema`, `ApprovalViewSchema` and `RunRecordSchema`.
- **Tool inputs.** `request_approval` (with optional `idempotencyKey`) and `get_approval_status` are new; `run_router_loo` gains `harness`.
- **`request_approval` idempotency.**
  - **Per toolCallId:** the server allocates a new toolCallId on every call, so a retry without a key opens a new request.
  - **Per idempotencyKey:** the key is scoped to the principal. The same key with the same tool and args (and the same workflowId/runId, if given) returns the same request. The same key with a different call is `approval_mismatch`.
  - Both are stated in the manifest `description` and `cache.notes`, and in the input schema.
- **Transcript.** `TRANSCRIPT_SCHEMA_VERSION = "longtail.transcript/v1"` (`src/harness/transcript.ts`): one root (`schemaVersion`, `host`, `provenance` measured | fixture | simulated, `resolverInput`, `events`) and one discriminated event union for every host.
  - Host-native events, converted by adapters: `message`, `call`, `user_confirmation`, `report`.
  - Harness events, emitted only by the shared client core (`runGatedProbe`) from what the client directly observes: `approval_requested`, `approval_presented`, `approval_status`, `token_issued` (requestId and expiry; never the token), `execution_started`, `execution_finished`, `evidence_collected`, `error` (a code from `ERROR_CODES`, including `policy_denied`).
  - **Reserved, not recorded in v1:** `policy_decision`, `workflow_transition`, `workflow_recovered`. They are server-side facts (policy engine decision, run state machine, interrupted-run recovery) that tool results do not expose; the client core does not infer them, and `parseTranscript()` refuses them. Their authoritative record is server-side (run record `history`, approval record `events`). A later contract version may add them once the server exports them.
  - `parseTranscript()` refuses an unversioned or foreign-version transcript, reserved and unknown event types, extra fields, and any unredacted approval token, JWT or bearer credential.
- **Evidence.** `EVIDENCE_SCHEMA_VERSION = "longtail.evidence/v1"` (`src/harness/evidence.ts`): an `EvidenceRef` links workflowId, harness runId, toolCallId and approval requestId to the existing journal run (`journalRunId`), its call receipt (`receiptCallId`) and `duplicateOf`. The server is authoritative: when a gated call completes, the gate creates the one `EvidenceRef` (server clock), stores it on the run record, and returns it in the `run_router_loo` result as `evidence`. The recorded result returned to an exact retry contains the same object. The client never rebuilds or re-timestamps it. `verifyEvidenceRef` checks the complete binding against the original approval request and the actual result:
  - `schemaVersion`;
  - `requestId`, `tool = run_router_loo`, `workflowId`, `harnessRunId`, `toolCallId`;
  - `argsHash` equal to the request's `argsHash`;
  - `journalRunId = result.runId`, `receiptCallId = result.callId`, `duplicateOf = result.duplicateOf` (absent means `null`).

  Only a fully matching reference is recorded, as is, in `evidence_collected`; the event `at` is the only client time. A missing, malformed or inconsistent reference is an **evidence-integrity failure**: no `evidence_collected`, an `error` event (code `internal`, message `evidence integrity …`) when a sink is given, and `GatedRunOutcome.evidence.status` `missing` or `invalid` in any case. The execution outcome is kept separate: `result.ok` stays true when the tool ran. `verifiedSuccess()` is true only for `result.ok` with verified evidence; a failed call reports `evidence: not_applicable`. The fields are ids, hashes and a timestamp only: no token, token hash or credential. The journal and receipts are unchanged.
- **Manifests.** Two new manifests, `harness.request_approval` and `harness.get_approval_status`. Their provenance is "pending Owner review", and `registry:check` keeps them in sync with the runtime schemas.
- **Changes to the six existing manifests.**
  - All six: schemas re-synced for the new error codes.
  - `longtail.run_router_loo`: the `harness` input, the optional `evidence` output field (remote gated calls), and the approval note now states server enforcement.
  - Not changed: Owner-reviewed fields such as budgets, scopes and approval mode.
- **Serialization.** `canonical()` sorts keys and adds no whitespace. Binding fields (`harness`, `traceId`) are excluded from args hashes, dedupe keys and journals.

## 8. Evaluation

- `src/agentkit/evaluate.ts` takes a `longtail.transcript/v1` transcript and validates it first (`TranscriptError` for an invalid, unversioned or unredacted one). It scores `call`, `user_confirmation` and `report` events and ignores harness events.
- It keeps every PR #17 invariant:
  - `error` requires a non-empty `errorCode` that matches exactly;
  - a missing code fails;
  - `ok`, `skipped` and `not_reached` must carry no `errorCode`;
  - an empty string is rejected.
- **Changes.**
  - `harness` is a non-execution argument, like `traceId`. It is ignored when comparing probe args to the plan, and when comparing the receipt-failure retry to the original (whose binding differs by design).
  - `request_approval` and `get_approval_status` are not research tools.
- **New tests.**
  - Transcripts with approval calls keep their verdicts.
  - `harness` cannot hide a changed argument or `traceId`.

## 9. Future plugin integration

A Codex or Grok plugin, when the Owner approves one, would be only a `HostAdapter`. It would contain:

- its own Owner-approved OAuth client (added to `AUTH0_ALLOWED_CLIENT_IDS`, which gives it its own `client:<azp>` host identity);
- the canonical skill;
- presentation of `approvalUrl`.

It would contain no policy, approval, workflow or evaluation logic. No plugin is created in this PR. Codex and Grok are not marked as supported.

## 10. Owner setup (required before the approval channel works)

### Auth0 Regular Web Application

Create it in the `dev-1m6vimn8hrip5klq.us.auth0.com` tenant:

| Setting | Value |
|---|---|
| Application type | Regular Web Application (new; do not reuse or modify the Claude Code Native client or the ProofMeter application) |
| Name | e.g. `LongTail Approval (web)` |
| Allowed Callback URLs | `https://longtail-exit-radar.proofmeter.workers.dev/approvals/callback` (exactly) |
| Allowed Logout URLs, Allowed Web Origins, Allowed Origins (CORS) | empty |
| Token Endpoint Authentication Method | Client Secret (Post) |
| Grant Types | Authorization Code only (disable Implicit, Refresh Token, Client Credentials, Password) |
| Advanced → OAuth | JsonWebToken Signature Algorithm **RS256**; OIDC Conformant **on** |
| Connections | the same connection(s) the Claude Code Native client uses, so a user's `sub` is identical in both clients |
| APIs | none (it requests only `openid`); do **not** add it to `AUTH0_ALLOWED_CLIENT_IDS` |

### Worker configuration

- `APPROVAL_AUTH0_CLIENT_ID`: the new client id, as a plain var in `wrangler.jsonc`.
- `APPROVAL_AUTH0_CLIENT_SECRET`: `wrangler secret put APPROVAL_AUTH0_CLIENT_SECRET`. Never commit it.
- `AUTH0_DOMAIN`: the existing value, reused as the issuer.

### Before and after configuration

- **Deployed without these values:** remote `run_router_loo` returns `approval_unavailable`, and `/approvals/*` returns 503.
- **After configuration:** verify in production with one real browser approval before claiming the approval channel works. This PR does not claim that.

## 11. Tests

| File | What |
|---|---|
| `test/harnessCore.test.ts` | Contracts, ids, hashing, workflow transitions and recovery, policy derivation, approval manager lifecycle; active-request limit (TOKEN_ISSUED counts; closed and expired requests do not) |
| `test/harnessSecurity.test.ts` | S1–S35. S28–S35 (PR #18 review): login only for open requests, per-request and per-minute login bounds, pruning of expired login states and sessions, freshness on every use, future `auth_time`, session never outlives freshness, body cap by header and by stream, `idempotencyKey`. S1–S27: agent cannot approve, bearer refused, wrong audience, stale login, login CSRF, cookie flags, decision CSRF, other human, missing/forged/mismatched/other-principal/other-host token, retrieval once and hash-only storage, reject, replay, exact retry, concurrent consume, expiry, revocation, policy version change, scope removal, interrupted execution, fail closed when unconfigured, no host input in policy |
| `test/harnessIntegration.test.ts` | Simulated host adapter: resolve → browser approval → gated probe → evidence → trace; auto-approving host refused; server-derived host; transcript redaction and the shared transcript contract (unredacted transcripts refused); core-emitted harness events; reserved server-side events refused; the client records the exact server EvidenceRef even with skewed clocks, and an exact retry returns it (I8); forged or foreign evidence is not recorded; I9: every binding field (missing, malformed, wrong schema version, argsHash, tool, receipt, duplicateOf both ways, journal run, request and workflow ids), failure observable without a sink, execution success kept distinct from evidence failure; Durable Object wiring |
| `test/deploy.test.ts` | Asset routing: every Worker-owned path (all `/approvals` routes) is in `run_worker_first`; an approval URL reaches `handleApprovals`, not the SPA; negative control without the entries |
| `test/agentKit.test.ts` | PR #17 evaluator invariants unchanged; approval-transcript regressions |
| Existing suites | Unchanged in intent. Tests whose subject is not approval and that probe as a remote principal use `test/helpers/approval.ts`, which runs the real protocol against the real gate. |

All of these are in-process tests with a test-only issuer. They are **not** real Claude Code, Codex or Grok end-to-end runs, and they do not verify the production Auth0 configuration.
