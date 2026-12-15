/**
 * Local MCP Apps reference host (development only; never deployed).
 *
 *   npm run app:host            # http://127.0.0.1:8790
 *
 * Serves the real /mcp handler (handleMcp → ResearchProvider) with the committed fixture journal
 * record and a fixed local principal (no Auth0, loopback only), plus a host page that does what an
 * MCP Apps host does with the official ext-apps AppBridge: tools/list → resources/read of the
 * tool's ui:// resource → sandboxed iframe (allow-scripts, opaque origin) → ui/initialize →
 * tool result. Messages and model-context updates from the view appear in a side panel.
 * It is a protocol reference, not Claude or ChatGPT.
 */
import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { Principal } from "../src/mcp/capability.ts";
import { handleMcp } from "../src/mcp/http.ts";
import { MemoryJournal, type JournalRecord } from "../src/mcp/journal.ts";
import { ResourceLimiter } from "../src/mcp/limits.ts";
import { ResearchProvider } from "../src/mcp/provider.ts";
import type { StateCall } from "../src/mcp/state.ts";

const ROOT = new URL("..", import.meta.url).pathname;
const PORT = Number(process.env.PORT ?? 8790);
const fixture: JournalRecord = JSON.parse(readFileSync(`${ROOT}test/fixtures/journal_record_bonk_20261215.json`, "utf8"));
const journal = new MemoryJournal();
journal.put(fixture);
const provider = new ResearchProvider({
  deps: { cg: new Proxy({}, { get: () => () => Promise.reject(new Error("reference host: no upstream")) }) as never, quoteAdapter: () => { throw new Error("reference host: no upstream"); } },
  journal,
  limiter: new ResourceLimiter({ maxReadCallsPerPrincipal: 10_000 }),
});
const execute = async (c: StateCall) => provider.call({ id: c.principal.id, capabilities: c.principal.capabilities as Principal["capabilities"], transport: "http" }, c.tool, c.args);
const subject = fixture.principalId.replace(/^remote:/, "");
const verifier = { verify: async () => ({ subject, capabilities: "longtail.read" }) };

const HOST_SRC = `
import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
const log = (kind, text) => { const li = document.createElement("li"); li.innerHTML = "<b></b><pre></pre>"; li.querySelector("b").textContent = kind; li.querySelector("pre").textContent = text; document.getElementById("log").prepend(li); };
const params = new URLSearchParams(location.search);
const runId = params.get("runId") || ${JSON.stringify(fixture.runId)};
const caps = params.get("caps") === "none" ? {} : { serverTools: {}, message: { text: {} }, updateModelContext: { text: {} } };
const client = new Client({ name: "longtail-reference-host", version: "1.0.0" });
await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", location.href)));
const tool = (await client.listTools()).tools.find((t) => t.name === "get_research_report");
const uri = tool._meta.ui.resourceUri;
const res = await client.readResource({ uri });
log("resources/read", uri + " · " + res.contents[0].mimeType + " · " + res.contents[0].text.length + " bytes");
const iframe = document.createElement("iframe");
iframe.setAttribute("sandbox", "allow-scripts");
iframe.title = "LongTail research report";
iframe.srcdoc = res.contents[0].text;
document.getElementById("frame").appendChild(iframe);
const bridge = new AppBridge(client, { name: "longtail-reference-host", version: "1.0.0" }, caps, { hostContext: { theme: params.get("theme") || "dark", displayMode: "inline" } });
bridge.onmessage = async (p) => { log("ui/message → conversation", p.content.map((c) => c.text).join("\\n")); return {}; };
bridge.onupdatemodelcontext = async (p) => { log("ui/update-model-context", (p.content || []).map((c) => c.text).join("\\n")); return {}; };
bridge.onsizechange = ({ height }) => { if (height) iframe.style.height = Math.min(height + 4, 4000) + "px"; };
bridge.oninitialized = async () => {
  log("ui/notifications/initialized", "host capabilities: " + JSON.stringify(caps));
  bridge.sendToolInput({ arguments: { runId } });
  const r = await client.callTool({ name: "get_research_report", arguments: { runId } });
  log("tools/call get_research_report", r.isError ? "error" : "structuredContent " + JSON.stringify(r.structuredContent).length + " bytes");
  await bridge.sendToolResult(r);
};
await bridge.connect(new PostMessageTransport(iframe.contentWindow, iframe.contentWindow));
`;

async function hostScript() {
  const r = await build({ stdin: { contents: HOST_SRC, resolveDir: ROOT, loader: "js" }, bundle: true, format: "esm", platform: "browser", target: "es2022", write: false, logLevel: "silent" });
  return r.outputFiles[0]!.text;
}

const page = (js: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>MCP Apps reference host</title>
<style>body{margin:0;font:14px/1.5 -apple-system,Inter,sans-serif;background:#05070a;color:#e6e9ef}header{padding:10px 16px;border-bottom:1px solid #232b38;font-size:12.5px;color:#8b95a7}header b{color:#e6e9ef}
main{display:grid;grid-template-columns:minmax(0,1fr) 320px;gap:12px;padding:12px}@media (max-width:800px){main{grid-template-columns:1fr}aside{order:2}}
#frame iframe{width:100%;height:900px;border:1px solid #232b38;border-radius:10px;background:#0b0e13}aside{border:1px solid #232b38;border-radius:10px;padding:10px;font-size:12px}aside ul{list-style:none;padding:0;margin:0}aside li{border-bottom:1px solid #232b38;padding:6px 0}aside pre{white-space:pre-wrap;margin:4px 0 0;color:#aab3c2}</style></head>
<body><header><b>Local MCP Apps reference host</b> · @modelcontextprotocol/ext-apps AppBridge · not Claude or ChatGPT · fixture journal, loopback only</header>
<main><div id="frame"></div><aside><b>Host log (conversation side)</b><ul id="log"></ul></aside></main><script type="module">${js}</script></body></html>`;

const js = await hostScript();
createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);
  if (url.pathname === "/mcp") {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const r = await handleMcp(new Request(url, { method: req.method ?? "GET", headers: req.headers as Record<string, string>, ...(body.length ? { body: new Uint8Array(body) } : {}) }), { AUTH0_DOMAIN: "local", AUTH0_AUDIENCE: "local" }, { verifier, execute });
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(Buffer.from(await r.arrayBuffer()));
    return;
  }
  if (url.pathname === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(page(js));
    return;
  }
  res.writeHead(404).end();
}).listen(PORT, "127.0.0.1", () => console.log(`MCP Apps reference host on http://127.0.0.1:${PORT} (run ${fixture.runId})`));
