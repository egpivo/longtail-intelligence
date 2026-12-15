import { describe, expect, it } from "vitest";
import { redactUrl, transportRequest, type FetchLike } from "../src/sources/transport.ts";

describe("typed source requests", () => {
  it("supports Solana JSON-RPC POST with a JSON body", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const fetchImpl: FetchLike = async (url, init) => {
      seen = { url, init };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: null } }));
    };
    const res = await transportRequest(
      { method: "POST", url: "https://rpc.example.com/?api-key=abc", body: { jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: ["mint"] } },
      { source: "solana_rpc", fetchImpl, now: () => new Date("2026-12-12T00:00:00Z") },
    );
    expect(seen!.init.method).toBe("POST");
    expect(JSON.parse(seen!.init.body as string).method).toBe("getAccountInfo");
    expect((seen!.init.headers as Record<string, string>)["content-type"]).toBe("application/json");
    expect(seen!.init.redirect).toBe("error");
    expect(res.provenance.requestUrl).toBe("https://rpc.example.com/<redacted>");
    expect(res.provenance.fetchedAt).toBe("2026-12-12T00:00:00.000Z");
    expect(res.provenance.bodySha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("supports GET with query parameters", async () => {
    let url = "";
    const fetchImpl: FetchLike = async (u) => {
      url = u;
      return new Response("{}");
    };
    await transportRequest({ method: "GET", url: "https://api.geckoterminal.com/api/v2/networks/solana/pools", query: { page: "2" } }, { source: "geckoterminal", fetchImpl });
    expect(new URL(url).searchParams.get("page")).toBe("2");
  });

  it("rejects non-https RPC and header credentials for RPC", async () => {
    const fetchImpl: FetchLike = async () => new Response("{}");
    await expect(transportRequest({ method: "POST", url: "http://rpc.example.com", body: {} }, { source: "solana_rpc", fetchImpl })).rejects.toThrow(/https/);
    await expect(transportRequest({ method: "POST", url: "https://rpc.example.com", body: {} }, { source: "solana_rpc", credential: "x", fetchImpl })).rejects.toThrow(/credentials/);
  });

  it("redacts key-like query params in recorded URLs", () => {
    expect(redactUrl("coingecko", new URL("https://pro-api.coingecko.com/x?x_cg_pro_api_key=s&page=1"))).toBe(
      "https://pro-api.coingecko.com/x?x_cg_pro_api_key=%3Credacted%3E&page=1",
    );
  });
});
