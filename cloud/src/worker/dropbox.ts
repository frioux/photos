import { base64url } from "./http";

const API = "https://api.dropboxapi.com";
const CONTENT = "https://content.dropboxapi.com";
const AUTHORIZE_URL = "https://www.dropbox.com/oauth2/authorize";
// Every Dropbox call has a deadline (covering the body read) and a cap on the response it will read.
const DEADLINE_MS = 20_000;
const MAX_RESPONSE = 8 * 1024 * 1024;
const PAGE_SIZE = 1000;
const DELETE_MAX_RESPONSE = 256 * 1024;

// The one seam for tests: they replace `fetch` to replay Dropbox's responses.
export const http = { fetch: (url: string, init: RequestInit): Promise<Response> => fetch(url, init) };

export interface App {
  key: string;
  secret: string;
}

// One entry of a listing. Only files carry the rest; a deleted entry has just the path.
export interface Entry {
  ".tag": "file" | "folder" | "deleted";
  id?: string;
  path_lower?: string;
  path_display?: string;
  rev?: string;
  size?: number;
  content_hash?: string;
  server_modified?: string;
  // The file's modified time on the device that uploaded it.
  client_modified?: string;
}

// What a Dropbox photo or video says about itself (files/get_metadata with include_media_info).
export interface MediaMetadata {
  ".tag"?: "photo" | "video";
  dimensions?: { width?: number; height?: number };
  location?: { latitude?: number; longitude?: number };
  time_taken?: string;
}

export interface FileMetadata extends Entry {
  media_info?: { ".tag": "pending" } | { ".tag": "metadata"; metadata?: MediaMetadata };
}

// One thumbnail asked for in a batch. `id` is a Dropbox file id ("id:...").
export interface ThumbRequest {
  id: string;
  size: "w640h480" | "w2048h1536";
}

// The answer for one thumbnail: the JPEG, or why not. `unsupported` is a property of the file (extension,
// image or conversion Dropbox cannot handle), not of this attempt.
export type ThumbResult = { jpeg: Uint8Array } | { error: string; unsupported: boolean };

export interface Page {
  entries: Entry[];
  cursor: string;
  has_more: boolean;
}

// Dropbox said to slow down; try again after `seconds`.
export class RateLimited extends Error {
  constructor(readonly seconds: number) {
    super(`Dropbox rate limit: retry in ${seconds}s`);
  }
}

// A Dropbox answer other than 200 (and not one of the cases above).
export class ApiFailure extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

// A response bigger than the cap given to the call.
export class ResponseTooLarge extends Error {
  constructor() {
    super("Dropbox response too large");
  }
}

// Dropbox refused to delete this one file (changed since, no write permission on it, a name it will not touch): trying
// again will not help.
export class DeleteRefused extends Error {}

// The app lacks the files.content.write permission (the owner linked Dropbox before it was asked for).
export class WriteScopeMissing extends Error {
  constructor() {
    super("Dropbox needs write permission to delete: reconnect Dropbox from the Account page");
  }
}

// The saved cursor is no longer valid; list from the start.
export class CursorReset extends Error {}

// The refresh token no longer works (the user revoked the app); the owner has to link again.
export class LinkRevoked extends Error {
  constructor() {
    super("Dropbox access was revoked; link Dropbox again");
  }
}

// The body, at most `max` bytes: more is ResponseTooLarge, or with `truncate` it is dropped.
async function readBytes(res: Response, max: number, truncate = false): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > max) {
      await reader.cancel();
      if (!truncate) throw new ResponseTooLarge();
      chunks.push(value.subarray(0, max - size));
      size = max;
      break;
    }
    chunks.push(value);
    size += value.byteLength;
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return all;
}

const readCapped = async (res: Response, max: number): Promise<string> => new TextDecoder().decode(await readBytes(res, max));

function retrySeconds(res: Response, text: string): number {
  let seconds = Number(res.headers.get("Retry-After"));
  if (!Number.isFinite(seconds) || seconds <= 0) {
    try {
      const body = JSON.parse(text) as { retry_after?: number; error?: { retry_after?: number } };
      seconds = Number(body.error?.retry_after ?? body.retry_after);
    } catch {
      seconds = NaN;
    }
  }
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(Math.ceil(seconds), 3600) : 60;
}

// A bare request: the status and the (capped) text. 429 throws RateLimited.
async function send(url: string, init: RequestInit, max = MAX_RESPONSE): Promise<{ status: number; text: string }> {
  const res = await http.fetch(url, { ...init, signal: AbortSignal.timeout(DEADLINE_MS) });
  const text = await readCapped(res, max);
  if (res.status === 429) throw new RateLimited(retrySeconds(res, text));
  return { status: res.status, text };
}

