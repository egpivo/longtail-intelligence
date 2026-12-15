/**
 * MCP Apps registration (Phase 1): the ui:// report resource and the tool result mapping for
 * get_research_report. Kept separate from the ResearchProvider: the provider still owns
 * capability checks, validation, limits and the journal; this module only adds the standard
 * MCP Apps metadata (`_meta.ui.resourceUri`), `structuredContent` and the text fallback.
 */
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { fmtBps, fmtRatio, fmtUsd, renderMarkdown } from "../../web/lib/exitReport.ts";
import type { ToolResult } from "../mcp/provider.ts";
import type { ResearchReportPayload } from "./reportPayload.ts";
import { REPORT_UI_HTML } from "./reportUi.generated.ts";

/** Versioned so hosts that cache UI resources pick up a new build under a new URI. */
export const REPORT_UI_URI = "ui://longtail/research-report-v1.html";
export const REPORT_TOOL = "get_research_report";

/** The view needs no network: no connect, resource or frame domains are requested. */
const UI_META = { ui: { csp: { connectDomains: [], resourceDomains: [], frameDomains: [] }, prefersBorder: true } };

export function registerReportResource(server: Pick<McpServer, "registerResource">) {
  registerAppResource(server, "LongTail research report", REPORT_UI_URI, { description: "Interactive LongTail exit research report (read-only view of get_research_report results).", mimeType: RESOURCE_MIME_TYPE }, async () => ({
    contents: [{ uri: REPORT_UI_URI, mimeType: RESOURCE_MIME_TYPE, text: REPORT_UI_HTML, _meta: UI_META }],
  }));
}

export function registerReportTool(server: Pick<McpServer, "registerTool">, cfg: { description: string; inputSchema: unknown; annotations: Record<string, boolean> }, run: (args: unknown) => Promise<ToolResult>) {
  registerAppTool(
    server,
    REPORT_TOOL,
    { title: "LongTail research report", description: cfg.description, inputSchema: cfg.inputSchema as never, annotations: cfg.annotations, _meta: { ui: { resourceUri: REPORT_UI_URI } } },
    (async (args: unknown) => reportToolResult(await run(args))) as never,
  );
}

/** structuredContent for the view; a complete text report for the model and for hosts without MCP Apps. */
export function reportToolResult(r: ToolResult): CallToolResult {
  if (!r.ok) return { isError: true, content: [{ type: "text", text: JSON.stringify(r, null, 2) }] };
  const p = r.data as ResearchReportPayload;
  return { structuredContent: p as unknown as Record<string, unknown>, content: [{ type: "text", text: reportText(p) }] };
}

/** Text fallback: the shared Markdown report plus run metadata, sample sizes and what was not measured. */
export function reportText(p: ResearchReportPayload): string {
  const measured = p.analysis.cells.filter((c) => c.n > 0 && c.medianLooBps !== null);
  return [
    `# LongTail research report · run ${p.runId}`,
    `Chain: Solana · ${p.pair.inputLabel} (${p.pair.inputMint}) → ${p.pair.outputLabel} (${p.pair.outputMint}) · status ${p.status} · requests ${p.requests.issued}/${p.requests.budget ?? "n/a"} · created ${p.createdAt}`,
    "",
    renderMarkdown(p.report, { inputSymbol: p.pair.inputSymbol ?? null, outputSymbol: p.pair.outputSymbol ?? null, unreconciled: (p.routeReconciliation ?? []).some((r) => r.status === "unreconciled") }),
    "",
    "## Measured cells (router excluded @ size)",
    ...(measured.length ? measured.map((c) => `- ${c.router} @ ${fmtUsd(c.sizeUsd)}: median LOO ${fmtBps(c.medianLooBps)} (n=${c.n}), fallback ratio ${fmtRatio(c.medianFallbackRatio)}`) : ["- none (no stable matched set)"]),
    `LOO: ${p.analysis.looDefinition} No measurable change below ${p.analysis.flatThresholdBps} bps.`,
    "",
    ...(p.evidenceCaveats?.length ? ["## Evidence caveats", ...p.evidenceCaveats.map((c) => `- ${c.kind === "hypothesis" ? "HYPOTHESIS" : "UNRECONCILED"}: ${c.text} (refs: ${c.refs.join(", ")})`), ""] : []),
    "## Not measured in this run",
    ...p.notMeasured.map((n) => `- ${n.field}: ${n.reason}`),
    "",
    `Evidence: get_research_evidence {"runId":"${p.runId}"} returns the journal record; observation refs point into its raw field.`,
  ].join("\n");
}
