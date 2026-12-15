/**
 * The single authoritative policy engine of the Shared Agent Harness (D32).
 *
 * Policy is derived from the Owner-reviewed CORDIS registry (capabilities/manifests →
 * src/cordis/registry.generated.ts): a tool's required scope and its `resources.approval`.
 * POLICY_VERSION embeds the registry indexHash, so any manifest change is a new policy version
 * and approvals issued under the previous version stop being valid (fail closed).
 *
 * There is deliberately no host parameter anywhere in this module: a host (Claude Code, Codex,
 * Grok Build, a simulated adapter, …) cannot override, relax or downgrade a decision, and a host's
 * own "auto-approve" setting is invisible here. Decisions are fail-closed: an unknown tool, a
 * missing manifest, an unknown approval mode or a missing capability all deny.
 */
import { REGISTRY_INDEX, type RegistryIndex } from "../cordis/registry.ts";
import { CAPABILITIES, TOOL_NAMES, type Capability } from "../mcp/capability.ts";

export const POLICY_SCHEMA = "longtail.policy/v1" as const;

export type PolicyDecision =
  | { decision: "allow"; tool: string; policyVersion: string }
  | { decision: "require_approval"; tool: string; approval: "per_call"; policyVersion: string }
  | { decision: "deny"; tool: string; reason: string; policyVersion: string };

export interface PolicyRule {
  tool: string;
  capabilityId: string;
  scope: Capability;
  approval: "none" | "per_call";
}

export class PolicyEngine {
  readonly version: string;
  private readonly rules: ReadonlyMap<string, PolicyRule>;
  private readonly broken: string | null;

  constructor(index: RegistryIndex = REGISTRY_INDEX) {
    this.version = `${POLICY_SCHEMA}@${index.indexHash}`;
    const rules = new Map<string, PolicyRule>();
    let broken: string | null = null;
    for (const [id, { manifest: m }] of Object.entries(index.capabilities)) {
      const tool = m.interface.tool;
      const scope = m.permissions.scopes[0];
      const approval = m.resources.approval as string;
      if (rules.has(tool)) broken = `duplicate policy for ${tool}`;
      if (!scope || m.permissions.scopes.length !== 1 || !(CAPABILITIES as readonly string[]).includes(scope)) broken = `invalid scope for ${tool}`;
      if (approval !== "none" && approval !== "per_call") broken = `unknown approval mode for ${tool}`;
      rules.set(tool, { tool, capabilityId: id, scope: scope as Capability, approval: approval as PolicyRule["approval"] });
    }
    this.rules = rules;
    this.broken = broken;
  }

  rule(tool: string): PolicyRule | null {
    return this.rules.get(tool) ?? null;
  }

  /**
   * Evaluate one call. `expectedVersion` (e.g. the version an approval was issued under) must
   * equal the current version or the call is denied.
   */
  evaluate(tool: string, capabilities: readonly string[], expectedVersion?: string): PolicyDecision {
    const v = this.version;
    const deny = (reason: string): PolicyDecision => ({ decision: "deny", tool, reason, policyVersion: v });
    if (this.broken) return deny(`policy unavailable: ${this.broken}`);
    if (expectedVersion !== undefined && expectedVersion !== v) return deny(`policy version mismatch (approved under ${expectedVersion}, current ${v})`);
    if (!(TOOL_NAMES as readonly string[]).includes(tool)) return deny(`unknown tool "${tool}"`);
    const r = this.rules.get(tool);
    if (!r) return deny(`no policy for tool "${tool}"`);
    if (!capabilities.every((c) => (CAPABILITIES as readonly string[]).includes(c))) return deny("invalid capability");
    if (!capabilities.includes(r.scope)) return deny(`tool "${tool}" requires capability ${r.scope}`);
    if (r.approval === "per_call") return { decision: "require_approval", tool, approval: "per_call", policyVersion: v };
    return { decision: "allow", tool, policyVersion: v };
  }
}

export const POLICY = new PolicyEngine();
