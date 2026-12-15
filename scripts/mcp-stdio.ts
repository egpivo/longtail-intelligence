/**
 * Local stdio MCP host adapter (D27). The process owner is the principal; capabilities come
 * from LONGTAIL_MCP_CAPABILITIES (comma list) and fail closed when missing or unknown.
 *   LONGTAIL_MCP_CAPABILITIES=longtail.read node --env-file-if-exists=.env --experimental-strip-types scripts/mcp-stdio.ts
 * Only tools allowed by the granted capabilities are registered. No signing tool exists.
 * discover_tokens and run_router_loo consume provider API quota and write local journal records,
 * so they are annotated readOnlyHint: false (no on-chain effect; destructiveHint: false).
 * stdout carries the MCP protocol; diagnostics go to stderr and never include credentials.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { parseCapabilities, type Principal } from "../src/mcp/capability.ts";
import { FileJournal } from "../src/mcp/journal.ts";
import { ResourceLimiter } from "../src/mcp/limits.ts";
import { ResearchProvider } from "../src/mcp/provider.ts";
import { FileReceiptStore, FileTraceStore } from "../src/mcp/traces.ts";
import { JupiterV2QuoteAdapter } from "../src/routing/adapter.ts";
import { CoinGeckoClient } from "../src/sources/coingecko.ts";

let caps;
try {
  caps = parseCapabilities(process.env.LONGTAIL_MCP_CAPABILITIES);
} catch (e) {
  process.stderr.write(`longtail-mcp: refusing to start: ${(e as Error).message}\n`);
  process.exit(2);
}
const cgKey = process.env.COINGECKO_API_KEY;
if (!cgKey) {
  process.stderr.write("longtail-mcp: refusing to start: COINGECKO_API_KEY is not set\n");
  process.exit(2);
}
const principal: Principal = { id: "local", capabilities: caps, transport: "stdio" };
const provider = new ResearchProvider({
  deps: {
    cg: new CoinGeckoClient({ apiKey: cgKey }),
    quoteAdapter: () => new JupiterV2QuoteAdapter({ apiKey: process.env.JUPITER_API_KEY }),
  },
  journal: new FileJournal(".longtail/journal"),
  traces: new FileTraceStore(".longtail/traces"),
  receipts: new FileReceiptStore(".longtail/receipts"),
  limiter: new ResourceLimiter(),
});

const server = new McpServer({ name: "longtail-exit-radar", version: "0.1.0" });
for (const t of provider.listTools(principal)) {
  server.registerTool(
    t.name,
    { description: `[${t.capability}] ${t.description}`, inputSchema: t.schema, annotations: t.annotations },
    async (args: unknown) => {
      const r = await provider.call(principal, t.name, args);
      return { isError: !r.ok, content: [{ type: "text" as const, text: JSON.stringify(r, null, 2) }] };
    },
  );
}
await server.connect(new StdioServerTransport());
process.stderr.write(`longtail-mcp: ready (${caps.join(", ")})\n`);
