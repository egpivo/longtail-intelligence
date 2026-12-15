import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/**
 * SPA in web/. The browser only calls same-origin /api/*; in dev that is proxied to the
 * local Worker-handler server (scripts/dev-api.ts), which holds the keys server-side.
 */
export default defineConfig({
  root: "web",
  plugins: [react()],
  build: { outDir: "../dist", emptyOutDir: true, sourcemap: false },
  server: { port: 5173, proxy: { "^/api/": "http://127.0.0.1:8787" } },
  envPrefix: "PUBLIC_UI_", // nothing server-side (e.g. *_API_KEY) can leak into the bundle
});
