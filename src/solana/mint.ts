import { evidence } from "../evidence/build.ts";
import type { Evidence } from "../evidence/types.ts";
import { SourceClient } from "../sources/client.ts";
import type { FetchLike } from "../sources/transport.ts";

/**
 * Read-only mint facts via JSON-RPC getAccountInfo (jsonParsed).
 * Field set follows egpivo/onchain-execution-lineage src/rpc.rs AccountFacts
 * (MIT, (c) 2026 Joseph (Wen-Ting) Wang). No signing, no submission.
 */
export const SPL_TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

export interface MintFacts {
  mint: string;
  program: "spl-token" | "spl-token-2022";
  decimals: number;
  /** Raw supply in base units, as a decimal string. */
  supplyRaw: string;
  /** null means the authority is disabled (renounced), not unknown. */
  mintAuthority: string | null;
  freezeAuthority: string | null;
  /** Token-2022 extension names; [] for classic SPL mints. */
  extensions: string[];
  slot: number | null;
}

export class MintLookupError extends Error {
  readonly kind: "not_found" | "not_a_mint" | "rpc_error";
  constructor(kind: "not_found" | "not_a_mint" | "rpc_error", message: string) {
    super(message);
    this.name = "MintLookupError";
    this.kind = kind;
  }
}

/** Parse a getAccountInfo(jsonParsed) JSON-RPC response for a mint. */
export function parseMintAccount(mint: string, body: any): MintFacts {
  if (body?.error) throw new MintLookupError("rpc_error", `RPC error: ${body.error.message ?? "unknown"}`);
  const value = body?.result?.value;
  if (value === null || value === undefined) throw new MintLookupError("not_found", `No account at ${mint}`);
  const owner = value.owner;
  const parsed = value.data?.parsed;
  const program = value.data?.program;
  if (
    (owner !== SPL_TOKEN_PROGRAM && owner !== TOKEN_2022_PROGRAM) ||
    parsed?.type !== "mint" ||
    (program !== "spl-token" && program !== "spl-token-2022")
  ) {
    throw new MintLookupError("not_a_mint", `${mint} is not an SPL or Token-2022 mint account`);
  }
  const info = parsed.info ?? {};
  return {
    mint,
    program,
    decimals: Number(info.decimals),
    supplyRaw: String(info.supply),
    mintAuthority: info.mintAuthority ?? null,
    freezeAuthority: info.freezeAuthority ?? null,
    extensions: Array.isArray(info.extensions) ? info.extensions.map((e: any) => String(e?.extension ?? "unknown")) : [],
    slot: typeof body?.result?.context?.slot === "number" ? body.result.context.slot : null,
  };
}

export class SolanaRpc {
  private readonly http: SourceClient;
  private readonly url: string;
  constructor(opts: { url: string; fetchImpl?: FetchLike; now?: () => Date; minIntervalMs?: number }) {
    this.url = opts.url;
    this.http = new SourceClient({
      source: "solana_rpc",
      minIntervalMs: opts.minIntervalMs ?? 100,
      cacheTtlMs: 30_000,
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      ...(opts.now ? { now: opts.now } : {}),
    });
  }

  async mintFacts(mint: string): Promise<Evidence<MintFacts>> {
    const r = await this.http.request<any>({
      method: "POST",
      url: this.url,
      body: { jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [mint, { encoding: "jsonParsed", commitment: "confirmed" }] },
    });
    const facts = parseMintAccount(mint, r.body);
    const prov = { ...r.provenance, ...(facts.slot !== null ? { sourceTimestamp: `slot ${facts.slot}` } : {}) };
    return evidence(facts, "rpc_observation", [prov]);
  }
}