async function tokenRequest(app: App, params: Record<string, string>): Promise<Record<string, string | number>> {
  const body = new URLSearchParams({ ...params, client_id: app.key, client_secret: app.secret });
  const { status, text } = await send(`${API}/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (status !== 200) {
    if (status === 400 && text.includes("invalid_grant")) throw new LinkRevoked();
    throw new Error(`Dropbox token request failed (${status}): ${text.slice(0, 200)}`);
  }
  return JSON.parse(text);
}

export function newVerifier(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

export async function authorizeUrl(app: App, redirectUri: string, state: string, verifier: string): Promise<string> {
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const params = new URLSearchParams({
    client_id: app.key,
    response_type: "code",
    redirect_uri: redirectUri,
    state,
    token_access_type: "offline",
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  return `${AUTHORIZE_URL}?${params}`;
}

export async function exchangeCode(
  app: App,
  code: string,
  verifier: string,
  redirectUri: string,
): Promise<{ refreshToken: string; accountId: string | null; scopes: string[] | null }> {
  const t = await tokenRequest(app, { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirectUri });
  if (typeof t.refresh_token !== "string") throw new Error("Dropbox returned no refresh token");
  return {
    refreshToken: t.refresh_token,
    accountId: typeof t.account_id === "string" ? t.account_id : null,
    // The permissions the user granted (a space-separated list), when Dropbox says.
    scopes: typeof t.scope === "string" ? t.scope.split(" ").filter(Boolean) : null,
  };
}

// A thin client for the two listing calls. It refreshes its short-lived access token as needed.
export class Dropbox {
  private access: { token: string; expiresAt: number } | null = null;

  constructor(private app: App, private refreshToken: string) {}

  // Lanes that find the token stale together share one refresh.
  private refreshing: Promise<void> | null = null;

  private async accessToken(): Promise<string> {
    if (!this.access || this.access.expiresAt < Date.now() + 60_000) {
      this.refreshing ??= (async () => {
        try {
          const t = await tokenRequest(this.app, { grant_type: "refresh_token", refresh_token: this.refreshToken });
          this.access = { token: String(t.access_token), expiresAt: Date.now() + Number(t.expires_in) * 1000 };
        } finally {
          this.refreshing = null;
        }
      })();
      await this.refreshing;
    }
    return this.access!.token;
  }

  private async rpc<T = Page>(route: string, args: object, host = API, max = MAX_RESPONSE): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const { status, text } = await send(`${host}/2/${route}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${await this.accessToken()}`, "Content-Type": "application/json" },
        body: JSON.stringify(args),
      }, max);
      if (status === 200) return JSON.parse(text) as T;
      if (status === 401 && attempt === 0) {
        this.access = null; // expired early: refresh and try once more
        continue;
      }
      if (status === 409 && route.endsWith("/continue") && text.includes('"reset"')) throw new CursorReset();
      throw new ApiFailure(status, `Dropbox ${route} failed (${status}): ${text.slice(0, 300)}`);
    }
  }

  // The whole account, from the root. Mounted shared folders are included (include_mounted_folders defaults
  // to true); files Dropbox cannot download (Google Docs and the like) are not wanted.
  listFolder(): Promise<Page> {
    return this.rpc("files/list_folder", {
      path: "",
      recursive: true,
      include_deleted: false,
      include_mounted_folders: true,
      include_non_downloadable_files: false,
      limit: PAGE_SIZE,
    });
  }

  listContinue(cursor: string): Promise<Page> {
    return this.rpc("files/list_folder/continue", { cursor });
  }

  // files/get_thumbnail_batch (content host, JSON body): at most 25 entries; files over 20 MB are not converted.
  // Results come back in request order as base64 JSON. `bestfit` keeps the aspect ratio and lets a portrait
  // photo use the transposed box. A reply over `max` bytes throws ResponseTooLarge.
  async thumbnails(requests: ThumbRequest[], max: number): Promise<ThumbResult[]> {
    const res = await this.rpc<{ entries?: ThumbEntry[] }>(
      "files/get_thumbnail_batch",
      { entries: requests.map((r) => ({ path: r.id, format: "jpeg", size: r.size, mode: "bestfit" })) },
      CONTENT,
      max,
    );
    return requests.map((_, i): ThumbResult => {
      const e = res.entries?.[i];
      if (e?.[".tag"] === "success" && e.thumbnail) return { jpeg: fromBase64(e.thumbnail) };
      const tag = e?.failure?.[".tag"];
      if (!tag) return { error: "Dropbox returned no thumbnail", unsupported: false };
      const nested = tag === "path" ? `/${(e!.failure!.path as { ".tag"?: string } | undefined)?.[".tag"] ?? "?"}` : "";
      return { error: `thumbnail ${tag}${nested}`, unsupported: tag !== "path" && tag !== "other" };
    });
  }

  // files/get_metadata with media info. `id` is a Dropbox file id. A missing file is an ApiFailure with status 409.
  metadata(id: string): Promise<FileMetadata> {
    return this.rpc<FileMetadata>("files/get_metadata", { path: id, include_media_info: true });
  }

  // The first `bytes` of the original (files/download honours Range). A server that ignores Range is read only as
  // far as `bytes`. A missing file is an ApiFailure with status 409.
  head(id: string, bytes: number): Promise<Uint8Array> {
    return this.range(id, 0, bytes);
  }

  // `length` bytes of the original from `start`: fewer if the file ends. A server that ignores Range sends the whole
  // file: that is read only as far as `length` when it starts at 0, and otherwise is no answer (nothing, not a long read).
  async range(id: string, start: number, length: number): Promise<Uint8Array> {
    for (let attempt = 0; ; attempt++) {
      const res = await http.fetch(`${CONTENT}/2/files/download`, {
        method: "POST",
        headers: { Authorization: `Bearer ${await this.accessToken()}`, "Dropbox-API-Arg": JSON.stringify({ path: id }), Range: `bytes=${start}-${start + length - 1}` },
        signal: AbortSignal.timeout(DEADLINE_MS),
      });
      if (res.status === 206 || (res.status === 200 && start === 0)) return readBytes(res, length, true);
      if (res.status === 200) {
        await res.body?.cancel();
        return new Uint8Array();
      }
      const text = await readCapped(res, 4096);
      if (res.status === 429) throw new RateLimited(retrySeconds(res, text));
      if (res.status === 416) return new Uint8Array(); // an empty file has no first bytes
      if (res.status === 401 && attempt === 0) {
        this.access = null;
        continue;
      }
      throw new ApiFailure(res.status, `Dropbox files/download failed (${res.status}): ${text.slice(0, 300)}`);
    }
  }

  // files/delete_v2: the ONLY call that changes anything in Dropbox. It deletes the file at `path` only while its
  // latest rev is `parentRev`. `wanted` is asked once the access token is in hand, and the request is sent in the
  // same tick: false means the caller no longer wants the delete (nothing is sent, "cancelled"). "not_found" says
  // the file is already gone. Refusals about this file throw DeleteRefused; a missing permission WriteScopeMissing;
  // anything else (401, 429, 5xx, network) is thrown as it is, for the caller to retry later.
  async deleteFile(path: string, parentRev: string, wanted: () => boolean): Promise<"deleted" | "not_found" | "cancelled"> {
    for (let attempt = 0; ; attempt++) {
      const token = await this.accessToken();
      if (!wanted()) return "cancelled";
      const { status, text } = await send(`${API}/2/files/delete_v2`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ path, parent_rev: parentRev }),
      }, DELETE_MAX_RESPONSE);
      if (status === 200) return "deleted";
      if (status === 401 && /missing_scope/.test(text)) throw new WriteScopeMissing();
      if (status === 401 && attempt === 0) {
        this.access = null; // expired early: refresh and try once more
        continue;
      }
      if (status === 409) {
        let error: { ".tag"?: string; path_lookup?: { ".tag"?: string }; path_write?: { ".tag"?: string } } = {};
        try {
          error = (JSON.parse(text) as { error?: typeof error }).error ?? {};
        } catch {
          // an answer that is not JSON is read as a refusal below
        }
        if (error[".tag"] === "path_lookup" && error.path_lookup?.[".tag"] === "not_found") return "not_found";
        if (error[".tag"] === "too_many_write_operations") throw new RateLimited(60);
        throw new DeleteRefused(`Dropbox refused to delete: ${text.slice(0, 200)}`);
      }
      if (status === 403 && /missing_scope|scope/.test(text)) throw new WriteScopeMissing();
      throw new ApiFailure(status, `Dropbox files/delete_v2 failed (${status}): ${text.slice(0, 300)}`);
    }
  }

  // A link that streams the file for four hours (then 410 Gone).
  async temporaryLink(id: string): Promise<string> {
    const r = await this.rpc<{ link?: string }>("files/get_temporary_link", { path: id });
    if (!r.link) throw new Error("Dropbox returned no link");
    return r.link;
  }
}

interface ThumbEntry {
  ".tag": "success" | "failure";
  thumbnail?: string;
  failure?: { ".tag": string; path?: unknown };
}

function fromBase64(text: string): Uint8Array {
  const bin = atob(text);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// AES-GCM with a key derived from the TOKEN_KEY secret; the result is base64(iv || ciphertext).
async function aesKey(secret: string): Promise<CryptoKey> {
  const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function encryptSecret(secret: string, plain: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(secret), new TextEncoder().encode(plain)));
  const out = new Uint8Array(iv.length + sealed.length);
  out.set(iv);
  out.set(sealed, iv.length);
  return btoa(String.fromCharCode(...out));
}

export async function decryptSecret(secret: string, sealed: string): Promise<string> {
  const bytes = Uint8Array.from(atob(sealed), (c) => c.charCodeAt(0));
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12) }, await aesKey(secret), bytes.slice(12));
  return new TextDecoder().decode(plain);
}
