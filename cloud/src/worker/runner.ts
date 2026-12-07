import type { RpcResponse } from "../shared/types";
import { fail, library, readBytes, readText, type Env } from "./http";
import runnerSource from "./runner-source.bin";
import { SOURCE_ID } from "./runner-source-id";

// A rendered thumbnail and a face crop are JPEGs; these are the most the Worker takes in one PUT.
const MAX_LG = 8 * 1024 * 1024;
const MAX_SM = 2 * 1024 * 1024;
const MAX_CROP = 256 * 1024;
// A hover preview: about three seconds, 320 pixels wide.
const MAX_PREVIEW = 4 * 1024 * 1024;
// A call's JSON: the biggest is the faces of one photo (200 faces, 2.7 KB each as base64).
const MAX_RPC = 4 * 1024 * 1024;

// Compares digests, so the comparison takes the same time whatever the length of the guess.
export async function tokenMatches(given: string, secret: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([given, secret].map((s) => crypto.subtle.digest("SHA-256", enc.encode(s))));
  return (crypto.subtle as SubtleCrypto & { timingSafeEqual(a: ArrayBuffer, b: ArrayBuffer): boolean }).timingSafeEqual(a, b);
}

// The request's bearer token is the secret; an unset secret matches nothing. Cookies are not looked at.
async function bearerIs(request: Request, secret: string | undefined): Promise<boolean> {
  const header = request.headers.get("Authorization") ?? "";
  const given = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  return !!secret && !!given && (await tokenMatches(given, secret));
}

// Every /runner route needs the bearer token; with no RUNNER_TOKEN set none is served.
export const runnerAuthorized = (request: Request, env: Env): Promise<boolean> => bearerIs(request, env.RUNNER_TOKEN);

// GET /wake, for the Pi that sends Wake-on-LAN (see service/pi). WAKE_TOKEN is its own secret and opens nothing else.
// Without an upgrade the answer {wake, reason} is given once as JSON; with one the Library holds the socket and pushes it.
export async function wakeRoute(request: Request, env: Env): Promise<Response> {
  if (!(await bearerIs(request, env.WAKE_TOKEN))) return Response.json({ error: "unauthorized" }, { status: 401 });
  if (request.headers.get("Upgrade") !== "websocket") return Response.json(await library(env).wakeAnswer());
  const forward = new Request(request);
  forward.headers.set("X-Socket", "waker");
  return library(env).fetch(forward);
}

// POST /runner/rpc: {method, args}. Past the token every outcome is HTTP 200: {result} or {error: {code, message}}.
export async function runnerRpc(request: Request, env: Env): Promise<Response> {
  let body: { method?: unknown; args?: unknown };
  try {
    body = JSON.parse(await readText(request, MAX_RPC));
  } catch (e) {
    if (e instanceof Response) throw e;
    return Response.json({ error: { code: "invalid", message: "invalid JSON" } } satisfies RpcResponse);
  }
  if (!body || typeof body !== "object" || typeof body.method !== "string") {
    return Response.json({ error: { code: "invalid", message: "expected {method, args}" } } satisfies RpcResponse);
  }
  return Response.json(await library(env).runnerCall(body.method, body.args));
}

// GET /runner/ws: the same calls over a hibernating WebSocket, plus {"wake":true} pushed by the object.
export async function runnerSocket(request: Request, env: Env): Promise<Response> {
  if (request.headers.get("Upgrade") !== "websocket") return fail(426, "expected a WebSocket");
  const forward = new Request(request);
  forward.headers.set("X-Socket", "runner");
  return library(env).fetch(forward);
}

// GET /runner/wait: for a runner whose socket will not open. Held up to 25 s; {wake: true} when there is work.
export async function runnerWait(_request: Request, env: Env): Promise<Response> {
  return Response.json(await library(env).waitForWork());
}

