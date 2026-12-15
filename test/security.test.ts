import { describe, expect, it } from "vitest";
import { assertTrustedUrl, resolveBaseUrl, UntrustedHostError } from "../src/sources/hosts.ts";
import { transportRequest, type FetchLike } from "../src/sources/transport.ts";

const SECRET = "test-secret-value-1234567890";

function recordingFetch(status = 200, body: unknown = { ok: true }) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status });
  };
  return { calls, fetchImpl };
}

describe("host allowlist", () => {
  it.each([
    ["coingecko", "https://evil.example.com/api/v3"],
    ["coingecko", "https://pro-api.coingecko.com.evil.com/api/v3"],
    ["coingecko", "http://pro-api.coingecko.com/api/v3"],
    ["coingecko", "https://user:pw@pro-api.coingecko.com/api/v3"],
    ["coingecko", "https://pro-api.coingecko.com:8443/api/v3"],
    ["coingecko", "https://api.coingecko.com/api/v3"],
    ["jupiter", "https://lite-api.jup.ag/swap/v1/quote"],
    ["jupiter", "https://api.jup.ag.attacker.io/swap/v2/order"],
    ["jupiter", "not a url"],
  ] as const)("rejects %s -> %s", (source, url) => {
    expect(() => assertTrustedUrl(source, url)).toThrow(UntrustedHostError);
  });

  it("accepts the approved hosts", () => {
    expect(assertTrustedUrl("coingecko", "https://pro-api.coingecko.com/api/v3/ping").hostname).toBe("pro-api.coingecko.com");
    expect(assertTrustedUrl("jupiter", "https://api.jup.ag/swap/v2/order").hostname).toBe("api.jup.ag");
  });

  it("rejects an untrusted base-URL override", () => {
    expect(() => resolveBaseUrl("coingecko", "https://evil.example.com", "https://pro-api.coingecko.com/api/v3")).toThrow(UntrustedHostError);
    expect(resolveBaseUrl("coingecko", undefined, "https://pro-api.coingecko.com/api/v3/")).toBe("https://pro-api.coingecko.com/api/v3");
  });
});

describe("transport credential handling", () => {
  it("never calls fetch for an untrusted host", async () => {
    const { calls, fetchImpl } = recordingFetch();
    await expect(
      transportRequest({ method: "GET", url: "https://evil.example.com/x" }, { source: "jupiter", credential: SECRET, fetchImpl }),
    ).rejects.toThrow(UntrustedHostError);
    expect(calls).toHaveLength(0);
  });

  it("sends the key only as the source header, with redirect: error", async () => {
    const { calls, fetchImpl } = recordingFetch();
    const res = await transportRequest(
      { method: "GET", url: "https://api.jup.ag/swap/v2/order", query: { amount: "1" } },
      { source: "jupiter", credential: SECRET, fetchImpl },
    );
    const call = calls[0]!;
    expect(call.url).not.toContain(SECRET);
    expect((call.init.headers as Record<string, string>)["x-api-key"]).toBe(SECRET);
    expect(call.init.redirect).toBe("error");
    expect(JSON.stringify(res.provenance)).not.toContain(SECRET);
  });

  it("uses the CoinGecko pro header", async () => {
    const { calls, fetchImpl } = recordingFetch();
    await transportRequest({ method: "GET", url: "https://pro-api.coingecko.com/api/v3/ping" }, { source: "coingecko", credential: SECRET, fetchImpl });
    expect((calls[0]!.init.headers as Record<string, string>)["x-cg-pro-api-key"]).toBe(SECRET);
  });

  it("refuses a key placed in the query string", async () => {
    const { calls, fetchImpl } = recordingFetch();
    await expect(
      transportRequest(
        { method: "GET", url: "https://api.jup.ag/swap/v2/order", query: { k: SECRET } },
        { source: "jupiter", credential: SECRET, fetchImpl },
      ),
    ).rejects.toThrow(/inside a URL/);
    expect(calls).toHaveLength(0);
  });

  it("keeps the key out of HTTP error messages", async () => {
    const { fetchImpl } = recordingFetch(401, { error: "bad key" });
    const err = await transportRequest({ method: "GET", url: "https://api.jup.ag/swap/v2/order" }, { source: "jupiter", credential: SECRET, fetchImpl }).catch((e: Error) => e);
    expect(String(err)).toMatch(/HTTP 401/);
    expect(String(err)).not.toContain(SECRET);
  });

  it("scrubs the key from network error messages", async () => {
    const fetchImpl: FetchLike = async () => {
      throw new Error(`socket closed for ${SECRET}`);
    };
    const err = await transportRequest({ method: "GET", url: "https://api.jup.ag/swap/v2/order" }, { source: "jupiter", credential: SECRET, fetchImpl }).catch((e: Error) => e);
    expect(String(err)).not.toContain(SECRET);
  });

  it("propagates a redirect rejection instead of following it", async () => {
    const fetchImpl: FetchLike = async (_url, init) => {
      if (init.redirect === "error") throw new TypeError("redirect mode is set to error");
      return new Response("{}");
    };
    await expect(
      transportRequest({ method: "GET", url: "https://pro-api.coingecko.com/api/v3/ping" }, { source: "coingecko", credential: SECRET, fetchImpl }),
    ).rejects.toThrow(/redirect/);
  });
});
