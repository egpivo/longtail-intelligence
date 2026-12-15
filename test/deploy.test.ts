import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import entry, { ResearchRateLimiter } from "../src/entry.ts";
import * as entryModule from "../src/entry.ts";
import { handle, type Env } from "../src/worker.ts";
import { MCP_PATH, PRM_PATHS } from "../src/mcp/http.ts";
import { APPROVALS_PREFIX } from "../src/harness/humanApproval.ts";

/** Fake Workers static assets with SPA fallback, as configured in wrangler.jsonc. */
const assets = {
  calls: [] as string[],
  async fetch(req: Request) {
    const p = new URL(req.url).pathname;
    this.calls.push(p);
    if (p === "/assets/app.js") return new Response("js", { headers: { "content-type": "text/javascript" } });
    return new Response("<!doctype html><div id=root></div>", { headers: { "content-type": "text/html" } });
  },
};
const env = (): Env => ({ COINGECKO_API_KEY: "k", ASSETS: assets });

const stripJsonc = (s: string) => s.replace(/^\s*\/\/.*$/gm, "");
const wrangler = JSON.parse(stripJsonc(readFileSync("wrangler.jsonc", "utf8")));

describe("routing", () => {
  it("serves static assets and SPA deep links through ASSETS", async () => {
    for (const p of ["/", "/token/abc", "/token/abc/research", "/assets/app.js"]) {
      const res = await handle(new Request(`https://x${p}`), env());
      expect(res.status).toBe(200);
    }
    expect((await handle(new Request("https://x/token/abc/research"), env())).headers.get("content-type")).toBe("text/html");
  });

  it("keeps /api/* in the Worker: unknown API paths are JSON 404, never the SPA", async () => {
    assets.calls = [];
    for (const p of ["/api", "/api/", "/api/nope", "/api/token", "/api/research/extra"]) {
      const res = await handle(new Request(`https://x${p}`), env());
      expect(res.status, p).toBe(404);
      expect(res.headers.get("content-type")).toMatch(/application\/json/);
      expect(await res.json()).toEqual({ error: "not found" });
    }
    expect(assets.calls).toEqual([]);
  });

  it("preserves existing API routes (validation responses, no upstream)", async () => {
    expect((await handle(new Request("https://x/api/radar?sort=bogus"), env())).status).toBe(400);
    expect((await handle(new Request("https://x/api/token/not-a-mint!"), env())).status).toBe(400);
    expect((await handle(new Request("https://x/api/research?mint=bad"), env())).status).toBe(400);
    expect((await handle(new Request("https://x/api/radar", { method: "POST" }), env())).status).toBe(405);
  });

  it("entry exports only the fetch handler and the Durable Object classes", () => {
    expect(Object.keys(entryModule).sort()).toEqual(["McpResearchState", "ResearchRateLimiter", "default"]);
    expect(typeof entry.fetch).toBe("function");
    expect(typeof ResearchRateLimiter).toBe("function");
  });
});

