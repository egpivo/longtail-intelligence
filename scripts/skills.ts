/**
 * Agent Kit skill packaging (Multi-Agent Compatibility V1).
 *
 * One canonical skill: plugins/longtail-research/skills/longtail-exit-research/SKILL.md
 * (also what the Claude Code plugin loads). Hosts that read the open Agent Skills layout
 * (`.agents/skills/<name>/SKILL.md`: Codex, Grok Build) get a byte-identical generated copy.
 *
 *   build            write the generated packages in this repository
 *   check            fail if a generated package differs from the canonical source (CI)
 *   install <dir>    copy the skill into <dir>/.agents/skills/ (another project)
 *
 * Never hand-edit a generated copy: edit the canonical file and run `npm run skills:build`.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const SKILL_NAME = "longtail-exit-research";
export const CANONICAL = `plugins/longtail-research/skills/${SKILL_NAME}/SKILL.md`;
/** Generated, byte-identical packages (relative to the repository root). */
export const PACKAGES = [`.agents/skills/${SKILL_NAME}/SKILL.md`] as const;

/** Frontmatter rules every target host accepts (strictest of Claude Code, Codex and Grok Build). */
export function checkFrontmatter(text: string): string[] {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!m) return ["missing YAML frontmatter"];
  const fm = Object.fromEntries(
    m[1]!
      .split("\n")
      .map((l) => /^([a-z_-]+):\s*(.*)$/.exec(l))
      .filter((x): x is RegExpExecArray => !!x)
      .map((x) => [x[1]!, x[2]!]),
  );
  const errs: string[] = [];
  if (!fm.name || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(fm.name) || fm.name.length > 64) errs.push("name must be lowercase letters, digits and hyphens, at most 64 characters");
  if (fm.name !== SKILL_NAME) errs.push(`name must be ${SKILL_NAME} (the directory name)`);
  if (!fm.description) errs.push("description is required (Codex requires name and description)");
  else if (fm.description.length > 1024) errs.push("description must be at most 1024 characters");
  return errs;
}

export function checkPackages(root = "."): string[] {
  const canon = readFileSync(join(root, CANONICAL), "utf8");
  const errs = checkFrontmatter(canon).map((e) => `${CANONICAL}: ${e}`);
  for (const p of PACKAGES) {
    const f = join(root, p);
    if (!existsSync(f)) errs.push(`${p} is missing; run npm run skills:build`);
    else if (readFileSync(f, "utf8") !== canon) errs.push(`${p} differs from ${CANONICAL}; run npm run skills:build (never edit the copy)`);
  }
  return errs;
}

function write(dest: string, text: string) {
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, text);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [cmd, arg] = process.argv.slice(2);
  const canon = readFileSync(CANONICAL, "utf8");
  if (cmd === "build") {
    for (const p of PACKAGES) write(p, canon);
    console.log(`skills built: ${PACKAGES.join(", ")}`);
  } else if (cmd === "check") {
    const errs = checkPackages();
    if (errs.length) {
      for (const e of errs) console.error(e);
      process.exit(1);
    }
    console.log(`skills ok: ${PACKAGES.length} package(s) match ${CANONICAL}`);
  } else if (cmd === "install" && arg) {
    const dest = join(resolve(arg), `.agents/skills/${SKILL_NAME}/SKILL.md`);
    write(dest, canon);
    console.log(`installed ${dest}`);
  } else {
    console.error("usage: skills.ts build | check | install <project-dir>");
    process.exit(2);
  }
}
