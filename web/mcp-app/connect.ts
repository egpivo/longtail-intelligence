/**
 * Wires an ext-apps `App` to the report view: tool result → mountReport, host theme, and the
 * HostBridge built from the host's declared capabilities. Transport-agnostic (main.ts uses the
 * default postMessage transport; tests use an in-memory pair with a real AppBridge).
 */
import type { App } from "@modelcontextprotocol/ext-apps";
import { mountReport, renderError, type HostBridge } from "./reportApp.ts";

export function bridgeFor(app: App): HostBridge {
  const caps = app.getHostCapabilities() ?? {};
  return {
    canSendMessage: !!caps.message,
    canUpdateContext: !!caps.updateModelContext,
    canCallServerTools: !!caps.serverTools,
    async sendMessage(text) {
      const r = await app.sendMessage({ role: "user", content: [{ type: "text", text }] });
      if (r && (r as { isError?: boolean }).isError) throw new Error("the host declined the message");
    },
    async updateContext(text) {
      await app.updateModelContext({ content: [{ type: "text", text }] });
    },
    async callServerTool(name, args) {
      return (await app.callServerTool({ name, arguments: args })) as never;
    },
  };
}

export function wireApp(app: App, root: HTMLElement, onTheme: (theme: unknown) => void = () => undefined) {
  app.ontoolresult = (params) => {
    if (params.isError) {
      const text = (params.content ?? []).map((c: { type: string; text?: string }) => c.text ?? "").join(" ");
      renderError(root, text || "The report tool returned an error.");
      return;
    }
    mountReport(root, params.structuredContent, bridgeFor(app));
  };
  app.onhostcontextchanged = (ctx) => onTheme(ctx.theme);
}
