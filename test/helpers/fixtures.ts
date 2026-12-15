import { readFileSync } from "node:fs";
import type { FetchLike } from "../../src/sources/transport.ts";

export const fx = (name: string): any => JSON.parse(readFileSync(new URL(`../fixtures/${name}.json`, import.meta.url), "utf8"));

export const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
export const PYUSD = "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo";

/** Route fake fetch calls by a predicate on URL/init. Records calls. */
export function fakeFetch(routes: [(url: URL, init: RequestInit) => boolean, () => { status?: number; body: unknown }][]) {
  const calls: { url: URL; init: RequestInit }[] = [];
  const fetchImpl: FetchLike = async (u, init) => {
    const url = new URL(u);
    calls.push({ url, init });
    for (const [match, respond] of routes) {
      if (match(url, init)) {
        const r = respond();
        return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
      }
    }
    return new Response(JSON.stringify({ error: "no fixture" }), { status: 599 });
  };
  return { calls, fetchImpl };
}

/** Deterministic clock whose sleep advances time instead of waiting. */
export function fakeClock(start = Date.parse("2026-12-12T00:00:00Z")) {
  let t = start;
  const sleeps: number[] = [];
  return {
    now: () => new Date(t),
    sleep: async (ms: number) => {
      sleeps.push(ms);
      t += ms;
    },
    advance: (ms: number) => {
      t += ms;
    },
    sleeps,
  };
}
