import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineConfig, type Plugin } from "vite";

// What the harness adds to the dev server. POST /report: what one browser found in the samples, kept beside them as report-<browser>.json.
const report: Plugin = {
  name: "blink-report",
  configureServer(server) {
    // The app's GET /api/faces/boxes, answered from the samples: photo N is the Nth sample, counting from 1.
    server.middlewares.use("/api/faces/boxes", (req, res) => {
      const samples = JSON.parse(readFileSync(join(import.meta.dirname, "samples", "manifest.json"), "utf8"));
      const ids = (new URL(req.url ?? "", "http://x").searchParams.get("photos") ?? "").split(",");
      const out = Object.fromEntries(ids.filter((id) => samples[Number(id) - 1]?.faces.length).map((id) => [id, samples[Number(id) - 1].faces]));
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
    });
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
  publicDir: "../../public", // the face mesh model, where the app has it
  plugins: [report],
  server: { host: true, allowedHosts: [".ts.net"], port: 5199, strictPort: true, fs: { allow: ["../.."] } },
});
