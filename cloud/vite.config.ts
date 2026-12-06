import { defineConfig } from "vite";
import preact from "@preact/preset-vite";
import { cloudflare } from "@cloudflare/vite-plugin";

export default defineConfig({
  // Orders builds for the Durable Objects (src/worker/build.ts).
  define: { __BUILD_ID__: JSON.stringify(String(Date.now())) },
  plugins: [preact(), cloudflare()],
});
