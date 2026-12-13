import { defineConfig } from "vite";

// The blink harness is its own small site: `npm run blink` in cloud/. Nothing of the app or the Worker is in it.
export default defineConfig({
  root: import.meta.dirname,
  server: { host: true, allowedHosts: [".ts.net"], port: 5199, strictPort: true, fs: { allow: ["../.."] } },
});