// GET /runner/source: the runner's source as a .tar.gz, made at build time (scripts/runner-source.mjs); X-Source-Id is
// its SHA-256, the id a self-updating runner is built from. It is bundled into the Worker, never a public asset.
export async function runnerSourceGet(): Promise<Response> {
  return new Response(runnerSource.slice(0), {
    headers: { "Content-Type": "application/gzip", "Content-Length": String(runnerSource.byteLength), "X-Source-Id": SOURCE_ID, "Cache-Control": "no-store" },
  });
}

const thumbKey = (dropboxId: string, size: string) => `thumbs/${dropboxId}/${size}.jpg`;

export async function runnerThumbGet(_request: Request, env: Env, [dropboxId, size]: string[]): Promise<Response> {
  const object = await env.BUCKET.get(thumbKey(dropboxId, size));
  if (!object) throw fail(404, "no thumbnail");
  return new Response(object.body, { headers: { "Content-Type": "image/jpeg", "Content-Length": String(object.size), "X-Content-Type-Options": "nosniff" } });
}

function jpeg(bytes: Uint8Array): void {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) throw fail(400, "not a JPEG");
}

// PUT /runner/thumb/<dropbox id>/<lg|sm>?version=<version from Claim>: only for a photo the runner is rendering.
export async function runnerThumbPut(request: Request, env: Env, [dropboxId, size]: string[]): Promise<Response> {
  const version = new URL(request.url).searchParams.get("version") ?? "";
  const wanted = await library(env).renderTarget(dropboxId);
  if (wanted === null) throw fail(409, "this photo is not waiting for a render");
  if (wanted !== version) throw fail(409, "the photo has new content: claim it again");
  const bytes = await readBytes(request, size === "lg" ? MAX_LG : MAX_SM);
  jpeg(bytes);
  await env.BUCKET.put(thumbKey(dropboxId, size), bytes, { httpMetadata: { contentType: "image/jpeg" }, customMetadata: { version } });
  return Response.json({ ok: true });
}

// PUT /runner/preview/<dropbox id>?version=<version from Claim>: the hover clip of a video the runner is working on, an
// MP4 (an `ftyp` box first). The poster goes by /runner/thumb.
export async function runnerPreviewPut(request: Request, env: Env, [dropboxId]: string[]): Promise<Response> {
  const version = new URL(request.url).searchParams.get("version") ?? "";
  const wanted = await library(env).renderTarget(dropboxId);
  if (wanted === null) throw fail(409, "this video is not waiting for its preview");
  if (wanted !== version) throw fail(409, "the video has new content: claim it again");
  const bytes = await readBytes(request, MAX_PREVIEW);
  if (bytes.length < 12 || String.fromCharCode(...bytes.subarray(4, 8)) !== "ftyp") throw fail(400, "not an MP4");
  await env.BUCKET.put(`thumbs/${dropboxId}/preview.mp4`, bytes, { httpMetadata: { contentType: "video/mp4" }, customMetadata: { version } });
  return Response.json({ ok: true });
}

// PUT /runner/face/<face id>: the crop of a face StoreFaces returned.
export async function runnerFacePut(request: Request, env: Env, [id]: string[]): Promise<Response> {
  if (!(await library(env).faceLive(Number(id)))) throw fail(404, "no such face");
  const bytes = await readBytes(request, MAX_CROP);
  jpeg(bytes);
  await env.BUCKET.put(`faces/${id}.jpg`, bytes, { httpMetadata: { contentType: "image/jpeg" } });
  return Response.json({ ok: true });
}

// GET /face/<id> (session): a face crop. The id is never reused, so the crop never changes.
export async function faceCrop(request: Request, env: Env, [id]: string[]): Promise<Response> {
  const etag = `"face-${id}"`;
  const headers = { ETag: etag, "Cache-Control": "private, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" };
  const wanted = request.headers.get("If-None-Match")?.split(",").map((t) => t.trim().replace(/^W\//, ""));
  if (wanted?.includes(etag) || wanted?.includes("*")) return new Response(null, { status: 304, headers });
  const object = await env.BUCKET.get(`faces/${id}.jpg`);
  if (!object) throw fail(404, "no crop");
  return new Response(object.body, { headers: { ...headers, "Content-Type": "image/jpeg", "Content-Length": String(object.size) } });
}
