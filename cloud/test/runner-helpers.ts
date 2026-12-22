import { expect } from "vitest";
import worker from "../src/worker/index";
import { toBase64 } from "../src/worker/faces";
import { call, libraryRows, ORIGIN, workerEnv } from "./helpers";

export const TOKEN = "test-runner-token";
export const bearer = { Authorization: `Bearer ${TOKEN}` };

export const runnerFetch = (path: string, init: RequestInit = {}, env = workerEnv) =>
  worker.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers: { ...bearer, ...(init.headers as Record<string, string>) } }), env);

// A call over /runner/rpc: the parsed {result} or {error}.
export async function rpc(method: string, args: unknown = {}): Promise<{ result?: any; error?: { code: string; message: string } }> {
  const res = await runnerFetch("/runner/rpc", { method: "POST", body: JSON.stringify({ method, args }) });
  expect(res.status).toBe(200);
  return (await res.json()) as any;
}

export async function ok(method: string, args: unknown = {}): Promise<any> {
  const r = await rpc(method, args);
  expect(r.error, `${method}: ${r.error?.message}`).toBeUndefined();
  return r.result;
}

export async function err(method: string, args: unknown, code: string): Promise<string> {
  const r = await rpc(method, args);
  expect(r.error?.code, JSON.stringify(r)).toBe(code);
  return r.error!.message;
}

// The unit vector along axis `i` (plus a little along `j`, when given), as the wire carries it.
export function emb(i: number, j?: number): string {
  const v = new Float32Array(512);
  v[i] = 1;
  if (j !== undefined) {
    v[j] = 1;
    const n = Math.sqrt(2);
    v[i] /= n;
    v[j] /= n;
  }
  return toBase64(v.buffer);
}

export const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
export const put = (path: string, body: BodyInit = JPEG) => runnerFetch(path, { method: "PUT", body });

export interface Seed {
  thumb?: string;
  kind?: string;
  path?: string;
  takenAt?: string | null;
  source?: string | null;
  hash?: string;
}

// A photo row made directly, as the Dropbox sync would leave it. Returns its id.
export async function seed(name: string, o: Seed = {}): Promise<number> {
  const { runInDurableObject } = await import("cloudflare:test");
  const { libraryStub } = await import("./helpers");
  return runInDurableObject(libraryStub(), (_l, state) => {
    const path = o.path ?? `/p/${name}.jpg`;
    const taken = o.takenAt === undefined ? "2020-01-02T03:04:05Z" : o.takenAt;
    const source = o.source === undefined ? (taken ? "media_info" : null) : o.source;
    return state.storage.sql.exec(
      `INSERT INTO photos (dropbox_id, path_lower, path_display, rev, content_hash, size, server_modified, taken_at, taken_source, kind, thumb_state, meta_state, date_media_info, date_filename)
       VALUES (?, ?, ?, 'r', ?, 10, '2020-01-02T03:04:05Z', ?, ?, ?, ?, 'done', ?, ?) RETURNING id`,
      `id:${name}`, path.toLowerCase(), path, o.hash ?? `h-${name}`, taken, source, o.kind ?? "photo", o.thumb ?? "done",
      source === "media_info" ? taken : null, source === "filename" ? taken : null,
    ).one().id as number;
  });
}

export const photoRow = async (id: number) => (await libraryRows(`SELECT * FROM photos WHERE id = ${id}`))[0] as Record<string, any>;

export interface Box { x: number; y: number; w: number; h: number }
export const face = (axis: number, box: Partial<Box> = {}, extra: number | undefined = undefined) => ({
  box: { x: 0.1, y: 0.1, w: 0.2, h: 0.2, ...box }, det_score: 0.9, embedding: emb(axis, extra),
});

// Claims one photo's faces and stores `faces` for it, with crops, and finishes. Returns the faces' ids.
export async function findFaces(photoId: number, faces: ReturnType<typeof face>[], model = "m1"): Promise<number[]> {
  const claimed = (await ok("Claim", { kinds: ["faces"], limit: 1 })).items.find((i: any) => i.photo_id === photoId);
  expect(claimed, `photo ${photoId} not claimable`).toBeTruthy();
  const stored = await ok("StoreFaces", { photo_id: photoId, attempt: claimed.attempt, version: claimed.version, model, faces });
  for (const f of stored.faces) expect((await put(`/runner/face/${f.id}`)).status).toBe(200);
  await ok("Finish", { kind: "faces", photo_id: photoId, attempt: claimed.attempt, version: claimed.version, model });
  return stored.faces.map((f: any) => f.id);
}

// Makes a smart tag, as `cookie`, and returns its id.
export async function smartTag(cookie: string, name = "Clutter"): Promise<number> {
  const res = await call("POST", "/api/smart", { name }, cookie);
  expect(res.status).toBe(200);
  return ((await res.json()) as { id: number }).id;
}

export const asEditor = async () => (await import("./helpers")).signIn("Ed", "editor");
export { call };
