import { describe, expect, it } from "vitest";
import { SourceClient } from "../src/sources/client.ts";
import { fakeClock, fakeFetch } from "./helpers/fixtures.ts";

describe("SourceClient", () => {
  it("spaces requests by minIntervalMs", async () => {
    const clock = fakeClock();
    const { fetchImpl, calls } = fakeFetch([[() => true, () => ({ body: { ok: 1 } })]]);
    const c = new SourceClient({ source: "geckoterminal", minIntervalMs: 1000, fetchImpl, now: clock.now, sleep: clock.sleep });
    const url = "https://api.geckoterminal.com/api/v2/x";
    await Promise.all([c.request({ method: "GET", url, query: { a: "1" } }), c.request({ method: "GET", url, query: { a: "2" } }), c.request({ method: "GET", url, query: { a: "3" } })]);
    expect(calls).toHaveLength(3);
    expect(clock.sleeps).toEqual([1000, 1000]);
  });

  it("serves repeated requests from cache within TTL and marks fromCache", async () => {
    const clock = fakeClock();
    const { fetchImpl, calls } = fakeFetch([[() => true, () => ({ body: { ok: 1 } })]]);
    const c = new SourceClient({ source: "geckoterminal", cacheTtlMs: 5000, fetchImpl, now: clock.now, sleep: clock.sleep });
    const req = { method: "GET" as const, url: "https://api.geckoterminal.com/api/v2/x" };
    const a = await c.request(req);
    const b = await c.request(req);
    expect(calls).toHaveLength(1);
    expect(a.provenance.fromCache).toBe(false);
    expect(b.provenance.fromCache).toBe(true);
    clock.advance(6000);
    await c.request(req);
    expect(calls).toHaveLength(2);
  });

  it("keys POST cache entries by body", () => {
    const k1 = SourceClient.cacheKey({ method: "POST", url: "https://r", body: { params: ["a"] } });
    const k2 = SourceClient.cacheKey({ method: "POST", url: "https://r", body: { params: ["b"] } });
    expect(k1).not.toBe(k2);
  });

  it("keeps the queue alive after a failed request", async () => {
    let n = 0;
    const { fetchImpl } = fakeFetch([[() => n++ === 0, () => ({ status: 500, body: {} })], [() => true, () => ({ body: { ok: 1 } })]]);
    const c = new SourceClient({ source: "geckoterminal", fetchImpl });
    await expect(c.request({ method: "GET", url: "https://api.geckoterminal.com/a" })).rejects.toThrow(/HTTP 500/);
    await expect(c.request({ method: "GET", url: "https://api.geckoterminal.com/b" })).resolves.toBeTruthy();
  });
});
