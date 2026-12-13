// Fetches MediaPipe's face mesh model (3.7 MB) into public/blink/, where the build picks it up as a static asset, unless
// it is already there. The bytes must match the SHA-256 below. The blinking eyes (src/client/blink.ts) load it.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const URL = "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task";
const SHA256 = "64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff";
const MAX = 8_000_000;
const path = join(dirname(fileURLToPath(import.meta.url)), "..", "public", "blink", "face_landmarker.task");

const sum = (bytes) => createHash("sha256").update(bytes).digest("hex");
if (!existsSync(path) || sum(readFileSync(path)) !== SHA256) {
  const res = await fetch(URL, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`face mesh model: HTTP ${res.status}`);
  if (Number(res.headers.get("content-length") ?? 0) > MAX) throw new Error("face mesh model: too large");
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length > MAX || sum(bytes) !== SHA256) throw new Error("face mesh model: not the file expected");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  console.log(`fetched ${path}`);
}
