/**
 * CORDIS capability manifest (Stage 0, D29). One manifest per MCP tool (Owner-reviewed, D30), in
 * capabilities/*.json. The manifest is data: it describes a capability that already
 * exists in this repository. Manifest ids (e.g. "longtail.run_router_loo") are not OAuth
 * scopes; `permissions.scopes` references the existing scopes in src/mcp/capability.ts.
 *
 * Validation is pure and synchronous so it can run in CI, in tests and in the registry
 * build script. Hashes are computed by the caller (async WebCrypto) and passed in.
 */
import { z } from "zod";
import { CAPABILITIES, TOOL_NAMES, requiredCapability, type ToolName } from "../mcp/capability.ts";

export const MANIFEST_VERSION = "cordis.capability/v1";
export const INTENT_TYPES = ["A", "B", "C", "D"] as const;
export type IntentType = (typeof INTENT_TYPES)[number];
export const FACT_RE = /^[a-z][a-z0-9_]{1,47}$/;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const ID_RE = /^[a-z][a-z0-9]*\.[a-z][a-z0-9_]{1,63}$/;
const SHA_RE = /^sha256:[0-9a-f]{64}$/;

const JsonSchemaObject = z.record(z.string(), z.unknown());

export const ManifestSchema = z
  .object({
    manifestVersion: z.literal(MANIFEST_VERSION),
    id: z.string().regex(ID_RE),
    version: z.string().regex(SEMVER_RE),
    status: z.enum(["proposed", "active", "deprecated", "revoked"]),
    description: z.string().min(10).max(400),
    supports: z.object({ intents: z.array(z.enum(INTENT_TYPES)).min(1), facts: z.array(z.string().regex(FACT_RE)).min(1) }).strict(),
    interface: z
      .object({
        kind: z.literal("mcp_tool"),
        server: z.literal("longtail"),
        tool: z.string(),
        inputSchema: JsonSchemaObject,
        outputSchema: JsonSchemaObject,
        /** Hash over canonical { inputSchema, outputSchema }. */
        schemaHash: z.string().regex(SHA_RE),
        /** Constraints the JSON Schema cannot express (zod refinements), stated so they are not hidden. */
        notes: z.array(z.string().max(300)).max(8).default([]),
      })
      .strict(),
    runtime: z.object({ mode: z.literal("bundled"), mcpProtocol: z.array(z.string()).min(1), transport: z.array(z.enum(["streamable_http", "stdio"])).min(1) }).strict(),
    dependencies: z.array(z.object({ capability: z.string().regex(ID_RE), version: z.string() }).strict()).max(8),
    externalApis: z.array(z.object({ name: z.string().regex(/^[a-z][a-z0-9_]{1,47}$/), auth: z.enum(["operator_key", "none"]) }).strict()).max(8),
    permissions: z
      .object({
        scopes: z.array(z.string()).min(1).max(2),
        sideEffects: z.array(z.enum(["upstream_requests", "journal_write", "trace_write", "receipt_write", "limiter_event", "approval_write", "workflow_write"])).max(4),
        onChain: z.literal("none"),
      })
      .strict(),
    resources: z
      .object({
        upstreamRequests: z.enum(["none", "bounded"]),
        requestBudget: z.string().max(200),
        maxRequestsPerCall: z.number().int().min(0).nullable(),
        rateLimit: z.string().max(200),
        approval: z.enum(["none", "per_call"]),
      })
      .strict(),
    cache: z.object({ result: z.enum(["not_cached", "dedupe_window", "never_as_current", "idempotent_by_id"]), notes: z.string().max(300) }).strict(),
    provenance: z.object({ source: z.literal("git:egpivo/longtail-intelligence"), path: z.string(), reviewedBy: z.string(), reviewedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).strict(),
    compatibility: z.object({ minHost: z.record(z.string(), z.string()), conflicts: z.array(z.string()).max(8), replaces: z.array(z.string()).max(8) }).strict(),
  })
  .strict();
export type Manifest = z.infer<typeof ManifestSchema>;

/** Intent table (Owner-reviewed, D30; capabilities/intents.json): fact → capability id per intent. */
export const IntentTableSchema = z
  .object({
    tableVersion: z.literal("cordis.intents/v1"),
    intents: z.record(
      z.enum(INTENT_TYPES),
      z.object({ name: z.string(), defaultFacts: z.array(z.string().regex(FACT_RE)).min(1), facts: z.record(z.string().regex(FACT_RE), z.string().regex(ID_RE)) }).strict(),
    ),
  })
  .strict();
export type IntentTable = z.infer<typeof IntentTableSchema>;

/** Runtime contract of one tool as derived from the code (source of truth). */
export interface ToolContract {
  tool: ToolName;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  schemaHash: string;
}

export interface ValidationResult {
  ok: boolean;
  errors: string[];
}

/**
 * Validate manifests against the manifest schema, the runtime tool contracts, the scope
 * model and each other. Every exposed tool must have exactly one manifest.
 */
export function validateRegistry(rawManifests: unknown[], rawIntents: unknown, contracts: ToolContract[]): ValidationResult & { manifests: Manifest[]; intents: IntentTable | null } {
  const errors: string[] = [];
  const manifests: Manifest[] = [];
  rawManifests.forEach((raw, i) => {
    const r = ManifestSchema.safeParse(raw);
    if (!r.success) errors.push(`manifest[${i}]: ${r.error.issues.map((x) => `${x.path.join(".") || "(root)"}: ${x.message}`).join("; ")}`);
    else manifests.push(r.data);
  });
  const ids = new Set<string>();
  const byTool = new Map<string, Manifest[]>();
  for (const m of manifests) {
    if (ids.has(m.id)) errors.push(`${m.id}: duplicate id`);
    ids.add(m.id);
    if (!(TOOL_NAMES as readonly string[]).includes(m.interface.tool)) {
      errors.push(`${m.id}: unknown tool "${m.interface.tool}"`);
      continue;
    }
    byTool.set(m.interface.tool, [...(byTool.get(m.interface.tool) ?? []), m]);
    for (const s of m.permissions.scopes) if (!(CAPABILITIES as readonly string[]).includes(s)) errors.push(`${m.id}: unknown scope "${s}"`);
    const need = requiredCapability(m.interface.tool as ToolName);
    if (m.permissions.scopes.length !== 1 || m.permissions.scopes[0] !== need) errors.push(`${m.id}: scopes must be exactly ["${need}"] (the tool's required OAuth capability)`);
    const c = contracts.find((x) => x.tool === m.interface.tool);
    if (c) {
      if (m.interface.schemaHash !== c.schemaHash) errors.push(`${m.id}: schemaHash ${m.interface.schemaHash} does not match runtime ${c.schemaHash} (schema drift)`);
      if (JSON.stringify(sortDeep(m.interface.inputSchema)) !== JSON.stringify(sortDeep(c.inputSchema))) errors.push(`${m.id}: inputSchema differs from the runtime zod schema`);
      if (JSON.stringify(sortDeep(m.interface.outputSchema)) !== JSON.stringify(sortDeep(c.outputSchema))) errors.push(`${m.id}: outputSchema differs from the runtime contract`);
    }
  }
  for (const t of TOOL_NAMES) {
    const n = byTool.get(t)?.length ?? 0;
    if (n !== 1) errors.push(`tool ${t}: expected exactly 1 manifest, found ${n}`);
  }
  for (const m of manifests) for (const d of m.dependencies) if (!ids.has(d.capability)) errors.push(`${m.id}: dependency ${d.capability} is not in the registry`);

  let intents: IntentTable | null = null;
  const ir = IntentTableSchema.safeParse(rawIntents);
  if (!ir.success) errors.push(`intents: ${ir.error.issues.map((x) => `${x.path.join(".")}: ${x.message}`).join("; ")}`);
  else {
    intents = ir.data;
    for (const it of INTENT_TYPES) if (!intents.intents[it]) errors.push(`intents: missing intent ${it}`);
    for (const [it, def] of Object.entries(intents.intents)) {
      for (const f of def.defaultFacts) if (!def.facts[f]) errors.push(`intents.${it}: default fact ${f} has no mapping`);
      for (const [f, id] of Object.entries(def.facts)) {
        const m = manifests.find((x) => x.id === id);
        if (!m) errors.push(`intents.${it}.${f}: unknown capability ${id}`);
        else {
          if (!m.supports.facts.includes(f)) errors.push(`intents.${it}.${f}: ${id} does not declare fact ${f}`);
          if (!m.supports.intents.includes(it as IntentType)) errors.push(`intents.${it}.${f}: ${id} does not declare intent ${it}`);
        }
      }
    }
  }
  return { ok: errors.length === 0, errors, manifests, intents };
}

/** Deep key sort (canonical form for comparison and hashing). */
export function sortDeep(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortDeep);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortDeep((v as Record<string, unknown>)[k])]));
  return v;
}
