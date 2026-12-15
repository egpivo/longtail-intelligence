/**
 * In-process stand-in for the RESEARCH_LIMITER Durable Object namespace.
 * LOCAL DEV AND TESTS ONLY: it runs the real ResearchRateLimiter class, one instance per
 * name, with Map-backed storage. It is never imported by src/worker.ts; production
 * uses the Durable Object binding from wrangler.jsonc and fails closed without it.
 */
import { ResearchRateLimiter, type DoNamespace, type DoState, type DoStub } from "./limiter.ts";

export interface MemoryInstance {
  obj: ResearchRateLimiter;
  data: Map<string, unknown>;
  alarm: number | null;
}

export class MemoryDoNamespace implements DoNamespace {
  readonly instances = new Map<string, MemoryInstance>();
  private readonly now: () => number;
  constructor(now: () => number = Date.now) {
    this.now = now;
  }
  idFromName(name: string): unknown {
    return name;
  }
  get(id: unknown): DoStub {
    const name = String(id);
    let inst = this.instances.get(name);
    if (!inst) {
      const data = new Map<string, unknown>();
      const rec: MemoryInstance = { obj: null as unknown as ResearchRateLimiter, data, alarm: null };
      const state: DoState = {
        storage: {
          kv: {
            get: (k) => structuredClone(data.get(k)),
            put: (k, v) => void data.set(k, structuredClone(v)),
            delete: (k) => data.delete(k),
            list: (o) => [...data.entries()].filter(([k]) => !o?.prefix || k.startsWith(o.prefix)).sort(([a], [b]) => (a < b ? -1 : 1)),
          },
          getAlarm: async () => rec.alarm,
          setAlarm: async (t) => void (rec.alarm = t),
        },
      };
      rec.obj = new ResearchRateLimiter(state, undefined, this.now);
      this.instances.set(name, rec);
      inst = rec;
    }
    const obj = inst.obj;
    return { fetch: (input, init) => obj.fetch(new Request(input, init)) };
  }
  /** Fire due alarms (tests). */
  async runAlarms(): Promise<void> {
    for (const i of this.instances.values())
      if (i.alarm !== null && i.alarm <= this.now()) {
        i.alarm = null;
        await i.obj.alarm();
      }
  }
}
