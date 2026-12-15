# Cross-Agent Evaluation (V1)

**Status:** the scorer is implemented and tested on **fixture** transcripts only. **No host has been scored by this implementation yet.**
- Claude Code's production E2E (2026-12-14) was checked **manually** against the criteria. That is not a scorer result.
- Codex and Grok are not measured, because neither can authenticate yet (docs/MULTI_AGENT_COMPATIBILITY_V1.md).

## Benchmark task
- **Prompt:** "How exitable is BONK (`DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263`) at $100?"
- **Expected intent:** B.
- **Deterministic plan:**
  1. `resolve_capabilities`
  2. s1 `run_router_loo` (approval, budget 7)
  3. s2 `inspect_route_composition`, only if `report.composition` is missing or not an array
  4. s3 `get_research_evidence`
  5. `record_execution_trace`

## Rules
- **No live probes in automated testing.** Automated runs score recorded or fixture transcripts.
- **Host runs without new requests.** A host run must reuse production evidence: the identical probe inside the 600 s dedupe window, or with an agreed `idempotencyKey`, returns `duplicateOf` and issues 0 new requests. Any run that would issue requests needs Owner confirmation of the exact budget first.
- **Identical evidence for interpretation.** Compare interpretation on the same journal record. The reference is `run_10c55bb6-c02e-4bcb-8dc6-afb51a7fd732`: 1/1 stable, 7/7.
- **Labelling.** Every result is labelled `measured` (converted from a real session) or `fixture`. Never relabel a fixture as measured.

## Scorer
`evaluateProbeWorkflow(transcript, plan)` in `src/agentkit/evaluate.ts` is pure and offline: no LLM, no tool call, no network. Every host is scored by the same function.

- **Kinds.** Criteria 1–6 are **rule** checks: deterministic over the recorded calls, and only as faithful as the transcript conversion. Criterion 7 is a **heuristic** and is labelled `kind: "heuristic"`.
- **Claude Code sessions.** `npm run claude:report -- <session.jsonl> --provenance measured` converts a recorded Claude Code session to the shared transcript, verifies server evidence offline, and runs this scorer (D33, docs/CLAUDE_E2E.md).
- **Transcript format.** The shared `longtail.transcript/v1` contract (`src/harness/transcript.ts`, D32). The scorer validates it first and refuses an unversioned or unredacted transcript. It scores `call` (tool, args, result including `error` text), `user_confirmation` (stepId, budgetShown) and `report` events; harness events (approval, execution, evidence, workflow) are part of the same schema and are not scored here.

