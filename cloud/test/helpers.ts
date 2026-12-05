import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { expect } from "vitest";
import worker from "../src/worker/index";
import type { Directory } from "../src/worker/directory";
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
    for (const t of ["users", "credentials", "challenges", "sessions", "invites"]) state.storage.sql.exec(`DELETE FROM ${t}`);
  });
  await runInDurableObject(libraryStub(), async (_l: Library, state) => {
    for (const t of ["photos", "sync_state", "exclude_prefixes"]) state.storage.sql.exec(`DELETE FROM ${t}`);
    await state.storage.deleteAlarm();
  });
  http.fetch = () => Promise.reject(new Error("unexpected Dropbox call"));
}

export const cred = (id: string) => ({ id, publicKey: new Uint8Array([1]), counter: 0, transports: [] });

// A user with a session, made directly (the passkey ceremony needs a real authenticator).
export async function signIn(name: string, role: Role): Promise<{ cookie: string; id: string }> {
  const token = `token-${name}`;
  const id = await runInDurableObject(directoryStub(), async (dir: Directory, state) => {
    const id = crypto.randomUUID();
    state.storage.sql.exec("INSERT INTO users (id, name, role, created_at) VALUES (?, ?, ?, ?)", id, name, role, Date.now());
    dir.addCredential(id, cred(`cred-${name}`), null);
    dir.createSession(id, await sha256Hex(token));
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

let fetches = 0;

// Replays scripted answers to the list calls, in order, and records them. Token requests are answered.
// When the script runs out the call fails, which freezes a crawl at that point (its retry is armed for later).
export function fakeDropbox(...script: Reply[]) {
  const calls: { route: string; cursor?: string }[] = [];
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
    const next = script.shift();
    if (!next) throw new Error(`unexpected Dropbox call ${u.pathname}`);
    const sent = init.body ? JSON.parse(String(init.body)) : {};
    calls.push({ route: u.pathname.replace("/2/files/", ""), cursor: sent.cursor });
    return next();
  };
  return { calls, tokens, remaining: () => script.length };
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
