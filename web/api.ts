/**
 * Frontend service layer. The only place the UI talks to the network: same-origin /api/*.
 * Response types are the backend's own interfaces (type-only imports: no server code is bundled).
 * No retries: every call is one request, and research is only called on explicit user action.
 */
import type { TokenReport } from "../src/api/token.ts";
import type { ResearchReport } from "../src/agent/research.ts";
import type { RadarCandidate, RadarReport, SortField } from "../src/radar/scan.ts";

export type { RadarCandidate, RadarReport, ResearchReport, SortField, TokenReport };
export type SortOrder = "asc" | "desc";

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;
let fetcher: Fetcher = (input, init) => fetch(input, init);
/** Tests replace the transport here. */
export function setFetcher(f: Fetcher): void {
  fetcher = f;
}

async function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  let res: Response;
  try {
    res = await fetcher(path, { headers: { accept: "application/json" }, ...(signal ? { signal } : {}) });
  } catch (e) {
    if ((e as Error).name === "AbortError") throw e;
    throw new ApiError(0, "Network error: the API could not be reached.");
  }
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    /* non-JSON error body */
  }
  if (!res.ok) {
    const msg = body && typeof body === "object" && "error" in body ? String((body as { error: unknown }).error) : `HTTP ${res.status}`;
    throw new ApiError(res.status, msg);
  }
  return body as T;
}

export function radarPath(sort?: SortField, order?: SortOrder): string {
  const q = new URLSearchParams();
  if (sort) {
    q.set("sort", sort);
    q.set("order", order ?? "desc");
  }
  const s = q.toString();
  return `/api/radar${s ? `?${s}` : ""}`;
}

export const getRadar = (sort?: SortField, order?: SortOrder, signal?: AbortSignal) => getJson<RadarReport>(radarPath(sort, order), signal);
export const getToken = (mint: string, signal?: AbortSignal) => getJson<TokenReport>(`/api/token/${encodeURIComponent(mint)}`, signal);
/** Costs one LLM run upstream: call only from an explicit user action. */
export const getResearch = (mint: string, signal?: AbortSignal) => getJson<ResearchReport>(`/api/research?mint=${encodeURIComponent(mint)}`, signal);
