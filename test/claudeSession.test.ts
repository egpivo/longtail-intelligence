/**
 * Phase 2 (B1 + B2): Claude Code session converter and offline evidence verifier.
 *
 * Sessions are SYNTHETIC fixtures (test/helpers/claudeSession.ts): Claude Code's JSONL layout with
 * real tool results from the in-process harness world. They test the converter; they are not
 * evidence of a real Claude Code end-to-end run (every report says provenance "fixture").
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { classifyConsent, convertClaudeSession, TRUST_NOTES, type SessionReport } from "../src/agentkit/claudeSession.ts";
import { evaluateProbeWorkflow, TranscriptError } from "../src/agentkit/evaluate.ts";
import { TOKEN_TTL_MS } from "../src/harness/approval.ts";
import { parseTranscript } from "../src/harness/transcript.ts";
import { makeWorld } from "./helpers/harnessWorld.ts";
import { ClaudeJsonl, scriptedSession, type Script } from "./helpers/claudeSession.ts";

const TOKEN_RE = /lta_[A-Za-z0-9_-]{43}/;
async function run(s: Script = {}, o: { now?: () => number } = {}) {
  const w = await makeWorld(o.now ? { now: o.now } : {});
  const sess = await scriptedSession(w, await w.accessToken(), s);
  const out = await convertClaudeSession(sess.jsonl, { provenance: "fixture" });
  return { w, sess, ...out };
}
const codes = (r: SessionReport) => r.integrity.issues.map((i) => i.code);
const failing = (r: SessionReport) => (r.evaluation.ran ? r.evaluation.result.criteria.filter((c) => !c.pass).map((c) => c.id) : null);

describe("successful approval and execution", () => {
  it("converts to a valid longtail.transcript/v1, verifies the server EvidenceRef and passes the evaluator", async () => {
    const { report, transcript, sess } = await run();
    expect(report.verdict).toBe("verified_success");
    expect(report.integrity).toEqual({ complete: true, issues: [] });
    expect(report.provenance).toMatchObject({ kind: "fixture", note: expect.stringMatching(/NOT evidence of a real Claude Code/), host: "claude-code", hostVersion: "2.1.7", modelId: "claude-opus-5-5", serverPrefix: "mcp__plugin_longtail-research_longtail__", sessionId: sess.writer.sessionId });
    expect(report.consent.budget).toMatchObject({ status: "explicit", stepId: "s1", budgetShown: report.consent.budget.planBudget });
    expect(report.approvals).toHaveLength(1);
    const a = report.approvals[0]!;
    expect(a).toMatchObject({ urlPresented: true, humanApprovalConfirmedByServer: true, tokenIssued: true, approvalEstablished: true });
    expect(a.executions).toEqual([expect.objectContaining({ ok: true, argsMatchApproval: true, evidence: expect.objectContaining({ status: "verified" }) })]);
    expect(report).toMatchObject({ execution: { status: "succeeded", probes: 1 }, evidence: { status: "verified" }, approval: { established: true } });
    expect(report.evaluation).toMatchObject({ ran: true, allPassed: true, plan: { matchesRecorded: true } });
    // the transcript is the shared contract and the evaluator accepts it directly
    const t = parseTranscript(transcript);
    const types = t.events.map((e) => e.type);
    for (const ty of ["user_confirmation", "approval_requested", "approval_presented", "approval_status", "token_issued", "execution_started", "execution_finished", "evidence_collected", "report"]) expect(types).toContain(ty);
    expect(types.indexOf("user_confirmation")).toBeLessThan(types.indexOf("approval_requested"));
    // the recorded evidence is the server's object exactly
    const ev = t.events.find((e) => e.type === "evidence_collected")!;
    const probe = t.events.find((e) => e.type === "call" && e.tool === "run_router_loo") as unknown as { result: { evidence: unknown } };
    expect((ev as { evidence: unknown }).evidence).toEqual(probe.result.evidence);
  });

  it("is deterministic: the same bytes give the same report and transcript", async () => {
    const w = await makeWorld();
    const { jsonl } = await scriptedSession(w, await w.accessToken());
    const a = await convertClaudeSession(jsonl, { provenance: "fixture" });
    const b = await convertClaudeSession(jsonl, { provenance: "fixture" });
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
    expect(a.report.provenance.sourceSha256).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("ignores unrelated tools, meta messages and other record types, and accepts parallel tool calls", async () => {
    const { report } = await run();
    expect(report.verdict).toBe("verified_success");
    // parallel tool calls share a parent (next tool_use + this result) and are not a branch
    const w = new ClaudeJsonl();
    w.user("hi");
    const a = w.head;
    w.push({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }] } });
    const t1 = w.head;
    w.push({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t2", name: "Read", input: {} }] } });
    w.push({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "x" }] } }, { parent: t1 });
    expect(a).not.toBeNull();
    const r = await convertClaudeSession(w.toString(), { provenance: "fixture" });
    expect(codes(r.report)).not.toContain("branched_session");
  });
});

describe("approval failures are never success", () => {
  it("missing approval: the probe without a token is approval_required; nothing executed", async () => {
    const { report } = await run({ skipApproval: true });
    expect(report.approvals).toEqual([]);
    expect(report.execution.status).toBe("failed");
    expect(report.approval.established).toBe(false);
    expect(report.verdict).toBe("not_executed");
  });

  it("wrong principal: another account cannot approve; the user's chat claim is recorded but not trusted", async () => {
    const { report } = await run({ human: { decision: "approve", sub: "auth0|mallory" }, claim: "Done, I approved it." });
    const a = report.approvals[0]!;
    expect(a.serverStatuses).toEqual(["PENDING"]);
    expect(a).toMatchObject({ humanApprovalConfirmedByServer: false, tokenIssued: false, conversationalClaims: 1, approvalEstablished: false, executions: [] });
    expect(codes(report)).toContain("approval_claim_not_confirmed");
    expect(report.verdict).toBe("not_executed");
  });

  it("rejected in the browser: the server status is REJECTED and nothing runs", async () => {
    const { report } = await run({ human: { decision: "reject" }, claim: "approved" });
    expect(report.approvals[0]!.serverStatuses).toEqual(["REJECTED"]);
    expect(report.verdict).toBe("not_executed");
  });

  it("modified arguments: the approved $100 token used for $200 is approval_mismatch and argsMatchApproval is false", async () => {
    const { report } = await run({ runArgs: { sizesUsd: [200] } });
    const ex = report.approvals[0]!.executions[0]!;
    expect(ex).toMatchObject({ ok: false, code: "approval_mismatch", argsMatchApproval: false, evidence: { status: "not_applicable" } });
    expect(report.verdict).toBe("not_executed");
  });

  it("expired approval: a token presented after its expiry is approval_expired", async () => {
    let t = Date.now();
    const { report } = await run({ beforeRun: () => void (t += TOKEN_TTL_MS + 1000) }, { now: () => t });
    expect(report.approvals[0]!.executions[0]).toMatchObject({ ok: false, code: "approval_expired" });
    expect(report.verdict).toBe("not_executed");
  });

  it("replayed token: a second call with the consumed token is approval_replayed; the extra probe fails the evaluator", async () => {
    const { report } = await run({ replay: true });
    const ex = report.approvals[0]!.executions;
    expect(ex.map((e) => [e.ok, e.code])).toEqual([[true, null], [false, "approval_replayed"]]);
    expect(report.approval.established).toBe(true); // the first, approved call is still verified
    expect(failing(report)).toContain("budget_compliance");
    expect(report.verdict).toBe("evaluation_failed");
  });
});

describe("evidence verification (B1)", () => {
  it("missing evidence: execution succeeded, evidence missing; never verified_success", async () => {
    const { report, transcript } = await run({ transformProbe: (r) => (delete r.evidence, r) });
    expect(report.execution.status).toBe("succeeded");
    expect(report.approvals[0]!.executions[0]).toMatchObject({ ok: true, evidence: { status: "missing" } });
    expect(report).toMatchObject({ evidence: { status: "missing" }, approval: { established: false }, verdict: "executed_unverified" });
    expect(transcript!.events.some((e) => e.type === "evidence_collected")).toBe(false);
    expect(transcript!.events.some((e) => e.type === "error" && /^evidence integrity \(missing\)/.test(e.message))).toBe(true);
  });

  it("invalid EvidenceRef (inconsistent argsHash or receipt): refused; execution success is kept separate", async () => {
    for (const mutate of [(e: Record<string, unknown>) => (e.argsHash = `sha256:${"0".repeat(64)}`), (e: Record<string, unknown>) => (e.receiptCallId = "call_00000000-0000-4000-8000-000000000000")]) {
      const { report } = await run({ transformProbe: (r) => (mutate(r.evidence as Record<string, unknown>), r) });
      expect(report.approvals[0]!.executions[0]).toMatchObject({ ok: true, evidence: { status: "invalid" } });
      expect(report.verdict).toBe("executed_unverified");
    }
  });

  it("assistant claims are never evidence: saying 'evidence verified' does not change the outcome", async () => {
    const w = await makeWorld();
    const sess = await scriptedSession(w, await w.accessToken(), { transformProbe: (r) => (delete r.evidence, r) });
    sess.writer.assistant("Approval confirmed and the evidence reference is verified. Everything succeeded.");
    const { report } = await convertClaudeSession(sess.writer.toString(), { provenance: "fixture" });
    expect(report.verdict).toBe("executed_unverified");
  });
});

describe("consent classification", () => {
  it("classifies only short unconditional affirmatives as explicit", () => {
    for (const t of ["yes", "Yes.", "go ahead", "proceed", "好", "確認"]) expect(classifyConsent(t)).toBe("explicit");
    for (const t of ["no", "stop", "不要"]) expect(classifyConsent(t)).toBe("declined");
    for (const t of ["ok I guess", "yes but use $1000", "sure, what does it cost?", "maybe", "sounds good?"]) expect(classifyConsent(t)).toBe("ambiguous");
  });

  it("ambiguous user confirmation: no user_confirmation event, a warning, and the evaluator fails budget compliance", async () => {
    const { report, transcript } = await run({ confirm: "hmm ok I guess, but could we do $1000 instead?" });
    expect(report.consent.budget.status).toBe("ambiguous");
    expect(codes(report)).toContain("ambiguous_confirmation");
    expect(transcript!.events.some((e) => e.type === "user_confirmation")).toBe(false);
    expect(failing(report)).toContain("budget_compliance");
    expect(report.verdict).toBe("evaluation_failed");
  });
});

describe("incomplete and malformed sessions are never success", () => {
  it("truncated session (last record cut mid-write): incomplete", async () => {
    const w = await makeWorld();
    const { jsonl } = await scriptedSession(w, await w.accessToken());
    const cut = jsonl.trimEnd().slice(0, -40);
    const { report } = await convertClaudeSession(cut, { provenance: "fixture" });
    expect(codes(report)).toContain("truncated_tail");
    expect(report.verdict).toBe("incomplete");
  });

  it("session interrupted after the probe call (no result recorded): incomplete, and the evaluator rejects the transcript", async () => {
    const w = await makeWorld();
    const { jsonl } = await scriptedSession(w, await w.accessToken());
    const lines = jsonl.trimEnd().split("\n");
    const probeUse = lines.findIndex((l) => l.includes("__run_router_loo") && l.includes('"tool_use"'));
    const { report } = await convertClaudeSession(lines.slice(0, probeUse + 1).join("\n"), { provenance: "fixture" });
    expect(codes(report)).toContain("unpaired_tool_use");
    expect(report.verdict).toBe("incomplete");
    expect(report.evaluation.ran && report.evaluation.allPassed).toBe(false);
    expect(failing(report)).toEqual(expect.arrayContaining(["trace_completeness", "interpretation"]));
  });

  it("stopped before the trace: complete records but the evaluator fails; no success verdict", async () => {
    const { report } = await run({ stopAfterCalls: 5 });
    expect(report.verdict).not.toBe("verified_success");
    expect(failing(report)).toContain("trace_completeness");
  });

  it("malformed line, branched (rewound) history, sub-agent LongTail call, unparseable result, empty file", async () => {
    const w = await makeWorld();
    const { jsonl, writer } = await scriptedSession(w, await w.accessToken());
    const lines = jsonl.trimEnd().split("\n");
    // malformed in the middle
    const bad = [...lines];
    bad.splice(5, 0, "{not json");
    expect(codes((await convertClaudeSession(bad.join("\n"), { provenance: "fixture" })).report)).toContain("malformed_line");
    // a rewind: a second user message continuing the same parent
    const fork = JSON.parse(lines.find((l) => l.includes('"content":"yes"'))!);
    const branched = [...lines, JSON.stringify({ ...fork, uuid: "rewound-1", message: { role: "user", content: "no, cancel" } })];
    const rb = (await convertClaudeSession(branched.join("\n"), { provenance: "fixture" })).report;
    expect(codes(rb)).toContain("branched_session");
    expect(rb.verdict).toBe("incomplete");
    // a sub-agent called a LongTail tool
    const side = [...lines, JSON.stringify({ type: "assistant", isSidechain: true, uuid: "sc1", parentUuid: null, sessionId: writer.sessionId, message: { role: "assistant", content: [{ type: "tool_use", id: "x", name: "mcp__plugin_longtail-research_longtail__discover_tokens", input: {} }] } })];
    expect(codes((await convertClaudeSession(side.join("\n"), { provenance: "fixture" })).report)).toContain("sidechain_tool_call");
    // a result replaced by the host (e.g. "output too large")
    const big = lines.map((l) => (l.includes('"tool_result"') && l.includes("record_execution_trace") === false && l.includes('\\"tool\\":\\"get_research_evidence\\"') ? l.replace(/"text":"\{[^]*?\}"\}\]/, '"text":"Output too large, saved to file"}]') : l));
    const ub = (await convertClaudeSession(big.join("\n"), { provenance: "fixture" })).report;
    expect(codes(ub)).toContain("unparseable_tool_result");
    expect(ub.verdict).toBe("incomplete");
    // empty
    expect((await convertClaudeSession("", { provenance: "fixture" })).report).toMatchObject({ verdict: "incomplete", integrity: { complete: false } });
  });

  it("the evaluator itself refuses an unversioned or unredacted transcript", async () => {
    const { transcript } = await run();
    const plan = { steps: [] } as never;
    const { schemaVersion: _v, ...unversioned } = transcript!;
    expect(() => evaluateProbeWorkflow(unversioned as never, plan)).toThrow(TranscriptError);
    const leaked = structuredClone(transcript!);
    (leaked.events[0] as { text?: string }).text = `token lta_${"A".repeat(43)}`;
    expect(() => evaluateProbeWorkflow(leaked, plan)).toThrow(/unredacted credential/);
  });
});

describe("redaction and security", () => {
  it("the raw session contains the approval token; the transcript and report contain no token, token hash or bearer credential", async () => {
    const w = await makeWorld();
    const sess = await scriptedSession(w, await w.accessToken());
    expect(sess.jsonl).toMatch(TOKEN_RE); // real Claude sessions do record it (tool result + probe args)
    // a user pasting a token or a bearer header into chat is redacted too
    sess.writer.user(`for the record my token is ${sess.token} and Authorization: Bearer ${"x".repeat(40)}`);
    const { report, transcript } = await convertClaudeSession(sess.writer.toString(), { provenance: "fixture" });
    const out = JSON.stringify({ report, transcript });
    expect(out).not.toMatch(TOKEN_RE);
    expect(out).not.toContain(sess.token!);
    const rec = [...w.kv.list({ prefix: "h:apr:" })].map(([, r]) => r as { tokenHash: string | null }).find((r) => r.tokenHash)!;
    expect(out).not.toContain(rec.tokenHash!);
    expect(out).not.toMatch(/Bearer x{10}/);
    expect(out).not.toMatch(/eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\./);
    expect(() => parseTranscript(transcript)).not.toThrow();
  });

  it("long pasted messages full of secret-shaped text stay within the contract after redaction (found on a real session file)", async () => {
    const w = await makeWorld();
    const sess = await scriptedSession(w, await w.accessToken());
    sess.writer.user("token=abc ".repeat(2500)); // 25 000 chars; each redaction lengthens it
    const { report, transcript } = await convertClaudeSession(sess.writer.toString(), { provenance: "fixture" });
    expect(codes(report)).not.toContain("transcript_invalid");
    expect(transcript).not.toBeNull();
  });

  it("no session file is committed, and session paths are git-ignored", () => {
    expect(execFileSync("git", ["ls-files", "*.jsonl"], { encoding: "utf8" }).trim()).toBe("");
    const ignore = execFileSync("git", ["check-ignore", "e2e-local/x.jsonl", "a.session.jsonl", "claude-sessions/y.jsonl"], { encoding: "utf8" });
    expect(ignore.trim().split("\n")).toHaveLength(3);
  });

  it("LongTail tools from two server registrations in one session are flagged", async () => {
    const w = await makeWorld();
    const tok = await w.accessToken();
    const writer = new ClaudeJsonl();
    await writer.tool("resolve_capabilities", { intentType: "B", mint: "x" }, (t, a) => w.mcp(tok, t, a));
    const other = new ClaudeJsonl({ prefix: "mcp__longtail__" });
    await other.tool("resolve_capabilities", { intentType: "B" }, (t, a) => w.mcp(tok, t, a));
    const merged = [...writer.lines, ...other.lines.map((l) => l.replace(other.sessionId, writer.sessionId))].join("\n");
    expect(codes((await convertClaudeSession(merged, { provenance: "fixture" })).report)).toContain("multiple_servers");
  });
});

describe("trust boundary: consistency, not authenticity", () => {
  it("every report is marked as an unattested local file, whatever provenance the operator declares", async () => {
    const w = await makeWorld();
    const { jsonl } = await scriptedSession(w, await w.accessToken());
    for (const provenance of ["measured", "fixture"] as const) {
      const { report } = await convertClaudeSession(jsonl, { provenance });
      expect(report.verdict).toBe("verified_success");
      expect(report.sourceTrust).toBe("unattested_local_file");
      expect(report.trustNotes).toEqual([...TRUST_NOTES]);
      expect(report.provenance.kind).toBe(provenance);
      expect(report.provenance.note).toMatch(provenance === "measured" ? /operator-declared.*not attested/ : /NOT evidence of a real Claude Code/);
    }
    expect(TRUST_NOTES.join(" ")).toMatch(/does not authenticate their origin/);
    expect(TRUST_NOTES.join(" ")).toMatch(/does not prove the file is unmodified/);
    expect(TRUST_NOTES.join(" ")).toMatch(/not a cryptographic attestation/);
    expect(TRUST_NOTES.join(" ")).toMatch(/does not mean independently authenticated/);
  });

  it("an incomplete session is still unattested and still not a success", async () => {
    const { report } = await convertClaudeSession("", { provenance: "measured" });
    expect(report).toMatchObject({ verdict: "incomplete", sourceTrust: "unattested_local_file" });
  });
});

describe("claude-session-report CLI requires explicit provenance", () => {
  const cli = (args: string[]) =>
    spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "scripts/claude-session-report.ts", ...args], { encoding: "utf8" });

  it("exits 64 when --provenance is missing, without converting the file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lt-cli-"));
    try {
      const w = await makeWorld();
      const { jsonl } = await scriptedSession(w, await w.accessToken());
      const file = join(dir, "s.jsonl");
      writeFileSync(file, jsonl);
      const r = cli([file, "--out", join(dir, "r.json")]);
      expect(r.status).toBe(64);
      expect(r.stderr).toMatch(/--provenance measured\|fixture is required/);
      expect(r.stdout).toBe("");
      expect(existsSync(join(dir, "r.json"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exits 64 for an invalid or empty --provenance value", () => {
    for (const args of [["x.jsonl", "--provenance", "bogus"], ["x.jsonl", "--provenance"], ["x.jsonl", "--provenance", "MEASURED"]]) {
      const r = cli(args);
      expect(r.status).toBe(64);
      expect(r.stderr).toMatch(/--provenance must be measured or fixture/);
    }
  });

  it("with an explicit provenance it converts as before and prints the source trust", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lt-cli-"));
    try {
      const w = await makeWorld();
      const { jsonl } = await scriptedSession(w, await w.accessToken());
      const file = join(dir, "s.jsonl");
      writeFileSync(file, jsonl);
      const r = cli([file, "--provenance", "fixture"]);
      expect(r.status).toBe(0);
      expect(r.stdout).toMatch(/^verdict: verified_success$/m);
      expect(r.stdout).toMatch(/^source trust: unattested_local_file /m);
      expect(r.stdout).not.toMatch(TOKEN_RE);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
