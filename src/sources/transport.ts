import type { Provenance, SourceId } from "../evidence/types.ts";
import { assertTrustedUrl, CREDENTIAL_HEADER, CREDENTIAL_PREFIX } from "./hosts.ts";
import type { SourceRequest, SourceResponse } from "./types.ts";

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface TransportOptions {
  source: SourceId;
  /** Credential value. Sent only as a header, only to an allowlisted host. */
  credential?: string | undefined;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  /** Optional caller abort (e.g. a probe deadline); combined with the per-request timeout. */
  signal?: AbortSignal;
  now?: () => Date;
}

export class SourceHttpError extends Error {
  readonly source: SourceId;
  readonly status: number;
  readonly requestUrl: string;
  /** First 500 chars of the error body, with any credential removed. */
  readonly bodySnippet: string;
  constructor(source: SourceId, status: number, requestUrl: string, bodySnippet = "") {
    super(`${source} HTTP ${status} at ${requestUrl}`);
    this.name = "SourceHttpError";
    this.source = source;
    this.status = status;
    this.requestUrl = requestUrl;
    this.bodySnippet = bodySnippet;
  }
}

/** Redact anything that could carry a secret from a URL before it is recorded. */
export function redactUrl(source: SourceId, url: URL): string {
  if (source === "solana_rpc") {
    // Provider RPC URLs often embed keys in the path or query. Record origin only.
    return `${url.protocol}//${url.host}/<redacted>`;
  }
  const copy = new URL(url.toString());
  for (const k of [...copy.searchParams.keys()]) {
    if (/key|token|secret|auth/i.test(k)) copy.searchParams.set(k, "<redacted>");
  }
  return copy.toString();
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function scrub(text: string, secret: string | undefined): string {
  return secret ? text.split(secret).join("<redacted>") : text;
}

export async function transportRequest<T = unknown>(
  req: SourceRequest,
  opts: TransportOptions,
): Promise<SourceResponse<T>> {
  const { source, credential } = opts;
  const fetchImpl = opts.fetchImpl ?? (globalThis.fetch as FetchLike);
  const now = opts.now ?? (() => new Date());

  let url: URL;
  if (source === "solana_rpc") {
    url = new URL(req.url);
    if (url.protocol !== "https:") throw new Error("solana_rpc requires https");
    if (credential) throw new Error("solana_rpc credentials must be part of the configured RPC URL, not a header");
  } else {
    url = assertTrustedUrl(source, req.url);
  }
  if (req.method === "GET" && req.query) {
    for (const [k, v] of Object.entries(req.query)) url.searchParams.set(k, v);
  }
  if (credential && credential.length > 0 && url.toString().includes(credential)) {
    throw new Error(`${source}: refusing to send a credential inside a URL`);
  }

  const headers: Record<string, string> = { accept: "application/json" };
  if (credential) {
    if (source !== "coingecko" && source !== "jupiter" && source !== "minimax") {
      throw new Error(`${source}: no credential policy`);
    }
    headers[CREDENTIAL_HEADER[source]] = CREDENTIAL_PREFIX[source] + credential;
  }
  const init: RequestInit = {
    method: req.method,
    headers,
    redirect: "error",
    signal: opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(opts.timeoutMs ?? 20_000)]) : AbortSignal.timeout(opts.timeoutMs ?? 20_000),
  };
  if (req.method === "POST") {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(req.body);
  }

  const requestUrl = redactUrl(source, url);
  let res: Response;
  try {
    res = await fetchImpl(url.toString(), init);
  } catch (e) {
    throw new Error(scrub(`${source} request failed at ${requestUrl}: ${(e as Error).message}`, credential));
  }
  const text = await res.text();
  if (!res.ok) throw new SourceHttpError(source, res.status, requestUrl, scrub(text.slice(0, 500), credential));

  const provenance: Provenance = {
    source,
    requestUrl,
    fetchedAt: now().toISOString(),
    fromCache: false,
    bodySha256: await sha256Hex(text),
  };
  return { status: res.status, body: JSON.parse(text) as T, provenance };
}