describe("wrangler.jsonc", () => {
  it("binds assets with SPA fallback and routes /api to the Worker first", () => {
    expect(wrangler.main).toBe("src/entry.ts");
    expect(wrangler.assets).toMatchObject({ directory: "./dist", binding: "ASSETS", not_found_handling: "single-page-application" });
    expect(wrangler.assets.run_worker_first).toEqual(expect.arrayContaining(["/api", "/api/*"]));
  });
  it("enables fetch_redirect_error, which the transport's redirect: \"error\" requires on Workers", () => {
    expect(wrangler.compatibility_flags).toContain("fetch_redirect_error");
  });
  it("declares the rate-limiter Durable Object with a SQLite migration", () => {
    expect(wrangler.durable_objects.bindings).toContainEqual({ name: "RESEARCH_LIMITER", class_name: "ResearchRateLimiter" });
    expect(wrangler.migrations[0].new_sqlite_classes).toContain("ResearchRateLimiter");
    // D28: remote MCP state is a new SQLite class in its own, later migration (v1 unchanged).
    expect(wrangler.durable_objects.bindings).toContainEqual({ name: "MCP_STATE", class_name: "McpResearchState" });
    expect(wrangler.migrations[1]).toEqual({ tag: "v2", new_sqlite_classes: ["McpResearchState"] });
    expect(wrangler.assets.run_worker_first).toEqual(expect.arrayContaining(["/mcp", "/.well-known/oauth-protected-resource"]));
    // Approved Owner setup: existing tenant, dedicated API, one approved client (azp allowlist).
    expect(wrangler.vars.AUTH0_DOMAIN).toBe("dev-1m6vimn8hrip5klq.us.auth0.com");
    expect(wrangler.vars.AUTH0_AUDIENCE).toBe("https://longtail-exit-radar.proofmeter.workers.dev/mcp");
    expect(wrangler.vars.AUTH0_ALLOWED_CLIENT_IDS.split(",")).toEqual(["ZjR3NH1gLbp0Czf7VAjZvz80EqL8ViX8", "rEkFOhfBO8JyoMqHf0eIl2fnkFgWsrh4", "xHTdftEymVO5gptyYy2Q0LU3olbV9u37"]); // Claude Code, Claude Chat, ChatGPT
  });
  it("configures the approval web client separately from the MCP client allowlist (D32)", () => {
    const id = wrangler.vars.APPROVAL_AUTH0_CLIENT_ID;
    expect(id).toBe("ssRsahSbdqFjfl5rfZnNoJbuG19nTbrV");
    expect(id).toMatch(/^[A-Za-z0-9_-]{8,128}$/); // the format approvalWebConfig() accepts
    expect(wrangler.vars.AUTH0_ALLOWED_CLIENT_IDS.split(",").map((s: string) => s.trim())).not.toContain(id);
    expect(id).not.toBe("ZjR3NH1gLbp0Czf7VAjZvz80EqL8ViX8");
    // the secret is a Worker secret only, never a committed var
    expect(Object.keys(wrangler.vars)).not.toContain("APPROVAL_AUTH0_CLIENT_SECRET");
    expect(readFileSync("wrangler.jsonc", "utf8")).not.toMatch(/CLIENT_SECRET"\s*:/);
  });
  it("contains no secrets", () => {
    const vars = Object.keys(wrangler.vars ?? {});
    for (const k of vars) expect(k).not.toMatch(/KEY|SECRET|TOKEN|PASSWORD/i);
    expect(readFileSync("wrangler.jsonc", "utf8")).not.toMatch(/API_KEY"\s*:|HASH_KEY"\s*:/);
  });
});

/**
 * Cloudflare static-assets routing, as configured: a path matching `run_worker_first` reaches the
 * Worker; any other path is served from assets, and with `not_found_handling:
 * "single-page-application"` an unknown path gets index.html (the SPA), never the Worker.
 * Patterns: exact path, or `*` matching any characters (including "/").
 */
function reachesWorker(pathname: string, patterns: readonly string[] = wrangler.assets.run_worker_first): boolean {
  return patterns.some((p) => (p.startsWith("!") ? false : new RegExp(`^${p.split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(pathname)));
}
async function edge(path: string, e: Env, patterns?: readonly string[]): Promise<Response> {
  const req = new Request(`https://x${path}`);
  return reachesWorker(new URL(req.url).pathname, patterns) ? handle(req, e) : assets.fetch(req);
}

describe("deployed routing (run_worker_first + SPA fallback)", () => {
  // Every path the Worker owns; the approval paths are exactly those handleApprovals serves and
  // generates (approvalUrl, login redirect, OAuth redirect_uri, decision form action).
  const id = `apr_${"a".repeat(32)}`;
  const WORKER_PATHS = ["/api", "/api/radar", MCP_PATH, ...PRM_PATHS, "/approvals", `${APPROVALS_PREFIX}login`, `${APPROVALS_PREFIX}callback`, `${APPROVALS_PREFIX}${id}`, `${APPROVALS_PREFIX}${id}/decision`];

  it("every Worker-owned path, including all /approvals routes, is in run_worker_first", () => {
    for (const p of WORKER_PATHS) expect(reachesWorker(p), p).toBe(true);
    for (const p of ["/", "/token/abc", "/token/abc/research", "/assets/app.js", "/approvalsX", "/approval"]) expect(reachesWorker(p), p).toBe(false);
  });

  it("an approval URL reaches handleApprovals at the edge, not the SPA (fails closed with 503 when unconfigured)", async () => {
    for (const p of [`${APPROVALS_PREFIX}${id}`, `${APPROVALS_PREFIX}login?request=${id}`, `${APPROVALS_PREFIX}callback?code=c&state=s`]) {
      assets.calls = [];
      const r = await edge(p, env());
      expect(r.status, p).toBe(503);
      expect(await r.text()).toMatch(/Approvals unavailable/);
      expect(assets.calls, p).toEqual([]);
    }
  });

  it("negative control: without the /approvals entries the SPA would answer the approval URL", async () => {
    const old = (wrangler.assets.run_worker_first as string[]).filter((p) => !p.startsWith("/approvals"));
    const r = await edge(`${APPROVALS_PREFIX}${id}`, env(), old);
    expect(r.status).toBe(200);
    expect(await r.text()).toMatch(/id=root/);
  });
});

describe("secret isolation from the frontend", () => {
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? files(join(dir, d.name)) : [join(dir, d.name)]));
  it("web/ imports backend modules as types only and reads no env", () => {
    for (const f of files("web").filter((f) => /\.tsx?$/.test(f))) {
      const src = readFileSync(f, "utf8");
      for (const m of src.matchAll(/^import\s+(type\s+)?[^;]*from\s+"([^"]+)"/gm)) if (m[2]!.includes("/src/")) expect(m[1], `${f}: ${m[0]}`).toBe("type ");
      expect(src, f).not.toMatch(/import\.meta\.env|process\.env/);
    }
  });
  it("vite only exposes PUBLIC_UI_-prefixed env to the bundle", () => {
    expect(readFileSync("vite.config.ts", "utf8")).toMatch(/envPrefix:\s*"PUBLIC_UI_"/);
  });
  it.runIf(existsSync("dist"))("built bundle contains no secret names, provider hosts or server modules", () => {
    const text = files("dist").filter((f) => /\.(js|html|css)$/.test(f)).map((f) => readFileSync(f, "utf8")).join("\n");
    expect(text).not.toMatch(/COINGECKO_API_KEY|MINIMAX_API_KEY|JUPITER_API_KEY|RATE_LIMIT_HASH_KEY|x-cg-pro-api-key/);
    expect(text).not.toMatch(/pro-api\.coingecko\.com|api\.minimax|api\.jup\.ag|mainnet-beta\.solana/);
  });
});
