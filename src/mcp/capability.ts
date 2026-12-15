/**
 * Capability model (D27). Design follows egpivo/proofmeter's capability.ts (MIT): fail-closed
 * parsing and an explicit per-capability tool allowlist. No code copied; no payment, wallet
 * or signer concepts exist here, and no capability can sign or submit a transaction.
 */
export const CAPABILITIES = ["longtail.read", "longtail.routing_probe"] as const;
export type Capability = (typeof CAPABILITIES)[number];

export const TOOL_NAMES = ["discover_tokens", "inspect_route_composition", "get_research_evidence", "run_router_loo", "resolve_capabilities", "record_execution_trace", "request_approval", "get_approval_status", "get_research_report"] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

/**
 * Explicit allowlist. A tool not listed here is never callable.
 * D29 (Owner decision): longtail.read also authorizes the CORDIS control-plane tools.
 * resolve_capabilities is read-only. record_execution_trace writes the caller's own
 * execution metadata (no upstream request, no on-chain effect). No new OAuth scope.
 */
const ALLOWLIST: Record<Capability, readonly ToolName[]> = {
  "longtail.read": ["discover_tokens", "inspect_route_composition", "get_research_evidence", "resolve_capabilities", "record_execution_trace", "get_research_report"],
  // D32: the approval request/status tools exist only for the gated probe, so they share its scope.
  "longtail.routing_probe": ["run_router_loo", "request_approval", "get_approval_status"],
};

/** The capability a tool requires. */
export function requiredCapability(tool: ToolName): Capability {
  for (const c of CAPABILITIES) if (ALLOWLIST[c].includes(tool)) return c;
  throw new CapabilityError(`tool ${tool} has no capability`);
}

export class CapabilityError extends Error {}

/**
 * Fail closed: missing, empty, unknown or duplicated entries never grant anything; the
 * whole value is rejected. Comma-separated, e.g. "longtail.read,longtail.routing_probe".
 */
export function parseCapabilities(raw: string | undefined): Capability[] {
  if (raw === undefined || raw.trim() === "") throw new CapabilityError("no capability configured (fail closed)");
  const parts = raw.split(",").map((s) => s.trim());
  const out: Capability[] = [];
  for (const p of parts) {
    if (!(CAPABILITIES as readonly string[]).includes(p)) throw new CapabilityError(`unknown capability "${p}" (fail closed)`);
    if (out.includes(p as Capability)) throw new CapabilityError(`duplicate capability "${p}"`);
    out.push(p as Capability);
  }
  return out;
}

export function allowedTools(caps: readonly Capability[]): ToolName[] {
  return TOOL_NAMES.filter((t) => caps.includes(requiredCapability(t)));
}

export function assertAllowed(caps: readonly Capability[], tool: string): asserts tool is ToolName {
  if (!(TOOL_NAMES as readonly string[]).includes(tool)) throw new CapabilityError(`unknown tool "${tool}"`);
  if (!caps.includes(requiredCapability(tool as ToolName))) throw new CapabilityError(`tool "${tool}" requires capability ${requiredCapability(tool as ToolName)}`);
}

/** Verified caller. Local stdio: from launch config. Remote: from verified token claims only. */
export interface Principal {
  /** Stable id: "local" or the verified token `sub`. Never client-supplied. */
  id: string;
  capabilities: readonly Capability[];
  transport: "stdio" | "http";
  /**
   * D32 host identity, derived server-side only: `client:<azp>` from the verified access token
   * (remote), `local:stdio` for the local launch config. Never taken from client-supplied text.
   */
  host?: string;
  /** Public origin of this server (remote only), from the verified request URL; used to build approval links. */
  origin?: string;
}
