/**
 * Offline report for one Claude Code session file (Phase 2 real Claude E2E).
 *
 *   npm run -s claude:report -- <session.jsonl> --provenance measured|fixture [--out report.json] [--transcript-out transcript.json]
 *
 * --provenance is required: the operator states whether the file is a recording of a real session
 * (measured) or synthetic input (fixture). It is a declared classification, not an attestation.
 *
 * Reads the session locally, converts it to longtail.transcript/v1, verifies every approval-gated
 * probe's server EvidenceRef, runs the cross-agent evaluator and prints a summary. Nothing is sent
 * anywhere; no LLM, no network. Outputs are redacted (no approval token, token hash, JWT or bearer
 * credential). The raw session itself contains the approval token: never commit or upload it.
 *
 * Trust boundary: the report checks consistency, not authenticity. EvidenceRefs are verified for
 * structural and binding consistency only (their origin is not authenticated), sourceSha256
 * identifies the input bytes without proving immutability, and verified_success does not mean
 * the session was independently authenticated. Every report has sourceTrust "unattested_local_file".
 *
 * Exit code: 0 only for verdict verified_success; 1 for any other verdict; 64 for usage errors.
 */
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { convertClaudeSession } from "../src/agentkit/claudeSession.ts";

function usage(msg?: string): never {
  if (msg) process.stderr.write(`${msg}\n`);
  process.stderr.write("usage: claude-session-report <session.jsonl> --provenance measured|fixture [--out report.json] [--transcript-out transcript.json]\n  --provenance is required (operator-declared source classification, not an attestation)\n");
  process.exit(64);
}

const argv = process.argv.slice(2);
let input: string | null = null;
let provenance: "measured" | "fixture" | null = null;
let out: string | null = null;
let tOut: string | null = null;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]!;
  if (a === "--provenance") {
    const v = argv[++i];
    if (v !== "measured" && v !== "fixture") usage("--provenance must be measured or fixture");
    provenance = v;
  } else if (a === "--out") out = argv[++i] ?? usage("--out needs a path");
  else if (a === "--transcript-out") tOut = argv[++i] ?? usage("--transcript-out needs a path");
  else if (a.startsWith("--")) usage(`unknown option ${a}`);
  else if (input === null) input = a;
  else usage("one session file only");
}
if (!input) usage("missing session file");
if (provenance === null) usage("--provenance measured|fixture is required");
const inPath = realpathSync(input);
for (const p of [out, tOut]) if (p && resolve(p) === inPath) usage("refusing to overwrite the session file");

const { report, transcript } = await convertClaudeSession(readFileSync(inPath, "utf8"), { provenance });
if (out) writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
if (tOut && transcript) writeFileSync(tOut, `${JSON.stringify(transcript, null, 2)}\n`);

const p = (s: string) => process.stdout.write(`${s}\n`);
p(`verdict: ${report.verdict}`);
p(`provenance: ${report.provenance.kind} (${report.provenance.note}); source ${report.provenance.sourceSha256}; ${report.provenance.records} records; Claude Code ${report.provenance.hostVersion ?? "?"}; model ${report.provenance.modelId ?? "?"}`);
p(`source trust: ${report.sourceTrust} (consistency checked, origin not authenticated)`);
p(`integrity: ${report.integrity.complete ? "complete" : "INCOMPLETE"}`);
for (const i of report.integrity.issues) p(`  ${i.severity} ${i.code}${i.line ? ` (line ${i.line})` : ""}: ${i.detail}`);
const b = report.consent.budget;
p(`budget consent: ${b.status}${b.line ? ` (line ${b.line})` : ""}; budget shown ${b.budgetShown ?? "none"} / plan ${b.planBudget ?? "?"}`);
for (const a of report.approvals) {
  p(`approval ${a.requestId}: url shown ${a.urlPresented}; server statuses [${a.serverStatuses.join(", ")}]${a.statusErrors.length ? ` errors [${a.statusErrors.join(", ")}]` : ""}; human approval (server) ${a.humanApprovalConfirmedByServer}; chat claims ${a.conversationalClaims}; established ${a.approvalEstablished}`);
  for (const e of a.executions) p(`  probe (line ${e.line}): ${e.ok ? "executed ok" : `failed ${e.code}`}; args match approval ${e.argsMatchApproval}; evidence ${e.evidence.status}${"reason" in e.evidence ? ` (${e.evidence.reason})` : ""}`);
}
p(`execution: ${report.execution.status} (${report.execution.probes} probe call(s)); evidence: ${report.evidence.status}; approval established: ${report.approval.established}`);
if (report.evaluation.ran) {
  const ev = report.evaluation;
  p(`evaluation: ${ev.result.passed}/${ev.result.total} criteria; outcome ${ev.result.outcome}; plan ${ev.plan.resolutionId} (matches recorded: ${ev.plan.matchesRecorded})`);
  for (const c of ev.result.criteria) if (!c.pass) p(`  FAIL ${c.id}: ${c.findings.join("; ")}`);
} else p(`evaluation: not run (${report.evaluation.reason})`);
if (out) p(`report written to ${out}`);
if (tOut) p(transcript ? `transcript written to ${tOut}` : "transcript not written (invalid)");
process.exit(report.verdict === "verified_success" ? 0 : 1);
