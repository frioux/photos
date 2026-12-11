import type { Directory } from "./directory";
import type { Library } from "./library";

export interface Env {
  DIRECTORY: DurableObjectNamespace<Directory>;
  LIBRARY: DurableObjectNamespace<Library>;
  // Thumbnails (thumbs/<dropbox id>/lg.jpg and sm.jpg) and face crops (faces/<face id>.jpg).
  BUCKET: R2Bucket;
  ASSETS: Fetcher;
  RP_ID: string;
  ORIGIN: string;
  // Secrets (wrangler secret put). Unset: the Dropbox link is off.
  TOKEN_KEY?: string;
  DROPBOX_APP_KEY?: string;
  DROPBOX_APP_SECRET?: string;
  // Bearer token of the home runner (/runner/*). Unset: every /runner route refuses.
  RUNNER_TOKEN?: string;
  // Bearer token of the Raspberry Pi that wakes the runner's machine (/wake). Unset: /wake refuses.
  WAKE_TOKEN?: string;
  // Per-address limits on the calls that need no sign-in (limit.ts).
  ANON_LIMIT: RateLimit;
  PAIR_LIMIT: RateLimit;
  // Anthropic API key for the captions (Claude Haiku through the Batches API). Unset: the caption stage is off.
  ANTHROPIC_API_KEY?: string;
}

export type Handler = (request: Request, env: Env, params: string[]) => Promise<Response>;

export function json(data: unknown, status = 200, headers?: HeadersInit): Response {
  return Response.json(data, { status, headers });
}

// Thrown (as a Response) from handlers; caught in the fetch entry point.
export function fail(status: number, error: string): Response {
  return json({ error }, status);
}

// A one-line name: trimmed, with any run of whitespace collapsed to a single space.
export const oneLine = (s: string) => s.trim().replace(/\s+/g, " ");

// What a JSON body may weigh; every body of this API is far smaller.
export const JSON_LIMIT = 64_000;

// The body as bytes, refusing (413) one over `max`. A chunked body declares no length, so what is
// actually read is counted and the stream is dropped at the limit.
export async function readBytes(request: Request, max: number): Promise<Uint8Array> {
  if (Number(request.headers.get("Content-Length") ?? 0) > max) throw fail(413, "request body too large");
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      throw fail(413, "request body too large");
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return all;
}

export async function readText(request: Request, max: number): Promise<string> {
  return new TextDecoder().decode(await readBytes(request, max));
}

export async function readJson(request: Request): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = JSON.parse(await readText(request, JSON_LIMIT));
  } catch (e) {
    if (e instanceof Response) throw e;
    throw fail(400, "invalid JSON");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw fail(400, "expected a JSON object");
  return body as Record<string, unknown>;
}

export function directory(env: Env) {
  return env.DIRECTORY.get(env.DIRECTORY.idFromName("directory"));
}

export function library(env: Env) {
  return env.LIBRARY.get(env.LIBRARY.idFromName("library"));
}

// Library methods signal a bad argument by throwing an Error whose message starts with "invalid".
export function libraryFailure(e: unknown): unknown {
  const message = e instanceof Error ? e.message : "";
  if (message.startsWith("invalid")) return fail(400, message);
  return message.startsWith("not found") ? fail(404, message) : e;
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// 32 random bytes, base64url: session cookies and invite links.
export function newToken(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}
