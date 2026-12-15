/**
 * Host-side, offline validation of agent adapter configs (Multi-Agent Compatibility V1).
 *
 *   check-codex   load adapters/codex/config.toml.example with the real `codex` CLI in an
 *                 isolated CODEX_HOME (`codex mcp list --json`). Codex parses it with strict
 *                 enums and reports the transport.
 *   check-grok    load adapters/grok-build/config.toml.example with the real `grok` CLI
 *                 (GROK_BIN or PATH) in an isolated GROK_HOME and a temporary trusted project
 *                 that also holds the generated .agents/skills package. Grok parses leniently
 *                 (unknown or misspelled keys are ignored, a wrong type drops the server), so
 *                 the parsed result is compared exactly: oauth clientId/callbackPort/scopes,
 *                 3 permission rules loaded and none skipped, and the skill discovered.
 *
 * No login and no request to LongTail. A host CLI that is absent is skipped (exit 0) unless
 * --require is given. Never touches the user's ~/.codex or ~/.grok.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const ENDPOINT = "https://longtail-exit-radar.proofmeter.workers.dev/mcp";
const SKILL = ".agents/skills/longtail-exit-research/SKILL.md";

function has(bin: string): boolean {
  try {
    execFileSync(bin, ["--version"], { stdio: "ignore", timeout: 30_000 });
    return true;
  } catch {
    return false;
  }
}
function fail(msg: string): never {
  console.error(msg);
  process.exit(1);
}

function checkCodex(): void {
  const home = mkdtempSync(join(tmpdir(), "codex-home-"));
  try {
    copyFileSync("adapters/codex/config.toml.example", join(home, "config.toml"));
    const out = execFileSync("codex", ["mcp", "list", "--json"], { env: { ...process.env, CODEX_HOME: home }, encoding: "utf8", timeout: 30_000 });
    const lt = (JSON.parse(out) as { name: string; enabled: boolean; transport: { type: string; url?: string }; auth_status?: string }[]).find((s) => s.name === "longtail");
    if (!lt || !lt.enabled || lt.transport.type !== "streamable_http" || lt.transport.url !== ENDPOINT) fail(`unexpected codex view of the longtail server: ${JSON.stringify(lt)}`);
    console.log(`codex ok: longtail ${lt.transport.type} ${lt.transport.url} (auth_status ${lt.auth_status ?? "n/a"})`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

function checkGrok(bin: string): void {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "grok-check-")));
  const home = join(root, "home");
  const proj = join(root, "proj");
  try {
    mkdirSync(home);
    mkdirSync(join(proj, ".grok"), { recursive: true });
    mkdirSync(join(proj, ".agents/skills/longtail-exit-research"), { recursive: true });
    copyFileSync("adapters/grok-build/config.toml.example", join(proj, ".grok/config.toml"));
    copyFileSync(SKILL, join(proj, SKILL));
    execFileSync("git", ["init", "-q"], { cwd: proj });
    // Isolated trust store: project config and skills load only in trusted folders.
    writeFileSync(join(home, "trusted_folders.toml"), `[folders."${proj}"]\ntrusted = true\n`);
    const run = (args: string[]) => execFileSync(bin, args, { cwd: proj, env: { ...process.env, GROK_HOME: home }, encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] });

    const servers = JSON.parse(run(["mcp", "list", "--json"])) as { name: string; url?: string; enabled?: boolean; scope?: string; oauth?: { clientId?: string; callbackPort?: number; scopes?: string[] } }[];
    const lt = servers.find((s) => s.name === "longtail");
    if (!lt) fail("grok dropped the longtail server (a value of the wrong type drops it silently)");
    const o = lt.oauth ?? {};
    const want = { url: ENDPOINT, enabled: true, scope: "project", clientId: "OWNER_APPROVED_GROK_CLIENT_ID", callbackPort: 8767, scopes: "longtail.read,longtail.routing_probe" };
    const got = { url: lt.url, enabled: lt.enabled, scope: lt.scope, clientId: o.clientId, callbackPort: o.callbackPort, scopes: (o.scopes ?? []).join(",") };
    if (JSON.stringify(got) !== JSON.stringify(want)) fail(`unexpected grok view of the longtail server: ${JSON.stringify(got)} (want ${JSON.stringify(want)})`);

    const insp = JSON.parse(run(["inspect", "--json"])) as { grokVersion?: string; projectTrusted: boolean; permissions: { loaded: number; skipped: unknown[] }; skills: { name: string; source: { type: string; path?: string } }[] };
    if (!insp.projectTrusted) fail("temporary project not trusted; project config would not apply");
    if (insp.permissions.loaded !== 3 || insp.permissions.skipped.length) fail(`grok permission rules: loaded ${insp.permissions.loaded}, skipped ${JSON.stringify(insp.permissions.skipped)} (want 3, none)`);
    const sk = insp.skills.find((s) => s.name === "longtail-exit-research" && s.source.type === "project");
    if (!sk?.source.path?.endsWith(SKILL)) fail(`grok did not discover ${SKILL} as a project skill`);
    console.log(`grok ok (${insp.grokVersion ?? "unknown version"}): longtail ${lt.url}, oauth callbackPort ${o.callbackPort}, 3 ask rules, skill from ${SKILL}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [cmd, flag] = process.argv.slice(2);
  const bin = cmd === "check-codex" ? "codex" : cmd === "check-grok" ? (process.env.GROK_BIN ?? "grok") : null;
  if (!bin) {
    console.error("usage: agent-adapters.ts check-codex|check-grok [--require]");
    process.exit(2);
  }
  if (!has(bin)) {
    console.log(`${bin} CLI not found: host validation skipped`);
    process.exit(flag === "--require" ? 1 : 0);
  }
  if (cmd === "check-codex") checkCodex();
  else checkGrok(bin);
}
