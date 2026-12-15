/**
 * Approval decision form: the page's Referrer-Policy must let a browser send a real Origin on the
 * same-origin form POST (no-referrer makes browsers send `Origin: null`, which the exact Origin check refuses).
 *
 * Limitation: these are Request-level tests. They check the headers the Worker sends and how it treats the
 * headers a browser would send; they do not prove what a browser actually sends.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { ORIGIN, makeWorld, type World } from "./helpers/harnessWorld.ts";

let w: World;
let requestId: string;
let sid: string;
let csrf: string;
beforeEach(async () => {
  w = await makeWorld();
  const r = await w.mcp(await w.accessToken(), "request_approval", { tool: "run_router_loo", args: { mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", sizesUsd: [100] } });
  if (!r.ok) throw new Error(r.error);
  requestId = (r.data as { requestId: string }).requestId;
  sid = (await w.browserLogin(requestId)).sid!;
  csrf = (await w.browserPage(requestId, sid)).csrf!;
});
const status = () => w.gate.approvals.get(requestId, "remote:auth0|alice")!.status;

describe("approval form Origin handling", () => {
  it("the approval page sends Referrer-Policy: same-origin (never no-referrer)", async () => {
    const { r } = await w.browserPage(requestId, sid);
    expect(r.status).toBe(200);
    expect(r.headers.get("referrer-policy")).toBe("same-origin");
  });
  it("Origin: null is refused with 403 and the request stays PENDING", async () => {
    const r = await w.browserDecide(requestId, sid, csrf, "approve", { origin: "null" });
    expect(r.status).toBe(403);
    expect(await r.text()).toContain("Cross-origin request refused.");
    expect(status()).toBe("PENDING");
  });
  it("a missing Origin and a wrong Origin are refused", async () => {
    const noOrigin = await w.web(new Request(`${ORIGIN}/approvals/${requestId}/decision`, { method: "POST", headers: { cookie: `__Host-lta_approval_session=${sid}`, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, decision: "approve" }).toString() }));
    expect(noOrigin.status).toBe(403);
    for (const origin of ["https://evil.test", `${ORIGIN}.evil.test`, ORIGIN.replace("https:", "http:")]) expect((await w.browserDecide(requestId, sid, csrf, "approve", { origin })).status).toBe(403);
    expect(status()).toBe("PENDING");
  });
  it("cross-site and same-site Sec-Fetch-Site are refused even with the right Origin", async () => {
    for (const sfs of ["cross-site", "same-site", "none"]) expect((await w.browserDecide(requestId, sid, csrf, "approve", { "sec-fetch-site": sfs })).status).toBe(403);
    expect(status()).toBe("PENDING");
  });
  it("a missing or wrong CSRF token is refused", async () => {
    expect((await w.browserDecide(requestId, sid, "", "approve")).status).toBe(403);
    expect((await w.browserDecide(requestId, sid, "0".repeat(64), "approve")).status).toBe(403);
    expect(status()).toBe("PENDING");
  });
  it("a same-origin form submission with the page's CSRF token approves the request", async () => {
    const r = await w.browserDecide(requestId, sid, csrf, "approve");
    expect(r.status).toBeLessThan(400);
    expect(status()).toBe("HUMAN_APPROVED");
  });
});
