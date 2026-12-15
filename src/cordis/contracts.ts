/**
 * Runtime tool contracts (Stage 0): JSON Schema derived from the zod schemas that the
 * provider actually enforces (source of truth), plus output envelopes. Used by the registry
 * build/check script and tests to detect drift between manifests and code. Not used at
 * request time.
 *
 * Output contracts: the four research tools return a typed envelope whose `data` payload is
 * opaque here (its shape is defined by provider.ts and the engines, not by this contract).
 * The two CORDIS tools have fully typed `data` (Resolution, ExecutionTrace).
 */
import { z } from "zod";
import { TOOL_NAMES, type ToolName } from "../mcp/capability.ts";
import { canonical, sha256Hex } from "../mcp/journal.ts";
import { TOOL_SCHEMAS } from "../mcp/provider.ts";
import { CALL_ID_RE, ERROR_CODES, ExecutionTraceSchema } from "../mcp/traces.ts";
import type { ToolContract } from "./manifest.ts";
import { ResolutionSchema } from "./resolver.ts";
import { ApprovalViewSchema } from "../harness/contracts.ts";
import { EvidenceRefSchema } from "../harness/evidence.ts";

const ErrorEnvelope = z.object({ ok: z.literal(false), tool: z.string(), error: z.string(), code: z.enum(ERROR_CODES), retryAfterSec: z.number().nullable().optional() }).strict();
const OPAQUE = z.unknown().describe("Opaque payload: shape defined by provider.ts and the research engines; not typed by this contract.");
const ok = (tool: ToolName, data: z.ZodType) => z.object({ ok: z.literal(true), tool: z.literal(tool), runId: z.string().nullable(), duplicateOf: z.string().optional(), data }).strict();
/** discover_tokens and run_router_loo also return the server-issued call receipt id (required for A/B traces). */
const okWithCall = (tool: ToolName, data: z.ZodType) =>
  z.object({ ok: z.literal(true), tool: z.literal(tool), runId: z.string(), duplicateOf: z.string().optional(), callId: z.string().regex(CALL_ID_RE).describe("Server-issued receipt of this call; pass it as step s1 callId to record_execution_trace."), data }).strict();

export const TOOL_OUTPUT_SCHEMAS: Record<ToolName, z.ZodType> = {
  discover_tokens: z.union([okWithCall("discover_tokens", OPAQUE), ErrorEnvelope]),
  inspect_route_composition: z.union([ok("inspect_route_composition", OPAQUE), ErrorEnvelope]),
  get_research_evidence: z.union([ok("get_research_evidence", OPAQUE), ErrorEnvelope]),
  get_research_report: z.union([ok("get_research_report", OPAQUE.describe("longtail.research-report/v1 payload (src/mcpApps/reportPayload.ts); also returned as MCP structuredContent.")), ErrorEnvelope]),
  run_router_loo: z.union([
    okWithCall("run_router_loo", OPAQUE)
      .extend({ evidence: EvidenceRefSchema.optional().describe("Remote approval-gated calls only (D32): the authoritative longtail.evidence/v1 reference created by the server. Record it as is; never rebuild it.") })
      .strict(),
    ErrorEnvelope,
  ]),
  resolve_capabilities: z.union([ok("resolve_capabilities", ResolutionSchema), ErrorEnvelope]),
  record_execution_trace: z.union([ok("record_execution_trace", ExecutionTraceSchema), ErrorEnvelope]),
  request_approval: z.union([ok("request_approval", ApprovalViewSchema), ErrorEnvelope]),
  get_approval_status: z.union([ok("get_approval_status", ApprovalViewSchema), ErrorEnvelope]),
};

const strip = (s: Record<string, unknown>) => {
  const { $schema: _drop, ...rest } = s;
  return rest;
};

export async function toolContracts(): Promise<ToolContract[]> {
  const out: ToolContract[] = [];
  for (const tool of TOOL_NAMES) {
    const inputSchema = strip(z.toJSONSchema(TOOL_SCHEMAS[tool], { io: "input" }) as Record<string, unknown>);
    const outputSchema = strip(z.toJSONSchema(TOOL_OUTPUT_SCHEMAS[tool], { io: "output" }) as Record<string, unknown>);
    out.push({ tool, inputSchema, outputSchema, schemaHash: `sha256:${await sha256Hex(canonical({ inputSchema, outputSchema }))}` });
  }
  return out;
}
