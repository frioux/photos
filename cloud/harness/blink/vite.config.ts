import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineConfig, type Plugin } from "vite";

// POST /report: what one browser found in the samples, kept beside them as report-<browser>.json.
const report: Plugin = {
  name: "blink-report",
  configureServer(server) {
    server.middlewares.use("/report", (req, res) => {
      if (req.method !== "POST") return void res.writeHead(405).end();
      const chunks: Buffer[] = [];
      let size = 0;
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > 2_000_000) req.destroy();
        else chunks.push(c);
      });
      req.on("end", () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString());
          const agent = String(body.agent);
          const name = /iPhone|iPad/.test(agent) ? "ios" : /Chrome/.test(agent) ? "chrome" : /Safari/.test(agent) ? "safari" : "other";
          writeFileSync(join(import.meta.dirname, "samples", `report-${name}-${req.socket.remoteAddress?.replace(/[^\w.]/g, "_")}.json`), JSON.stringify(body, null, 1));
          res.writeHead(204).end();
        } catch {
          res.writeHead(400).end();
        }
      });
    });
  },
};

// The blink harness is its own small site: `npm run blink` in cloud/. Nothing of the app or the Worker is in it.
export default defineConfig({
  root: import.meta.dirname,
  plugins: [report],
  server: { host: true, allowedHosts: [".ts.net"], port: 5199, strictPort: true, fs: { allow: ["../.."] } },
});
