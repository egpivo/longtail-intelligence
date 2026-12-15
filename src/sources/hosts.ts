import type { SourceId } from "../evidence/types.ts";

/**
 * Credential host policy. A credential for a source is attached ONLY to an
 * https URL whose host is in that source's allowlist. Base-URL overrides are
 * accepted only if they resolve to an allowlisted host.
 */
export type CredentialSource = "coingecko" | "jupiter" | "minimax";

export const CREDENTIAL_HOSTS: Readonly<Record<CredentialSource, readonly string[]>> = {
  coingecko: ["pro-api.coingecko.com"],
  jupiter: ["api.jup.ag"],
  // Verified 2026-12-12: the Owner's key is valid on the mainland host only
  // (api.minimax.io returns 401 "invalid api key").
  minimax: ["api.minimaxi.com"],
};

/** Hosts a source may be called at, with or without a credential. */
export const ALLOWED_HOSTS: Readonly<Record<Exclude<SourceId, "solana_rpc">, readonly string[]>> = {
  coingecko: ["pro-api.coingecko.com"],
  geckoterminal: ["api.geckoterminal.com"],
  jupiter: ["api.jup.ag"],
  minimax: ["api.minimaxi.com"],
};

export const CREDENTIAL_HEADER: Readonly<Record<CredentialSource, string>> = {
  coingecko: "x-cg-pro-api-key",
  jupiter: "x-api-key",
  minimax: "authorization",
};

/** Prefix placed before the credential in its header value. */
export const CREDENTIAL_PREFIX: Readonly<Record<CredentialSource, string>> = {
  coingecko: "",
  jupiter: "",
  minimax: "Bearer ",
};

export class UntrustedHostError extends Error {
  constructor(source: SourceId, host: string) {
    super(`untrusted host for ${source}: ${host}`);
    this.name = "UntrustedHostError";
  }
}

/** Throws unless `url` is https and its host is allowlisted for `source`. */
export function assertTrustedUrl(source: Exclude<SourceId, "solana_rpc">, url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new UntrustedHostError(source, "<unparseable>");
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port) {
    throw new UntrustedHostError(source, parsed.host || "<none>");
  }
  if (!ALLOWED_HOSTS[source].includes(parsed.hostname)) {
    throw new UntrustedHostError(source, parsed.hostname);
  }
  return parsed;
}

/**
 * Resolve a configured base URL for a source. Falls back to the default when
 * unset; rejects any override that is not an allowlisted host.
 */
export function resolveBaseUrl(
  source: Exclude<SourceId, "solana_rpc">,
  override: string | undefined,
  fallback: string,
): string {
  const url = override?.trim() || fallback;
  assertTrustedUrl(source, url);
  return url.replace(/\/+$/, "");
}
