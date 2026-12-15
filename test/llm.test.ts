import { describe, expect, it } from "vitest";
import { MiniMaxClient, stripThink } from "../src/agent/llm.ts";
import { UntrustedHostError } from "../src/sources/hosts.ts";
import type { FetchLike } from "../src/sources/transport.ts";

const KEY = "mm-test-secret-0123456789";

function rec(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl: FetchLike = async (url, init) => (calls.push({ url, init }), new Response(JSON.stringify(body), { status }));
  return { calls, fetchImpl };
}
const ok = (message: any, finish = "stop") => ({ model: "MiniMax-M4", choices: [{ index: 0, finish_reason: finish, message }], usage: { prompt_tokens: 5, completion_tokens: 2 }, base_resp: { status_code: 0, status_msg: "" } });

describe("MiniMaxClient", () => {
  it("sends the key only as a Bearer header to the allowlisted host, with redirect: error", async () => {
    const { calls, fetchImpl } = rec(200, ok({ role: "assistant", content: "<think>x</think>ok" }));
    const r = await new MiniMaxClient({ apiKey: KEY, fetchImpl }).chat({ messages: [{ role: "user", content: "hi" }] });
    expect(calls[0]!.url).toBe("https://api.minimaxi.com/v1/chat/completions");
    expect(calls[0]!.url).not.toContain(KEY);
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
    expect(calls[0]!.init.redirect).toBe("error");
    expect(r.content).toBe("ok");
  });

  it("rejects non-allowlisted base URLs", () => {
    for (const u of ["https://api.minimax.io/v1", "https://api.minimaxi.com.evil.io/v1", "http://api.minimaxi.com/v1"]) {
      expect(() => new MiniMaxClient({ apiKey: KEY, baseUrl: u })).toThrow(UntrustedHostError);
    }
  });

  it("returns tool calls and keeps the raw assistant message for the next turn", async () => {
    const tc = [{ id: "c1", type: "function", function: { name: "get_token_report", arguments: "{\"mint\":\"M\"}" } }];
    const { calls, fetchImpl } = rec(200, ok({ role: "assistant", content: "<think>plan</think>", tool_calls: tc }, "tool_calls"));
    const r = await new MiniMaxClient({ apiKey: KEY, fetchImpl }).chat({
      messages: [{ role: "user", content: "q" }],
      tools: [{ type: "function", function: { name: "get_token_report", description: "d", parameters: { type: "object" } } }],
    });
    expect(JSON.parse(String(calls[0]!.init.body)).tool_choice).toBe("auto");
    expect(r.toolCalls).toEqual(tc);
    expect(r.content).toBeNull();
    expect(r.raw).toEqual({ role: "assistant", content: "<think>plan</think>", tool_calls: tc });
  });

  it("surfaces HTTP-200 business errors and never leaks the key in errors", async () => {
    const { fetchImpl } = rec(200, { base_resp: { status_code: 1004, status_msg: "auth failed" } });
    await expect(new MiniMaxClient({ apiKey: KEY, fetchImpl }).chat({ messages: [] })).rejects.toThrow(/1004/);
    const bad = rec(401, { error: `invalid key ${KEY}` });
    const e = await new MiniMaxClient({ apiKey: KEY, fetchImpl: bad.fetchImpl }).chat({ messages: [] }).catch((x) => x);
    expect(JSON.stringify({ m: e.message, b: e.bodySnippet })).not.toContain(KEY);
  });

  it("redacts the key from base_resp.status_msg, including near the truncation boundary", async () => {
    for (const status_msg of [`invalid api key: ${KEY}`, `${"x".repeat(190)}${KEY} tail`, `${KEY}${KEY}`]) {
      const { fetchImpl } = rec(200, { base_resp: { status_code: 2049, status_msg } });
      const e: Error = await new MiniMaxClient({ apiKey: KEY, fetchImpl }).chat({ messages: [] }).catch((x) => x);
      expect(e).toBeInstanceOf(Error);
      expect(e.message).toMatch(/minimax error 2049/);
      expect(e.message).not.toContain(KEY);
      expect(e.message).not.toContain(KEY.slice(0, 10));
      expect(String(e.stack)).not.toContain(KEY);
    }
  });

  it("stripThink removes reasoning blocks", () => {
    expect(stripThink("<think>a\nb</think>\n answer")).toBe("answer");
    expect(stripThink("<think>only</think>")).toBeNull();
  });
});
