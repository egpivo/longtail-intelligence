/**
 * Read-only CORDIS registry index (Stage 0). The index is compiled from the
 * manifests (Owner review pending) in capabilities/ by scripts/registry.ts into registry.generated.ts, so the
 * Worker needs no filesystem access. Only these local manifests are admissible: there is no
 * external discovery or network lookup.
 */
import type { IntentTable, IntentType, Manifest } from "./manifest.ts";
import { REGISTRY_INDEX as GENERATED } from "./registry.generated.ts";

export interface RegistryEntry {
  manifest: Manifest;
  manifestHash: string;
}

export interface RegistryIndex {
  indexVersion: "cordis.index/v1";
  indexHash: string;
  capabilities: Record<string, RegistryEntry>;
  intents: IntentTable;
  byIntent: Record<string, string[]>;
  byFact: Record<string, string[]>;
}

export const REGISTRY_INDEX: RegistryIndex = GENERATED as unknown as RegistryIndex;

export type Status = Manifest["status"];

export class Registry {
  readonly index: RegistryIndex;
  constructor(index: RegistryIndex = REGISTRY_INDEX) {
    this.index = index;
  }
  get(id: string): RegistryEntry | null {
    return Object.hasOwn(this.index.capabilities, id) ? this.index.capabilities[id]! : null;
  }
  byIntent(intent: IntentType, status?: Status[]): RegistryEntry[] {
    return this.filter(this.index.byIntent[intent] ?? [], status);
  }
  byFact(fact: string, status?: Status[]): RegistryEntry[] {
    return this.filter(Object.hasOwn(this.index.byFact, fact) ? this.index.byFact[fact]! : [], status);
  }
  byStatus(status: Status[]): RegistryEntry[] {
    return this.filter(Object.keys(this.index.capabilities), status);
  }
  private filter(ids: string[], status?: Status[]) {
    return ids.map((id) => this.index.capabilities[id]!).filter((e) => e && (!status || status.includes(e.manifest.status)));
  }
}
