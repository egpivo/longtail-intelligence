/**
 * MCP Apps entry point for the LongTail research report (bundled into the ui:// resource).
 *
 * Standard MCP Apps bridge only (`ui/*` over postMessage via @modelcontextprotocol/ext-apps);
 * no host-specific globals. Features are enabled from the host's declared capabilities.
 * The report data arrives as the get_research_report tool result (structuredContent).
 */
import { App } from "@modelcontextprotocol/ext-apps";
import { wireApp } from "./connect.ts";
import { renderError, STYLES } from "./reportApp.ts";

const style = document.createElement("style");
style.textContent = STYLES;
document.head.appendChild(style);
const root = document.getElementById("app")!;
root.innerHTML = '<p style="color:#8b95a7">Waiting for the report from the host…</p>';

const applyTheme = (theme: unknown) => {
  if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
};

const app = new App({ name: "LongTail research report", version: "1.0.0" }, {});
wireApp(app, root, applyTheme);
app
  .connect()
  .then(() => applyTheme(app.getHostContext()?.theme))
  .catch((e: Error) => renderError(root, `Could not connect to the host (${e.message}). Ask the assistant for the text summary instead.`));
