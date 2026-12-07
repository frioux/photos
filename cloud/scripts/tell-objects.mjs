// After a deploy: two requests through the new Worker, so the Durable Objects learn of the build now and not at the
// next visit or cron (src/worker/build.ts). The first makes an old object restart, the second reaches the new one,
// which tells the runner of its source and arms the look at the wake. Unauthenticated: a 401 is all that is needed.
import { readFileSync } from "node:fs";

const origin = /"ORIGIN":\s*"([^"]+)"/.exec(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8"))[1];
for (let i = 0; i < 2; i++) {
  if (i) await new Promise((r) => setTimeout(r, 3000));
  try {
    await fetch(`${origin}/api/status`, { signal: AbortSignal.timeout(15_000) });
  } catch (e) {
    console.error(`could not reach ${origin}: the objects learn of the build at the next request`, e.message);
  }
}