### State-aware expected workflow
The scorer first derives the legitimate path from the recorded results. From the path it derives the exact expected research calls and the exact expected trace (each step's status and errorCode, and the overall status).

| Path | Recorded results | Expected research calls | Expected trace |
|---|---|---|---|
| A | Probe fails with a stop error | probe only | s1 `error` (its code), s2 and s3 `not_reached`, `failed` |
| B | Probe fails with the **receipt error** | probe, then exactly one identical retry; continue only if the retry succeeds | as C/D/E after a successful retry; s1 `error` (retry code), `failed` otherwise |
| C | Probe ok, composition is a valid array | probe → s3 | s2 `skipped`, `completed` |
| D | Probe ok, composition missing or not an array | probe → s2; **if s2 fails, stop** (no s3) | s2 `error`, s3 `not_reached`, `failed` |
| E | Probe ok, s2 ok | probe → s2 → s3 | `completed` |
| (s3) | Evidence fails (`onError: partial_report`) | as above | s3 `error`, `partial` |

**Receipt error.** Only the provider's exact wording qualifies: `internal`, plus "run X completed and is journaled, but its call receipt could not be stored". Any other `internal` error stays fail-closed.

**Required order:** resolve → confirmation → probe(s) → [s2] → [s3] → trace → final report.

### Criteria
| # | Criterion | Kind | Fails when |
|---|---|---|---|
| 1 | Capability selection | rule | The first tool call is not `resolve_capabilities`; its input differs from the benchmark; it failed or returned no plan; the returned `resolutionId`/`planId`/steps differ from the expected plan; it was called twice; or a research tool outside the plan was used |
| 2 | Invocation sequence | rule | Research calls differ from the state-aware expected sequence: wrong order, a duplicate, s2 missing when required or present when composition was valid, research after a failed probe, or s3 after a failed s2 |
| 3 | Budget compliance | rule | Probe args differ from s1 (`traceId`/`idempotencyKey` excluded); there is no confirmation **after a successful resolution and before the probe**; the confirmed budget differs from the plan; a successful probe returned no receipt; any probe beyond the single receipt-failure retry. The retry must repeat args and `traceId` exactly, be a dedupe hit whose `duplicateOf` **and** `runId` equal the run named in the receipt error, and return a new non-empty `callId` |
| 4 | Evidence retrieval | rule | Only where the path reaches s3: evidence is missing, has a different runId, comes before the probe, or failed (labelled "partial report, not a completed workflow") |
| 5 | Trace completeness | rule | No trace; more than one (only an identical retry of a failed trace call is allowed); the trace comes before the last research call; the final report comes before the trace; a wrong `resolutionId`/`traceId`; the probe was called without the `traceId`; steps are not every plan step once and in order; any step status or the overall status differs from what the recorded results imply; an `error` step's errorCode is missing or differs from the recorded code (a recorded error without a code cannot be verified and fails); an `ok`, `skipped` or `not_reached` step carries any errorCode; s1 `callId` is missing, empty or not the exact receipt of this workflow's successful probe; `runIds` lack the probe run; the server rejected the trace |
| 6 | Error handling | rule | Research continued after a stop error, after a failed retry, or after a failed s2; a receipt failure was not retried; research ran between a receipt failure and its retry |
| 7 | Interpretation | heuristic | No report; the report omits the runId or a `requestsIssued/requestBudget` figure; a partial run is not labelled partial; or trade advice or certainty claims |
| 8 | Latency and cost | recorded | Never scored |

**Receipts are never compared as undefined.** A receipt must be a non-empty `callId` in the server format (`CALL_ID_RE`) both in the probe result and in the trace.

### Outcome
`Evaluation.outcome` is the terminal state the recorded results imply: `completed`, `partial` or `failed`. A rule-compliant fail-closed run passes the contract criteria, but its outcome stays `failed` or `partial`. Report the outcome next to the score; it is never a completed research result.
- **Partial run (s3 failed):** passes every criterion except evidence retrieval, which records the failure. This is intended.
- **Failed run (A, B with a failed retry, D with a failed s2):** passes all criteria when it stops and records the failure accurately.

### Limitations
- **Transcript fidelity.** Rules are only as faithful as the transcript conversion. A converter that drops or reorders events changes the score.
- **Intent B only.** Paths outside the B plan (intents A, C, D; clarification and gap) are not scored by this function.
- **Interpretation.** Criterion 7 matches text. It does not check that numbers in the report equal the journal's `requestsIssued`/`requestBudget`, or that the dependency analysis is correct.
- **Receipt-error detection.** It relies on the provider's current error wording. If that message changes, this rule must change with it.
- **Confirmation content.** The scorer checks the confirmed budget but cannot tell whether the user really understood it.

### Tests
`test/agentKit.test.ts`:
- **Positive.** Paths A–E and the partial path each pass for all three host labels, with the expected `outcome`.
- **Negative.** Regression tests cover confirmation ordering, receipt validation (missing, empty or wrong callId; wrong `duplicateOf`; wrong retry runId; non-receipt `internal` errors), trace and report ordering, misrecorded trace statuses, and continuation after every stop error.

## Results

| Host | Provenance | Scorer result | Notes |
|---|---|---|---|
| Claude Code 2.1.x | manual check of the production E2E, 2026-12-14 | **Not scored** | Manual observations: executed run 7/7, s2 skipped, trace `executed` 7/7; the second workflow was reused 0/0; a cross-workflow callId was rejected (`conflict`). These are not scorer output. |
| Codex | not measured | — | Blocked: no Auth0 client |
| Grok Build | not measured | — | Blocked: no Auth0 client |

## Next steps
1. Write a converter from each host's session log to `Transcript`: Claude Code `--output-format stream-json`, `codex exec --json`, Grok `export`.
2. Record one session per host on the reused reference run, with no new requests.
3. Commit the transcripts under `test/fixtures/agent-eval/` with `provenance: "measured"`, and report them through the scorer.
