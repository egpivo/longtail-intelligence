import { describe, expect, it } from "vitest";
import { MintLookupError, parseMintAccount, SolanaRpc } from "../src/solana/mint.ts";
import { BONK, PYUSD, fakeFetch, fx } from "./helpers/fixtures.ts";

describe("parseMintAccount", () => {
  it("parses a classic SPL mint with disabled authorities", () => {
    const m = parseMintAccount(BONK, fx("rpc_mint_spl_bonk"));
    expect(m).toMatchObject({ program: "spl-token", decimals: 5, mintAuthority: null, freezeAuthority: null, extensions: [] });
    expect(BigInt(m.supplyRaw)).toBeGreaterThan(0n);
    expect(m.slot).toBeGreaterThan(0);
  });

  it("parses a Token-2022 mint and its extensions", () => {
    const m = parseMintAccount(PYUSD, fx("rpc_mint_token2022_pyusd"));
    expect(m.program).toBe("spl-token-2022");
    expect(m.extensions.length).toBeGreaterThan(0);
    expect(m.decimals).toBe(6);
  });

  it("rejects a non-mint account", () => {
    expect(() => parseMintAccount("x", fx("rpc_account_missing"))).toThrow(expect.objectContaining({ kind: "not_a_mint" }));
  });

  it("reports a missing account as not_found", () => {
    const err = (() => {
      try {
        parseMintAccount("x", { jsonrpc: "2.0", result: { context: { slot: 1 }, value: null } });
      } catch (e) {
        return e as MintLookupError;
      }
    })();
    expect(err?.kind).toBe("not_found");
  });

  it("surfaces JSON-RPC errors", () => {
    expect(() => parseMintAccount("x", { error: { code: -32602, message: "Invalid param" } })).toThrow(/Invalid param/);
  });
});

describe("SolanaRpc", () => {
  it("POSTs getAccountInfo jsonParsed and records the slot as rpc_observation", async () => {
    const { fetchImpl, calls } = fakeFetch([[() => true, () => ({ body: fx("rpc_mint_spl_bonk") })]]);
    const r = await new SolanaRpc({ url: "https://rpc.example.com/?api-key=secret", fetchImpl }).mintFacts(BONK);
    const body = JSON.parse(calls[0]!.init.body as string);
    expect(calls[0]!.init.method).toBe("POST");
    expect(body).toMatchObject({ method: "getAccountInfo", params: [BONK, { encoding: "jsonParsed" }] });
    expect(r.level).toBe("rpc_observation");
    expect(r.provenance[0]!.sourceTimestamp).toMatch(/^slot \d+$/);
    expect(JSON.stringify(r.provenance)).not.toContain("secret");
  });
});
