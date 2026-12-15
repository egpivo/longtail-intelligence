/**
 * Render an exit-routing report artifact from server evidence, without recomputing anything.
 *
 *   npm run report:render -- <input.json> [--out dir]
 *
 * <input.json>: a RoutingReport (probe:routing report.json), a run_router_loo result ({ report })
 * or a get_research_evidence journal record ({ result }). Writes report.md, report.html and
 * evidence.json to --out (default: next to the input). Never reads session files or credentials.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { evidenceJson, extractRoutingReport, renderHtml, renderMarkdown } from "../web/lib/exitReport.ts";

const args = process.argv.slice(2);
const input = args.find((a) => !a.startsWith("--"));
const outIdx = args.indexOf("--out");
if (!input) {
  console.error("usage: npm run report:render -- <input.json> [--out dir]");
  process.exit(64);
}
let parsed: unknown;
try {
  parsed = JSON.parse(readFileSync(input, "utf8"));
} catch (e) {
  console.error(`cannot read JSON from ${input}: ${(e as Error).message}`);
  process.exit(66);
}
const report = extractRoutingReport(parsed);
if (!report) {
  console.error("no RoutingReport found (expected a report, { report } or { result })");
  process.exit(65);
}
const out = resolve(outIdx >= 0 && args[outIdx + 1] ? args[outIdx + 1]! : dirname(resolve(input)));
mkdirSync(out, { recursive: true });
const md = renderMarkdown(report);
writeFileSync(join(out, "report.md"), md + "\n");
writeFileSync(join(out, "report.html"), renderHtml(report));
writeFileSync(join(out, "evidence.json"), evidenceJson(report, { source: basename(input) }) + "\n");
console.log(md);
console.log(`\nwrote ${join(out, "report.md")}, report.html, evidence.json`);
