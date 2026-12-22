import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { expect } from "vitest";
import worker from "../src/worker/index";
import type { Directory } from "../src/worker/directory";
import { llm } from "../src/worker/captions";
import { http, encryptSecret } from "../src/worker/dropbox";
import type { Entry, Page } from "../src/worker/dropbox";
import { sha256Hex, type Env } from "../src/worker/http";
import type { Library } from "../src/worker/library";
import type { Role } from "../src/shared/types";

export const workerEnv = env as unknown as Env;
export const ORIGIN = "https://photos.test";

export const directoryStub = () => workerEnv.DIRECTORY.get(workerEnv.DIRECTORY.idFromName("directory"));
export const libraryStub = () => workerEnv.LIBRARY.get(workerEnv.LIBRARY.idFromName("library"));

// A request to the API as `cookie` (or signed out). Writes carry the site's own Origin, as the browser's do.
export function call(method: string, path: string, body?: unknown, cookie: string | null = null, origin: string | null = ORIGIN): Promise<Response> {
  const headers: Record<string, string> = {};
  if (cookie) headers.Cookie = cookie;
  if (origin && method !== "GET") headers.Origin = origin;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return worker.fetch(
    new Request(`${ORIGIN}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
    workerEnv,
  );
}

// Everything is emptied between tests: one object serves a whole file.
export async function reset(): Promise<void> {
  await runInDurableObject(directoryStub(), (_d: Directory, state) => {
    for (const t of ["users", "credentials", "challenges", "sessions", "invites", "tv_pairings", "tv_devices", "anon_starts"]) state.storage.sql.exec(`DELETE FROM ${t}`);
  });
  await runInDurableObject(libraryStub(), async (_l: Library, state) => {
    for (const t of ["photos", "photo_embeddings", "smart_examples", "sync_state", "exclude_prefixes", "search_excludes", "r2_trash", "people", "faces", "face_rejections", "face_trash", "person_similarity", "person_different", "change_log", "runner_report", "caption_batches", "caption_batch_photos", "caption_usage", "albums", "smart_models", "smart_scores", "smart_scan", "smart_tags"]) state.storage.sql.exec(`DELETE FROM ${t}`);
    await state.storage.deleteAlarm();
  });
  const stored = await workerEnv.BUCKET.list();
  if (stored.objects.length) await workerEnv.BUCKET.delete(stored.objects.map((o) => o.key));
  http.fetch = () => Promise.reject(new Error("unexpected Dropbox call"));
  llm.fetch = () => Promise.reject(new Error("unexpected Anthropic call"));
  llm.maxRetries = 0;
  llm.timeout = 120_000;
  // The caption stage is off unless a test turns it on.
  await runInDurableObject(libraryStub(), (l: Library) => void delete (l as unknown as { env: Env }).env.ANTHROPIC_API_KEY);
}

export const cred = (id: string) => ({ id, publicKey: new Uint8Array([1]), counter: 0, transports: [] });

// A user with a session, made directly (the passkey ceremony needs a real authenticator).
export async function signIn(name: string, role: Role): Promise<{ cookie: string; id: string }> {
  const token = `token-${name}`;
  const id = await runInDurableObject(directoryStub(), async (dir: Directory, state) => {
    const id = crypto.randomUUID();
    state.storage.sql.exec("INSERT INTO users (id, name, role, created_at) VALUES (?, ?, ?, ?)", id, name, role, Date.now());
    dir.addCredential(id, cred(`cred-${name}`), null);
    dir.createSession(id, await sha256Hex(token), null);
    return id;
  });
  return { cookie: `session=${token}`, id };
}

export async function newInvite(role: Role, forUserId: string | null = null): Promise<string> {
  const token = `invite-${crypto.randomUUID()}`;
  await runInDurableObject(directoryStub(), async (dir: Directory) => {
    dir.createInvite("creator", role, await sha256Hex(token), forUserId);
  });
  return token;
}

// ---- Dropbox ----
export const file = (id: string, path: string, hash = "h1"): Entry => ({
  ".tag": "file", id: `id:${id}`, path_lower: path.toLowerCase(), path_display: path, rev: `rev-${hash}`,
  size: 1000, content_hash: hash, server_modified: "2020-01-02T03:04:05Z",
});
export const folder = (path: string): Entry => ({ ".tag": "folder", id: `id:f${path}`, path_lower: path.toLowerCase(), path_display: path });
export const deleted = (path: string): Entry => ({ ".tag": "deleted", path_lower: path.toLowerCase(), path_display: path });

// Answers are built when Dropbox is "called", inside the object that calls it (a Response made in the test
// cannot be read from a Durable Object).
export type Reply = () => Response;
const reply = (body: unknown, status = 200, headers: Record<string, string> = {}): Reply => () =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });
export const page = (entries: Entry[], cursor: string, hasMore = false): Reply => reply({ entries, cursor, has_more: hasMore } satisfies Page);
export const rateLimited = (seconds: number | null): Reply =>
  reply({ error_summary: "too_many_requests/", error: { ".tag": "too_many_requests", retry_after: 5 } }, 429, seconds === null ? {} : { "Retry-After": String(seconds) });
export const cursorReset = (): Reply => reply({ error_summary: "reset/..", error: { ".tag": "reset" } }, 409);
export const serverError = (): Reply => reply("down", 503);
export const raw = reply;

// ---- thumbnails and metadata ----
export const thumbBytes = (id: string, size: string) => `${size}:${id}`;
export const thumbOk = (id: string, size: string) => ({ ".tag": "success", metadata: {}, thumbnail: btoa(thumbBytes(id, size)) });
export const thumbFail = (tag: string, path?: string) => ({ ".tag": "failure", failure: path ? { ".tag": tag, path: { ".tag": path } } : { ".tag": tag } });
export const thumbEntries = (entries: unknown[]): Response => new Response(JSON.stringify({ entries }));
// Every requested thumbnail succeeds, unless `fail` has an answer for the file.
export const allThumbs = (fail: Record<string, unknown> = {}) => (entries: { path: string; size: string }[]): Response =>
  thumbEntries(entries.map((e) => fail[e.path] ?? thumbOk(e.path, e.size)));

export interface MediaInfo { time?: string; width?: number; height?: number; lat?: number; lon?: number; kind?: "photo" | "video" }
export const mediaInfo = (m: MediaInfo = {}) => ({
  ".tag": "metadata",
  metadata: {
    ".tag": m.kind ?? "photo",
    ...(m.time ? { time_taken: m.time } : {}),
    ...(m.width ? { dimensions: { width: m.width, height: m.height } } : {}),
    ...(m.lat !== undefined ? { location: { latitude: m.lat, longitude: m.lon } } : {}),
  },
});
export const fileInfo = (info?: unknown): Response => new Response(JSON.stringify({ ".tag": "file", ...(info ? { media_info: info } : {}) }));
export const pendingInfo = () => fileInfo({ ".tag": "pending" });
export const notFound = (): Response => new Response(JSON.stringify({ error_summary: "path/not_found/", error: { ".tag": "path", path: { ".tag": "not_found" } } }), { status: 409 });

// files/delete_v2 answers.
export const deleteOk = (): Response => new Response(JSON.stringify({ metadata: { ".tag": "file" } }));
export const missingScope = (): Response =>
  new Response(JSON.stringify({ error_summary: "missing_scope/", error: { ".tag": "missing_scope", required_scope: "files.content.write" } }), { status: 401 });
export const pathWrite = (tag: string): Response =>
  new Response(JSON.stringify({ error_summary: `path_write/${tag}/..`, error: { ".tag": "path_write", path_write: { ".tag": tag } } }), { status: 409 });
export const pathLookup = (tag: string): Response =>
  new Response(JSON.stringify({ error_summary: `path_lookup/${tag}/..`, error: { ".tag": "path_lookup", path_lookup: { ".tag": tag } } }), { status: 409 });
// What get_metadata says of a file that is as the index has it (see `seed` in runner-helpers).
export const fileAs = (id: string, rev = "r", path = `/p/${id}.jpg`): Response => new Response(JSON.stringify({ ".tag": "file", id: `id:${id}`, rev, path_lower: path }));

let fetches = 0;

// Replays scripted answers to the list calls, in order, and records them. Token requests are answered.
// When the script runs out the call fails, which freezes a crawl at that point (its retry is armed for later).
// By default every thumbnail works and every file has no media info. `on.thumbs` answers get_thumbnail_batch (given the entries asked for) and `on.metadata` answers get_metadata
// (given the file id); `on.link` answers get_temporary_link; `on.download` answers files/download. Without a handler a call takes the next scripted reply.
interface Handlers {
  thumbs?: (entries: { path: string; size: string }[]) => Response | Promise<Response>;
  metadata?: (id: string) => Response | Promise<Response>;
  link?: (id: string) => Response | Promise<Response>;
  // files/download, given the file id and the Range header: by default the file has no bytes (so no EXIF).
  download?: (id: string, range: string | null) => Response | Promise<Response>;
  // files/delete_v2, given the arguments sent ({ path, parent_rev }).
  delete?: (sent: { path: string; parent_rev?: string }) => Response | Promise<Response>;
}

export function fakeDropbox(...script: Reply[]) {
  const on: Handlers = { thumbs: (entries) => allThumbs()(entries), metadata: () => fileInfo(), download: () => new Response(new Uint8Array(), { status: 206 }) };
  const calls: { route: string; cursor?: string; ids?: string[] }[] = [];
  const all: typeof calls = [];
  const tokens: URLSearchParams[] = [];
  fetches = 0;
  http.fetch = async (url, init) => {
    fetches++;
    const u = new URL(url);
    if (u.pathname === "/oauth2/token") {
      const form = new URLSearchParams(String(init.body));
      tokens.push(form);
      if (form.get("grant_type") === "authorization_code") {
        return reply({ access_token: "at", refresh_token: "the-refresh-token", expires_in: 14400, account_id: "dbid:me" })();
      }
      return reply({ access_token: "at", expires_in: 14400 })();
    }
    const headers = new Headers(init.headers);
    const sent = init.body ? JSON.parse(String(init.body)) : headers.has("Dropbox-API-Arg") ? JSON.parse(headers.get("Dropbox-API-Arg")!) : {};
    const route = u.pathname.replace("/2/files/", "");
    const ids = route === "get_thumbnail_batch" ? sent.entries.map((e: { path: string }) => e.path) : sent.path ? [sent.path] : undefined;
    const call = { route, cursor: sent.cursor, ...(ids ? { ids } : {}) };
    all.push(call);
    if (route.startsWith("list_folder")) calls.push(call);
    const handler = { get_thumbnail_batch: on.thumbs && (() => on.thumbs!(sent.entries)), get_metadata: on.metadata && (() => on.metadata!(sent.path)), get_temporary_link: on.link && (() => on.link!(sent.path)), download: on.download && (() => on.download!(sent.path, headers.get("Range"))), delete_v2: on.delete && (() => on.delete!(sent)) }[route];
    if (handler) return handler();
    const next = script.shift();
    if (!next) throw new Error(`unexpected Dropbox call ${u.pathname}`);
    return next();
  };
  // `calls` are the listing calls; `all` has every call.
  return { calls, all, tokens, on, remaining: () => script.length };
}

// Dropbox no longer honours the refresh token.
export function revokedDropbox(): void {
  http.fetch = async () => reply({ error: "invalid_grant" }, 400)();
}

export async function link(): Promise<void> {
  const sealed = await encryptSecret(workerEnv.TOKEN_KEY!, "the-refresh-token");
  await runInDurableObject(libraryStub(), (_l: Library, state) => {
    state.storage.sql.exec("INSERT OR REPLACE INTO sync_state (key, value) VALUES ('refresh_token', ?)", sealed);
  });
}

// Alarms armed for "now" fire by themselves, so wait until the library is quiet: nothing is asking Dropbox and
// the only alarm left, if any, is a wait for later.
export async function settle(): Promise<void> {
  let stable = 0;
  let last = "";
  for (let i = 0; i < 1000 && stable < 4; i++) {
    await new Promise((r) => setTimeout(r, 5));
    const at = await alarmAt();
    const idle = at === null || at > Date.now() + 2000;
    const key = `${idle}:${fetches}`;
    stable = idle && key === last ? stable + 1 : 0;
    last = key;
  }
}

// Runs the alarm that is waiting for later, now, and lets what follows finish.
export async function fire(): Promise<void> {
  expect(await runDurableObjectAlarm(libraryStub())).toBe(true);
  await settle();
}

export async function libraryRows<T = Record<string, unknown>>(query: string, ...args: (string | number | null)[]): Promise<T[]> {
  return runInDurableObject(libraryStub(), (_l: Library, state) => state.storage.sql.exec(query, ...args).toArray() as T[]);
}

export async function alarmAt(): Promise<number | null> {
  return runInDurableObject(libraryStub(), (_l: Library, state) => state.storage.getAlarm());
}

// ---- bytes with EXIF ----
export interface ExifOpts {
  little?: boolean;
  // IFD0's DateTime, the Exif IFD's DateTimeOriginal and DateTimeDigitized: "YYYY:MM:DD HH:MM:SS".
  time0?: string;
  original?: string;
  digitized?: string;
  // OffsetTimeOriginal, OffsetTimeDigitized and OffsetTime: "+02:00".
  zoneOriginal?: string;
  zoneDigitized?: string;
  zone?: string;
  // GPSDateStamp "YYYY:MM:DD" and GPSTimeStamp [h, m, s].
  gpsDate?: string;
  gpsTime?: [number, number, number];
}

// A TIFF structure (what EXIF is) with the tags in `opts`: IFD0, then a pointer to an Exif IFD and one to a GPS IFD when they have anything.
export function tiffWithExif(opts: ExifOpts = {}): Uint8Array {
  const little = opts.little ?? true;
  const u16 = (n: number) => (little ? [n & 255, n >> 8] : [n >> 8, n & 255]);
  const u32 = (n: number) => (little ? [n & 255, (n >> 8) & 255, (n >> 16) & 255, n >>> 24] : [n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255]);
  const ascii = (s: string) => [...new TextEncoder().encode(s), 0];
  type Tag = [tag: number, type: number, count: number, value: number[]];
  const text = (tag: number, s: string | undefined): Tag[] => (s === undefined ? [] : [[tag, 2, ascii(s).length, ascii(s)]]);
  const exifTags: Tag[] = [...text(0x9003, opts.original), ...text(0x9004, opts.digitized), ...text(0x9010, opts.zone), ...text(0x9011, opts.zoneOriginal), ...text(0x9012, opts.zoneDigitized)];
  const gpsTags: Tag[] = [
    ...(opts.gpsTime ? [[0x0007, 5, 3, opts.gpsTime.flatMap((n) => [...u32(n), ...u32(1)])] as Tag] : []),
    ...text(0x001d, opts.gpsDate),
  ].sort((x, y) => x[0] - y[0]);
  const sizeOf = (n: number) => 2 + n * 12 + 4;
  const ifd0Count = (opts.time0 ? 1 : 0) + (exifTags.length ? 1 : 0) + (gpsTags.length ? 1 : 0);
  const exifAt = 8 + sizeOf(ifd0Count);
  const gpsAt = exifAt + (exifTags.length ? sizeOf(exifTags.length) : 0);
  const dataAt = gpsAt + (gpsTags.length ? sizeOf(gpsTags.length) : 0);
  const data: number[] = [];
  const ifd = (tags: Tag[]): number[] => {
    const out = [...u16(tags.length)];
    for (const [tag, type, count, value] of tags) {
      const inline = value.length <= 4 ? [...value, ...Array(4 - value.length).fill(0)] : u32(dataAt + data.length);
      if (value.length > 4) data.push(...value);
      out.push(...u16(tag), ...u16(type), ...u32(count), ...inline);
    }
    return [...out, 0, 0, 0, 0];
  };
  const ifd0Tags: Tag[] = [
    ...text(0x0132, opts.time0),
    ...(exifTags.length ? [[0x8769, 4, 1, u32(exifAt)] as Tag] : []),
    ...(gpsTags.length ? [[0x8825, 4, 1, u32(gpsAt)] as Tag] : []),
  ];
  const ifds = [ifd(ifd0Tags), ...(exifTags.length ? [ifd(exifTags)] : []), ...(gpsTags.length ? [ifd(gpsTags)] : [])];
  return new Uint8Array([...(little ? [0x49, 0x49] : [0x4d, 0x4d]), ...u16(42), ...u32(8), ...ifds.flat(), ...data]);
}

// A JPEG head (SOI, one APP1 "Exif" segment, SOS) with those tags.
export function jpegWithExif(opts: ExifOpts = {}): Uint8Array {
  const body = [...new TextEncoder().encode("Exif"), 0, 0, ...tiffWithExif(opts)];
  const size = body.length + 2;
  return new Uint8Array([0xff, 0xd8, 0xff, 0xe1, size >> 8, size & 255, ...body, 0xff, 0xda, 0, 2]);
}

// A response body, untyped.
export const J = (r: Response) => r.json() as Promise<any>;

// The Library's own status, read inside the object.
export const status = () => runInDurableObject(libraryStub(), (l: Library) => l.status());

// Runs `f` inside the Library, with its Durable Object state (where the sockets are).
export const inLibrary = <R>(f: (l: Library, ctx: DurableObjectState) => R | Promise<R>) =>
  runInDurableObject(libraryStub(), (l: Library) => f(l, (l as unknown as { ctx: DurableObjectState }).ctx));

// A WebSocket to the Worker at `path` with `headers`: what it has received, how it closed, and `next(n)`, which waits for the nth message.
export async function connect(path: string, headers: Record<string, string>) {
  const res = await worker.fetch(new Request(`${ORIGIN}${path}`, { headers: { ...headers, Upgrade: "websocket" } }), workerEnv);
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  const messages: string[] = [];
  const closed: { code: number; reason: string }[] = [];
  ws.addEventListener("message", (e) => messages.push(e.data as string));
  ws.addEventListener("close", (e) => closed.push({ code: e.code, reason: e.reason }));
  const next = async (n = messages.length + 1) => {
    for (let i = 0; i < 200 && messages.length < n; i++) await new Promise((r) => setTimeout(r, 5));
    return messages[n - 1];
  };
  return { ws, messages, closed, next };
}
