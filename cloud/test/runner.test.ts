import { runInDurableObject } from "cloudflare:test";
import { SOURCE_ID } from "../src/worker/runner-source-id";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/worker/index";
import type { Library } from "../src/worker/library";
import type { PhotoDetail, Status } from "../src/shared/types";
import { call, connect as socket, inLibrary, J, libraryRows, libraryStub, link, ORIGIN, reset, signIn, workerEnv } from "./helpers";
import { bearer, err, face, findFaces, JPEG, ok, photoRow, put, rpc, runnerFetch, seed } from "./runner-helpers";

beforeEach(reset);

const status = async (cookie: string) => (await J(await call("GET", "/api/status", undefined, cookie))) as Status;

describe("authentication", () => {
  it("opens /runner only to the bearer token, and /api only to a cookie", async () => {
    const { cookie } = await signIn("Vi", "viewer");
    const rpcBody = JSON.stringify({ method: "Report", args: { kinds: [] } });
    const post = (headers: Record<string, string>) => worker.fetch(new Request(`${ORIGIN}/runner/rpc`, { method: "POST", headers, body: rpcBody }), workerEnv);
    expect((await post({})).status).toBe(401);
    expect((await post({ Authorization: "Bearer wrong" })).status).toBe(401);
    expect((await post({ Authorization: "Basic test-runner-token" })).status).toBe(401);
    expect((await post({ Cookie: cookie })).status).toBe(401); // a session is no runner
    expect((await post(bearer)).status).toBe(200);
    for (const path of ["/runner/ws", "/runner/thumb/id:a/sm", "/runner/nothing"]) {
      expect((await worker.fetch(new Request(`${ORIGIN}${path}`), workerEnv)).status, path).toBe(401);
    }
    // The token opens no API route, signed in or not.
    for (const path of ["/api/status", "/api/people", "/api/photos", "/face/1", "/thumb/id:a/v/sm"]) {
      expect((await worker.fetch(new Request(`${ORIGIN}${path}`, { headers: bearer }), workerEnv)).status, path).toBe(401);
    }
  });

  it("refuses everything when RUNNER_TOKEN is not set", async () => {
    const unset = { ...workerEnv, RUNNER_TOKEN: undefined } as typeof workerEnv;
    for (const token of ["", "undefined", "test-runner-token"]) {
      const res = await runnerFetch("/runner/rpc", { method: "POST", body: "{}", headers: { Authorization: `Bearer ${token}` } }, unset);
      expect(res.status).toBe(401);
    }
  });

  it("answers errors as {error: {code, message}} with HTTP 200", async () => {
    expect((await rpc("Nope")).error?.code).toBe("invalid");
    expect((await rpc("Claim", { kinds: ["caption"] })).error?.code).toBe("invalid");
    const res = await runnerFetch("/runner/rpc", { method: "POST", body: "not json" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).error.code).toBe("invalid");
    expect((await runnerFetch("/runner/rpc", { method: "POST", body: JSON.stringify({ method: "Report", args: [] }) })).status).toBe(200);
    expect((await rpc("Report", [])).error?.code).toBe("invalid");
  });
});

describe("render", () => {
  it("claims only images Dropbox could not thumbnail, takes the uploads and finishes", async () => {
    const heic = await seed("heic", { thumb: "unsupported", path: "/p/IMG.heic", takenAt: null });
    await seed("fine", { thumb: "done" });
    await seed("waiting", { thumb: "pending" });
    await seed("clip", { thumb: "unsupported", kind: "video" });
    const claim = await ok("Claim", { kinds: ["render"], limit: 10 });
    expect(claim.items).toHaveLength(1);
    expect(claim.items[0]).toMatchObject({ kind: "render", photo_id: heic, dropbox_id: "id:heic", path: "/p/IMG.heic", size: 10, attempt: 1, version: "h-heic" });
    expect(claim.items[0].lease_until).toBeGreaterThan(Date.now());

    // The uploads: key shape, JPEG magic, size and version are checked.
    const up = (size: string, v = "h-heic", body: BodyInit = JPEG) => put(`/runner/thumb/id:heic/${size}?version=${v}`, body);
    expect((await up("lg", "old")).status).toBe(409);
    expect((await up("lg", "h-heic", new Uint8Array([1, 2, 3, 4, 5]))).status).toBe(400);
    expect((await up("lg", "h-heic", new Uint8Array(9 * 1024 * 1024))).status).toBe(413);
    expect((await put("/runner/thumb/id:fine/lg?version=h-fine")).status).toBe(409);
    expect((await put("/runner/thumb/id:heic/huge?version=h-heic")).status).toBe(404);
    await err("Finish", { kind: "render", photo_id: heic, attempt: 1, version: "h-heic" }, "invalid");
    expect((await up("lg")).status).toBe(200);
    expect((await up("sm")).status).toBe(200);

    // Stale claims are refused.
    await err("Finish", { kind: "render", photo_id: heic, attempt: 2, version: "h-heic" }, "conflict");
    await err("Finish", { kind: "render", photo_id: heic, attempt: 1, version: "other" }, "conflict");
    await ok("Finish", { kind: "render", photo_id: heic, attempt: 1, version: "h-heic", exif_original: "2019-07-04T12:34:56", lat: 51.5, lon: -0.1, width: 4032, height: 3024 });
    expect(await photoRow(heic)).toMatchObject({
      thumb_state: "done", render_state: "done", taken_at: "2019-07-04T12:34:56Z", taken_source: "exif_original", date_exif_original: "2019-07-04T12:34:56Z", lat: 51.5, lon: -0.1, width: 4032, height: 3024,
    });
    // It is a thumbnail like any other now.
    const { cookie } = await signIn("Vi", "viewer");
    expect((await call("GET", "/thumb/id:heic/h-heic/lg", undefined, cookie)).status).toBe(200);
    expect((await runnerFetch("/runner/thumb/id:heic/sm")).status).toBe(200);
    expect((await ok("Claim", { kinds: ["render"], limit: 10 })).items).toEqual([]);
    // Nothing more may be uploaded for it.
    expect((await up("lg")).status).toBe(409);
  });

  it("lets EXIF outrank the file name and the upload time but not media info (by the owner's order)", async () => {
    const a = await seed("a", { thumb: "unsupported", takenAt: "2020-01-02T03:04:05Z", source: "filename" });
    const b = await seed("b", { thumb: "unsupported", takenAt: "2018-05-05T05:05:05Z", source: "media_info" });
    const c = await seed("c", { thumb: "unsupported", takenAt: null, source: null });
    for (const [id, name] of [[a, "a"], [b, "b"], [c, "c"]] as const) {
      const [item] = (await ok("Claim", { kinds: ["render"], limit: 1 })).items;
      expect(item.photo_id).toBe(id);
      for (const size of ["lg", "sm"]) await put(`/runner/thumb/id:${name}/${size}?version=${item.version}`);
      await ok("Finish", { kind: "render", photo_id: id, attempt: 1, version: item.version, exif_original: "2017-01-01 10:00:00" });
    }
    expect(await photoRow(a)).toMatchObject({ taken_at: "2017-01-01T10:00:00Z", taken_source: "exif_original", date_filename: "2020-01-02T03:04:05Z" });
    expect(await photoRow(b)).toMatchObject({ taken_at: "2018-05-05T05:05:05Z", taken_source: "media_info" });
    expect(await photoRow(c)).toMatchObject({ taken_at: "2017-01-01T10:00:00Z", taken_source: "exif_original" });
    await err("Finish", { kind: "render", photo_id: c, attempt: 1, version: "h-c", exif_original: "yesterday" }, "conflict"); // already done
  });

  it("refuses a bad capture time, place or size", async () => {
    const a = await seed("a", { thumb: "unsupported" });
    const [item] = (await ok("Claim", { kinds: ["render"] })).items;
    for (const size of ["lg", "sm"]) await put(`/runner/thumb/id:a/${size}?version=${item.version}`);
    const base = { kind: "render", photo_id: a, attempt: 1, version: item.version };
    await err("Finish", { ...base, exif_original: "2019-07-04T12:34:56+02:00" }, "invalid");
    await err("Finish", { ...base, exif_digitized: "1970-01-01T00:00:00" }, "invalid");
    await err("Finish", { ...base, exif_modified: "yesterday" }, "invalid");
    await err("Finish", { ...base, gps_time: "2019-02-30T00:00:00Z" }, "invalid");
    await err("Finish", { ...base, exif_offset: "CEST" }, "invalid");
    await err("Finish", { ...base, lat: 91, lon: 0 }, "invalid");
    await err("Finish", { ...base, lat: 5 }, "invalid");
    await err("Finish", { ...base, width: 0, height: 5 }, "invalid");
    await ok("Finish", { ...base, taken_at: "yesterday" }); // the old argument is ignored
    expect(await photoRow(a)).toMatchObject({ taken_source: "media_info", date_exif_original: null });
  });

  it("keeps every date the runner read beside what the Worker read, and derives the date from them", async () => {
    const a = await seed("a", { thumb: "unsupported", takenAt: null });
    await libraryRows(`UPDATE photos SET date_exif_original = '2016-01-01T00:00:00Z' WHERE id = ${a}`);
    const [item] = (await ok("Claim", { kinds: ["render"] })).items;
    for (const size of ["lg", "sm"]) await put(`/runner/thumb/id:a/${size}?version=${item.version}`);
    await ok("Finish", {
      kind: "render", photo_id: a, attempt: 1, version: item.version, exif_original: "2019-07-04T12:34:56", exif_digitized: "2019-07-04 12:34:57",
      exif_modified: "2019-07-05T00:00:00Z", exif_offset: "+02:00", gps_time: "2019-07-04T10:34:55Z",
    });
    expect(await photoRow(a)).toMatchObject({
      date_exif_original: "2016-01-01T00:00:00Z", date_exif_digitized: "2019-07-04T12:34:57Z", date_exif_modified: "2019-07-05T00:00:00Z",
      exif_offset: "+02:00", date_gps: "2019-07-04T10:34:55Z", taken_at: "2016-01-01T00:00:00Z", taken_source: "exif_original",
    });
  });
});

describe("leases, failures and retries", () => {
  it("hands a photo out once, again when its lease runs out, and refuses the first holder's result", async () => {
    const id = await seed("a", { thumb: "unsupported" });
    const first = await ok("Claim", { kinds: ["render"], lease_s: 120 });
    expect(first.items[0].attempt).toBe(1);
    const empty = await ok("Claim", { kinds: ["render"] });
    expect(empty.items).toEqual([]);
    expect(empty.next_at).toBe(first.items[0].lease_until); // when the lease runs out, so the runner can sleep till then
    await libraryRows(`UPDATE photos SET render_after = ${Date.now() - 1} WHERE id = ${id}`);
    const second = await ok("Claim", { kinds: ["render"] });
    expect(second.items[0]).toMatchObject({ photo_id: id, attempt: 2 });
    await err("Fail", { kind: "render", photo_id: id, attempt: 1, version: "h-a", error: "late" }, "conflict");
    await err("Claim", { kinds: ["render"], lease_s: 5 }, "invalid");
    await err("Claim", { kinds: ["render"], limit: 101 }, "invalid");
  });

  it("waits longer after each failure, and leaves the photo failed after five tries, retryable from the status screen", async () => {
    const id = await seed("a", { thumb: "unsupported" });
    const waits: number[] = [];
    for (let attempt = 1; attempt <= 5; attempt++) {
      const [item] = (await ok("Claim", { kinds: ["render"] })).items;
      expect(item.attempt).toBe(attempt);
      const r = await ok("Fail", { kind: "render", photo_id: id, attempt, version: item.version, error: `boom ${attempt}` });
      if (attempt < 5) {
        expect(r.state).toBe("pending");
        waits.push(Math.round((r.retry_at - Date.now()) / 60_000));
        expect((await ok("Claim", { kinds: ["render"] })).items).toEqual([]);
        await libraryRows(`UPDATE photos SET render_after = 0 WHERE id = ${id}`);
      } else expect(r).toEqual({ state: "failed", retry_at: null });
    }
    expect(waits).toEqual([1, 5, 25, 125]);
    expect(await photoRow(id)).toMatchObject({ render_state: "failed", render_error: "boom 5", thumb_state: "unsupported" });
    expect((await ok("Claim", { kinds: ["render"] })).items).toEqual([]);

    const viewer = await signIn("Vi", "viewer");
    const ed = await signIn("Ed", "editor");
    const s = await status(viewer.cookie);
    expect(s.queues.render).toEqual({ ready: 0, leased: 0, waiting: 0, failed: 1 });
    expect(s.failed).toEqual([{ id, path: "/p/a.jpg", stage: "render", error: "boom 5" }]);
    expect((await call("POST", "/api/status/retry", undefined, viewer.cookie)).status).toBe(403);
    expect(await J(await call("POST", "/api/status/retry", undefined, ed.cookie))).toEqual({ retried: 1 });
    const [again] = (await ok("Claim", { kinds: ["render"] })).items;
    expect(again).toMatchObject({ photo_id: id, attempt: 1 });
  });

  it("fails a permanent error at once, and a photo that was leased five times without a result", async () => {
    const a = await seed("a", { thumb: "unsupported" });
    const b = await seed("b", { thumb: "unsupported" });
    const [item] = (await ok("Claim", { kinds: ["render"], limit: 1 })).items;
    expect(await ok("Fail", { kind: "render", photo_id: a, attempt: 1, version: item.version, error: "not an image", permanent: true })).toEqual({ state: "failed", retry_at: null });
    await libraryRows(`UPDATE photos SET render_tries = 5, render_after = 0 WHERE id = ${b}`);
    expect((await ok("Claim", { kinds: ["render"] })).items).toEqual([]);
    expect(await photoRow(b)).toMatchObject({ render_state: "failed", render_error: "leased 5 times without a result" });
  });

  it("keeps the first 300 characters of a longer error, and refuses an empty or missing one", async () => {
    const id = await seed("a", { thumb: "unsupported" });
    const [item] = (await ok("Claim", { kinds: ["render"] })).items;
    const args = { kind: "render", photo_id: id, attempt: 1, version: item.version };
    await err("Fail", { ...args, error: "" }, "invalid");
    await err("Fail", { ...args, error: 5 }, "invalid");
    await ok("Fail", { ...args, error: "x".repeat(2500) });
    expect((await photoRow(id)).render_error).toBe("x".repeat(300));
  });

  it("starts over when the file's content changes while it is leased", async () => {
    const id = await seed("a", { thumb: "unsupported" });
    const [item] = (await ok("Claim", { kinds: ["render"] })).items;
    await libraryRows(`UPDATE photos SET content_hash = 'new', render_tries = 0, render_after = 0 WHERE id = ${id}`);
    await err("Fail", { kind: "render", photo_id: id, attempt: 1, version: item.version, error: "x" }, "conflict");
    expect((await put(`/runner/thumb/id:a/lg?version=${item.version}`)).status).toBe(409);
  });
});

describe("a stopped Dropbox link", () => {
  it("hands the runner nothing and raises no wake while stopped, and claims again once the link is restored", async () => {
    await seed("a");
    await seed("b", { thumb: "unsupported" });
    const claimable = async () => (await ok("Claim", { kinds: ["render", "faces"], limit: 5, lease_s: 60 })).items.length;
    await libraryRows("INSERT INTO sync_state (key, value) VALUES ('work_stopped', 1)");
    expect(await ok("Claim", { kinds: ["render", "faces"], limit: 5 })).toMatchObject({ items: [], next_at: null });
    expect(await inLibrary((l) => (l as any).work.readyWork())).toBeNull();
    expect(await inLibrary((l) => (l as any).work.nextDueAt())).toBeNull();
    expect(await libraryRows("SELECT COUNT(*) AS n FROM photos WHERE face_tries + render_tries > 0")).toEqual([{ n: 0 }]); // nothing was leased

    await link();
    await inLibrary((l) => l.requestSync()); // the owner relinked
    expect(await libraryRows("SELECT 1 FROM sync_state WHERE key = 'work_stopped'")).toEqual([]);
    expect(await claimable()).toBeGreaterThan(0);
  });
});

describe("faces: storing and finishing", () => {
  it("claims photos that have a thumbnail, stores faces with crops, and records the model", async () => {
    const a = await seed("a");
    await seed("pending", { thumb: "pending" });
    await seed("clip", { kind: "video", thumb: "unsupported" });
    const claim = await ok("Claim", { kinds: ["faces"], limit: 10 });
    expect(claim.items).toHaveLength(1);
    const item = claim.items[0];
    expect(item).toMatchObject({ kind: "faces", photo_id: a, dropbox_id: "id:a", attempt: 1 });
    const args = { photo_id: a, attempt: 1, version: item.version, model: "buffalo_l@1" };
    const stored = await ok("StoreFaces", { ...args, faces: [face(0, { x: 0.1 }), face(1, { x: 0.6 })] });
    expect(stored.faces).toHaveLength(2);
    expect(stored.faces[0]).toMatchObject({ person_id: null, assigned_by: null });
    // Finish waits for every crop.
    const message = await err("Finish", { kind: "faces", ...args }, "invalid");
    expect(message).toContain(String(stored.faces[0].id));
    expect((await put(`/runner/face/${stored.faces[0].id}`, new Uint8Array([9, 9, 9, 9]))).status).toBe(400);
    expect((await put(`/runner/face/${stored.faces[0].id}`, new Uint8Array(300 * 1024))).status).toBe(413);
    expect((await put("/runner/face/99999")).status).toBe(404);
    for (const f of stored.faces) expect((await put(`/runner/face/${f.id}`)).status).toBe(200);
    await ok("Finish", { kind: "faces", ...args });
    expect(await photoRow(a)).toMatchObject({ face_state: "done", face_model: "buffalo_l@1" });
    expect((await ok("Claim", { kinds: ["faces"] })).items).toEqual([]);

    const { cookie } = await signIn("Vi", "viewer");
    const detail = (await J(await call("GET", `/api/photos/${a}`, undefined, cookie))) as PhotoDetail;
    expect(detail.faces).toEqual([
      { id: stored.faces[0].id, x: 0.1, y: 0.1, w: 0.2, h: 0.2, personId: null, personName: null, assignedBy: null },
      { id: stored.faces[1].id, x: 0.6, y: 0.1, w: 0.2, h: 0.2, personId: null, personName: null, assignedBy: null },
    ]);
    const crop = await call("GET", `/face/${stored.faces[0].id}`, undefined, cookie);
    expect(crop.status).toBe(200);
    expect(crop.headers.get("Cache-Control")).toContain("immutable");
    expect(new Uint8Array(await crop.arrayBuffer())).toEqual(JPEG);
    expect((await call("GET", `/face/${stored.faces[0].id}`)).status).toBe(401);
    expect((await call("GET", "/face/4242", undefined, cookie)).status).toBe(404);
  });

  it("validates faces: size, normalization, boxes and counts", async () => {
    const a = await seed("a");
    const [item] = (await ok("Claim", { kinds: ["faces"] })).items;
    const args = { photo_id: a, attempt: 1, version: item.version, model: "m" };
    const store = (faces: unknown[]) => err("StoreFaces", { ...args, faces }, "invalid");
    const good = face(0);
    expect(await store([{ ...good, embedding: btoa("short") }])).toContain("2048");
    const big = new Float32Array(512).fill(1);
    expect(await store([{ ...good, embedding: btoa(String.fromCharCode(...new Uint8Array(big.buffer))) }])).toContain("L2-normalized");
    expect(await store([{ ...good, embedding: "***" }])).toContain("base64");
    expect(await store([{ ...good, box: { x: 0.9, y: 0, w: 0.3, h: 0.1 } }])).toContain("past the image");
    expect(await store([{ ...good, det_score: 2 }])).toContain("det_score");
    expect(await store(Array.from({ length: 201 }, () => good))).toContain("at most 200");
    await err("StoreFaces", { ...args, faces: "x" }, "invalid");
    // A photo with no faces is a result too.
    expect((await ok("StoreFaces", { ...args, faces: [] })).faces).toEqual([]);
    await ok("Finish", { kind: "faces", ...args });
  });

  it("re-running a photo replaces its faces and keeps a user's decisions by box overlap", async () => {
    const a = await seed("a");
    const [f1, f2, f3] = await findFaces(a, [face(0, { x: 0.1 }), face(1, { x: 0.5 }), face(2, { x: 0.8, w: 0.1 })], "m1");
    const { cookie } = await signIn("Ed", "editor");
    const mum = (await J(await call("PATCH", `/api/faces/${f1}`, { newPerson: "Mum" }, cookie))).person;
    // f2 is rejected from Mum (after being given to her) and f3 only auto-assigned.
    await call("PATCH", `/api/faces/${f2}`, { personId: mum.id }, cookie);
    await call("PATCH", `/api/faces/${f2}`, { reject: true }, cookie);
    await ok("Assign", { assignments: [{ face_id: f3, person_id: mum.id, score: 0.7 }] });

    expect(await ok("RequeueFaces", { model: "m1" })).toEqual({ requeued: 0 });
    expect(await ok("RequeueFaces", { model: "m2" })).toEqual({ requeued: 1 });
    expect(await photoRow(a)).toMatchObject({ face_state: "pending", face_tries: 0 });
    const [item] = (await ok("Claim", { kinds: ["faces"] })).items;
    // The new model finds f1 a little to the right (IoU 0.67), f2 not at all, f3 where it was, and a new face.
    const stored = await ok("StoreFaces", {
      photo_id: a, attempt: 1, version: item.version, model: "m2",
      faces: [face(10, { x: 0.13 }), face(11, { x: 0.8, w: 0.1 }), face(12, { x: 0.3, y: 0.7 })],
    });
    const [n1, n3, n4] = stored.faces;
    expect(n1).toMatchObject({ person_id: mum.id, assigned_by: "user" });
    expect(n3).toMatchObject({ person_id: null, assigned_by: null }); // auto assignments are not carried
    expect(n4).toMatchObject({ person_id: null, assigned_by: null });
    for (const f of stored.faces) await put(`/runner/face/${f.id}`);
    await ok("Finish", { kind: "faces", photo_id: a, attempt: 1, version: item.version, model: "m2" });
    expect(await photoRow(a)).toMatchObject({ face_model: "m2" });

    const rows = await libraryRows<{ id: number; gone: number; person_id: number | null }>("SELECT id, gone, person_id FROM faces WHERE id IN (" + [f1, f2, f3].join(",") + ") ORDER BY id");
    expect(rows.map((r) => r.gone)).toEqual([1, 1, 1]);
    // f2's rejection went with it (no overlapping new face); n1 has none of its own.
    expect(await libraryRows("SELECT COUNT(*) AS n FROM face_rejections")).toEqual([{ n: 0 }]);
    const people = (await J(await call("GET", "/api/people", undefined, cookie))).people;
    expect(people).toMatchObject([{ id: mum.id, name: "Mum", faces: 1, coverFaceId: n1.id }]);
  });

  it("carries a user's rejection to the face that replaces it", async () => {
    const a = await seed("a");
    const [f1] = await findFaces(a, [face(0)]);
    const { cookie } = await signIn("Ed", "editor");
    const p = (await J(await call("PATCH", "/api/faces", { ids: [f1], newPerson: "Dad" }, cookie))).person;
    await call("PATCH", `/api/faces/${f1}`, { reject: true }, cookie);
    await ok("RequeueFaces", { model: "m9" });
    const [n1] = await findFaces(a, [face(5, { x: 0.11 })], "m9");
    expect(await libraryRows("SELECT face_id, person_id FROM face_rejections")).toEqual([{ face_id: n1, person_id: p.id }]);
    expect(await ok("Assign", { assignments: [{ face_id: n1, person_id: p.id, score: 0.9 }] })).toEqual({ applied: 0, skipped: [{ face_id: n1, reason: "user_assigned" }] });
  });
});

describe("the embedding sync", () => {
  async function five() {
    const ids: number[] = [];
    for (const n of ["a", "b", "c"]) {
      const p = await seed(n);
      ids.push(...(await findFaces(p, n === "a" ? [face(0), face(1, { x: 0.5 })] : [face(ids.length)])));
    }
    return ids;
  }

  it("pages in change order with a watermark, and a restart can start from nothing", async () => {
    const ids = await five();
    const seen: number[] = [];
    let since = "";
    let pages = 0;
    for (;;) {
      const r = await ok("PullFaces", { since, limit: 2 });
      pages++;
      expect(r.faces.length).toBeLessThanOrEqual(2);
      for (const f of r.faces) {
        seen.push(f.id);
        expect(Array.from(Uint8Array.from(atob(f.embedding), (c) => c.charCodeAt(0))).length).toBe(2048);
        expect(f).toMatchObject({ person_id: null, assigned_by: null, rejected: [] });
      }
      since = r.next;
      if (!r.more) break;
    }
    expect(pages).toBe(2);
    expect(seen).toEqual(ids);
    // Caught up: nothing, and the watermark stays.
    expect(await ok("PullFaces", { since, limit: 2 })).toEqual({ faces: [], next: since, more: false });
    await err("PullFaces", { since: "banana" }, "invalid");
    await err("PullFaces", { limit: 1001 }, "invalid");
  });

  it("gives each face its photo's date and where it came from, null when the photo has none", async () => {
    const dated = await seed("dated", { takenAt: "2019-07-04T12:34:56Z", source: "media_info" });
    const undated = await seed("undated", { takenAt: null });
    const [a] = await findFaces(dated, [face(0)]);
    const [b] = await findFaces(undated, [face(1)]);
    const faces = (await ok("PullFaces", { since: "", embeddings: false })).faces;
    expect(faces.find((f: any) => f.id === a)).toMatchObject({ taken_at: "2019-07-04T12:34:56Z", taken_source: "media_info" });
    expect(faces.find((f: any) => f.id === b)).toMatchObject({ taken_at: null, taken_source: null });
  });

  it("sends a photo's faces again when its date changes, and not when it stays", async () => {
    const one = await seed("one", { takenAt: "2019-07-04T12:34:56Z", source: "media_info" });
    const two = await seed("two", { takenAt: "2019-07-04T12:34:56Z", source: "media_info" });
    const mine = await findFaces(one, [face(0), face(1, { x: 0.5 })]);
    const [other] = await findFaces(two, [face(2)]);
    const owner = await signIn("Owner", "owner");
    const order = (list: string[]) => call("PUT", "/api/date-order", { order: list }, owner.cookie);
    let { next } = await ok("PullFaces", { since: "", embeddings: false });

    // The same date from the same source: the order changed, the dates did not.
    expect((await order(["media_info"])).status).toBe(200);
    expect(await ok("PullFaces", { since: next, embeddings: false })).toEqual({ faces: [], next, more: false });

    // Now the upload time comes first: both photos are dated again, every face of them is sent once more.
    expect((await order(["modified"])).status).toBe(200);
    let r = await ok("PullFaces", { since: next, embeddings: false });
    expect(r.faces.map((f: any) => f.id).sort()).toEqual([...mine, other].sort());
    for (const f of r.faces) expect(f).toMatchObject({ taken_at: "2020-01-02T03:04:05Z", taken_source: "modified" });
    next = r.next;

    // Only one photo is re-dated: the new metadata of the other changes nothing.
    await libraryRows(`UPDATE photos SET date_exif_original = '2018-03-04T05:06:07Z' WHERE id = ${one}`);
    expect((await order(["exif_original", "modified"])).status).toBe(200);
    r = await ok("PullFaces", { since: next, embeddings: false });
    expect(r.faces.map((f: any) => f.id).sort()).toEqual([...mine].sort());
    for (const f of r.faces) expect(f).toMatchObject({ taken_at: "2018-03-04T05:06:07Z", taken_source: "exif_original" });
    next = r.next;

    // A render result that brings the first source in the order is a change; one that brings nothing new is not.
    await libraryRows(`UPDATE photos SET render_state = 'pending', thumb_state = 'unsupported', path_lower = '/p/two.heic' WHERE id = ${two}`);
    const claim = (await ok("Claim", { kinds: ["render"], limit: 5 })).items.find((i: any) => i.photo_id === two);
    for (const size of ["lg", "sm"]) expect((await put(`/runner/thumb/id:two/${size}?version=${claim.version}`)).status).toBe(200);
    await ok("Finish", { kind: "render", photo_id: two, attempt: claim.attempt, version: claim.version, exif_original: "2017-01-02T03:04:05" });
    r = await ok("PullFaces", { since: next, embeddings: false });
    expect(r.faces.map((f: any) => [f.id, f.taken_at, f.taken_source])).toEqual([[other, "2017-01-02T03:04:05Z", "exif_original"]]);
  });

  it("tells of user corrections, rejections and removed faces after the watermark, without embeddings when asked", async () => {
    const ids = await five();
    const { next } = await ok("PullFaces", { since: "" });
    const { cookie } = await signIn("Ed", "editor");
    const p = (await J(await call("PATCH", `/api/faces/${ids[0]}`, { newPerson: "Mum" }, cookie))).person;
    await call("PATCH", `/api/faces/${ids[0]}`, { reject: true }, cookie);
    await call("PATCH", `/api/faces/${ids[1]}`, { personId: p.id }, cookie);
    const r = await ok("PullFaces", { since: next, embeddings: false });
    expect(r.faces).toEqual([
      { id: ids[0], photo_id: expect.any(Number), person_id: null, assigned_by: "user", model: "m1", taken_at: expect.any(String), taken_source: "media_info", rejected: [p.id] },
      { id: ids[1], photo_id: expect.any(Number), person_id: p.id, assigned_by: "user", model: "m1", taken_at: expect.any(String), taken_source: "media_info", rejected: [] },
    ]);
    // A re-run of a photo shows as markers for the old faces and rows for the new.
    await ok("RequeueFaces", { model: "m2" });
    const photo = (await libraryRows<{ photo_id: number }>(`SELECT photo_id FROM faces WHERE id = ${ids[3]}`))[0].photo_id;
    await libraryRows(`UPDATE photos SET face_state = 'done' WHERE id != ${photo}`); // only this one is re-run here
    const [n] = await findFaces(photo, [face(40)], "m2");
    const after = await ok("PullFaces", { since: r.next });
    expect(after.faces.filter((f: any) => f.gone)).toContainEqual({ id: ids[3], gone: true });
    expect(after.faces.find((f: any) => f.id === n)).toMatchObject({ assigned_by: null });
  });

  it("keeps a page well under the memory limit", async () => {
    // 1000 faces of 2 KB: the largest page asked for.
    await seed("a");
    await libraryRows("SELECT 1");
    await runInDurableObject(libraryStub(), (_l, state) => {
      const blob = new Uint8Array(2048).buffer;
      for (let i = 0; i < 1200; i++) state.storage.sql.exec("INSERT INTO faces (photo_id, x, y, w, h, det_score, embedding, rev) VALUES (1, 0, 0, .1, .1, .9, ?, ?)", blob, i + 1);
    });
    const r = await ok("PullFaces", { since: "", limit: 1000 });
    expect(r.faces).toHaveLength(1000);
    expect(r.more).toBe(true);
    expect(JSON.stringify(r).length).toBeLessThan(3.2 * 1024 * 1024);
  });
});

describe("assign and clusters", () => {
  it("assigns automatically only to faces that are unassigned or auto-assigned, never over a user or a rejection", async () => {
    const [a, b, c, d] = [await seed("a"), await seed("b"), await seed("c"), await seed("d")];
    const [fa] = await findFaces(a, [face(0)]);
    const [fb] = await findFaces(b, [face(1)]);
    const [fc] = await findFaces(c, [face(2)]);
    const [fd] = await findFaces(d, [face(3)]);
    const { cookie } = await signIn("Ed", "editor");
    const mum = (await J(await call("PATCH", `/api/faces/${fa}`, { newPerson: "Mum" }, cookie))).person.id;
    const dad = (await J(await call("PATCH", `/api/faces/${fb}`, { newPerson: "Dad" }, cookie))).person.id;
    // fc: user says "not Mum" (so it sits unassigned, user-decided); fd: a rejection of Dad on an otherwise free face.
    await call("PATCH", `/api/faces/${fc}`, { personId: mum }, cookie);
    await call("PATCH", `/api/faces/${fc}`, { reject: true }, cookie);
    await libraryRows(`INSERT INTO face_rejections VALUES (${fd}, ${dad})`);
    const bad = await ok("Assign", {
      assignments: [
        { face_id: fa, person_id: dad, score: 0.9 }, // a user's
        { face_id: fc, person_id: dad, score: 0.9 }, // user-decided (not Mum)
        { face_id: fd, person_id: dad, score: 0.9 }, // rejected
        { face_id: fd, person_id: 99999, score: 0.9 },
        { face_id: 424242, person_id: dad, score: 0.9 },
      ],
    });
    expect(bad).toEqual({
      applied: 0,
      skipped: [
        { face_id: fa, reason: "user_assigned" }, { face_id: fc, reason: "user_assigned" }, { face_id: fd, reason: "rejected" },
        { face_id: fd, reason: "no_such_person" }, { face_id: 424242, reason: "no_such_face" },
      ],
    });
    // Free faces take it, and an auto assignment may be changed by a later one.
    expect(await ok("Assign", { assignments: [{ face_id: fd, person_id: mum, score: 0.61 }] })).toEqual({ applied: 1, skipped: [] });
    expect(await ok("Assign", { assignments: [{ face_id: fd, person_id: mum, score: 0.61 }] })).toMatchObject({ applied: 0 });
    expect(await ok("Assign", { assignments: [{ face_id: fd, person_id: dad, score: 0.5 }] })).toMatchObject({ applied: 0, skipped: [{ reason: "rejected" }] });
    const row = (await libraryRows(`SELECT person_id, assigned_by, assign_score FROM faces WHERE id = ${fd}`))[0];
    expect(row).toEqual({ person_id: mum, assigned_by: "auto", assign_score: 0.61 });
    await err("Assign", { assignments: [{ face_id: fd, person_id: mum, score: 3 }] }, "invalid");
    await err("Assign", { assignments: [{ face_id: fd }] }, "invalid");
  });

  it("makes people only of groups with five unassigned faces, and a repeat makes none", async () => {
    const ids: number[] = [];
    for (let i = 0; i < 9; i++) ids.push(...(await findFaces(await seed(`p${i}`), [face(i)])));
    const groups = [ids.slice(0, 5), ids.slice(5, 9) /* four */, ids.slice(0, 2) /* taken by the first */];
    const r = await ok("Clusters", { groups });
    expect(r.created).toHaveLength(1);
    expect(r.created[0].face_ids).toEqual(ids.slice(0, 5));
    expect(r.skipped).toEqual([{ index: 1, eligible: 4 }, { index: 2, eligible: 0 }]);
    const again = await ok("Clusters", { groups });
    expect(again.created).toEqual([]);
    expect(await libraryRows("SELECT COUNT(*) AS n FROM people")).toEqual([{ n: 1 }]);
    expect(await libraryRows(`SELECT COUNT(*) AS n FROM faces WHERE person_id = ${r.created[0].person_id} AND assigned_by = 'auto'`)).toEqual([{ n: 5 }]);
    // The same face twice in a group counts once.
    expect((await ok("Clusters", { groups: [[ids[5], ids[5], ids[6], ids[7], ids[8]]] })).created).toEqual([]);
    // A user-decided face is not clustered.
    const { cookie } = await signIn("Ed", "editor");
    await call("PATCH", `/api/faces/${ids[5]}`, { personId: r.created[0].person_id }, cookie);
    await call("PATCH", `/api/faces/${ids[5]}`, { reject: true }, cookie);
    expect((await ok("Clusters", { groups: [ids.slice(5, 9).concat(ids[0])] })).created).toEqual([]);
    await err("Clusters", { groups: [[1.5]] }, "invalid");
  });

  it("deletes an unnamed person that loses its faces, but not a named one", async () => {
    const ids: number[] = [];
    for (let i = 0; i < 5; i++) ids.push(...(await findFaces(await seed(`p${i}`), [face(i)])));
    const { created } = await ok("Clusters", { groups: [ids] });
    const { cookie } = await signIn("Ed", "editor");
    const mum = (await J(await call("PATCH", `/api/faces/${ids[0]}`, { newPerson: "Mum" }, cookie))).person.id;
    await call("PATCH", "/api/faces", { ids: ids.slice(1), personId: mum }, cookie);
    expect((await libraryRows("SELECT id FROM people ORDER BY id")).map((r) => r.id)).toEqual([mum]);
    expect(created[0].person_id).not.toBe(mum);
    await call("PATCH", "/api/faces", { ids, reject: true }, cookie);
    expect(await libraryRows("SELECT id, name, cover_face_id FROM people")).toEqual([{ id: mum, name: "Mum", cover_face_id: null }]);
  });
});

describe("the reassign pass", () => {
  it("is wanted after a correction, claimable once corrections go quiet, and finished or failed by attempt", async () => {
    const id = await seed("a");
    const [f] = await findFaces(id, [face(0)]);
    expect((await ok("Claim", { kinds: ["reassign"] })).items).toEqual([]);
    const { cookie } = await signIn("Ed", "editor");
    await call("PATCH", `/api/faces/${f}`, { newPerson: "Mum" }, cookie);
    const quiet = await ok("Claim", { kinds: ["reassign"] });
    expect(quiet.items).toEqual([]);
    expect(quiet.next_at).toBeGreaterThan(Date.now()); // not before the corrections stop
    expect((await status(cookie)).queues.reassign).toMatchObject({ ready: 0 });
    await libraryRows("UPDATE sync_state SET value = '0' WHERE key = 'reassign_after'");
    expect((await status(cookie)).queues.reassign).toMatchObject({ ready: 1 });
    const claim = await ok("Claim", { kinds: ["reassign"] });
    expect(claim.items).toEqual([{ kind: "reassign", attempt: 1, lease_until: expect.any(Number) }]);
    expect((await ok("Claim", { kinds: ["reassign"] })).items).toEqual([]); // leased
    const failed = await ok("Fail", { kind: "reassign", attempt: 1, error: "gpu busy" });
    expect(failed.state).toBe("pending");
    await libraryRows("UPDATE sync_state SET value = '0' WHERE key = 'reassign_after'");
    expect((await ok("Claim", { kinds: ["reassign"] })).items[0].attempt).toBe(2);
    // A correction during the pass keeps it wanted.
    await call("PATCH", `/api/faces/${f}`, { reject: true }, cookie);
    await ok("Finish", { kind: "reassign", attempt: 2 });
    await libraryRows("UPDATE sync_state SET value = '0' WHERE key = 'reassign_after'");
    expect((await ok("Claim", { kinds: ["reassign"] })).items).toHaveLength(1);
    await ok("Finish", { kind: "reassign", attempt: 1 });
    expect((await ok("Claim", { kinds: ["reassign"] })).items).toEqual([]);
  });

  it("keeps the lease apart from the quiet period of corrections made during the pass", async () => {
    const id = await seed("a");
    const [f] = await findFaces(id, [face(0)]);
    const { cookie } = await signIn("Ed", "editor");
    const quietOver = () => libraryRows("UPDATE sync_state SET value = '0' WHERE key = 'reassign_after'");
    const claimed = async () => (await ok("Claim", { kinds: ["reassign"] })).items;
    await call("PATCH", `/api/faces/${f}`, { newPerson: "Mum" }, cookie);
    await quietOver();
    expect(await claimed()).toHaveLength(1);
    // A correction during the pass: its quiet period ends, the lease does not, so no second claimer.
    await call("PATCH", `/api/faces/${f}`, { reject: true }, cookie);
    await quietOver();
    expect(await claimed()).toEqual([]);
    expect((await status(cookie)).queues.reassign).toMatchObject({ ready: 0, leased: 1 });
    // Extend works with corrections pending, and moves the lease.
    const e = await ok("Extend", { items: [{ kind: "reassign", attempt: 1 }], lease_s: 3600 });
    expect(e.stale).toEqual([]);
    expect(e.extended[0].lease_until).toBeGreaterThan(Date.now() + 3_000_000);
    // Finish keeps the pending correction wanted, claimable once its quiet period ends.
    await call("PATCH", `/api/faces/${f}`, { newPerson: "Dad" }, cookie);
    await ok("Finish", { kind: "reassign", attempt: 1 });
    expect(await claimed()).toEqual([]);
    expect((await ok("Claim", { kinds: ["faces"] })).reassign_ready).toBe(false);
    await quietOver();
    expect((await ok("Claim", { kinds: ["faces"] })).reassign_ready).toBe(true);
    expect(await claimed()).toHaveLength(1);
  });

  it("can be claimed again once the lease runs out, also for a lease an older build kept in reassign_after", async () => {
    const id = await seed("a");
    const [f] = await findFaces(id, [face(0)]);
    const { cookie } = await signIn("Ed", "editor");
    await call("PATCH", `/api/faces/${f}`, { newPerson: "Mum" }, cookie);
    await libraryRows("UPDATE sync_state SET value = '0' WHERE key = 'reassign_after'");
    expect((await ok("Claim", { kinds: ["reassign"], lease_s: 60 })).items).toHaveLength(1);
    await libraryRows("UPDATE sync_state SET value = '1' WHERE key = 'reassign_lease'");
    expect((await ok("Claim", { kinds: ["reassign"] })).items[0].attempt).toBe(2);
    // An old build's held pass: the lease sat in reassign_after and ran out like a quiet period.
    await libraryRows("UPDATE sync_state SET value = '0' WHERE key = 'reassign_lease'");
    await libraryRows("UPDATE sync_state SET value = ? WHERE key = 'reassign_after'", String(Date.now() + 60_000));
    expect((await ok("Claim", { kinds: ["reassign"] })).items).toEqual([]);
    await libraryRows("UPDATE sync_state SET value = '1' WHERE key = 'reassign_after'");
    expect((await ok("Claim", { kinds: ["reassign"] })).items[0].attempt).toBe(3);
  });
});

describe("the report and the runner's status", () => {
  it("is offline until it reports, then online for a while, and shows what it says", async () => {
    const { cookie } = await signIn("Vi", "viewer");
    expect((await status(cookie)).runner).toEqual({ online: false, seenAt: null, report: null, source: null, wantedSource: SOURCE_ID, selfUpdate: false, updateFailed: null });
    const report = { kinds: ["render", "faces"], models: { faces: "buffalo_l@1" }, working: { faces: 4 }, rate: { faces: 2.5 }, status: "busy" };
    await ok("Report", report);
    const s = await status(cookie);
    expect(s.runner).toMatchObject({ online: true, report });
    await err("Report", { kinds: "faces" }, "invalid");
    await libraryRows(`UPDATE runner_report SET reported_at = ${Date.now() - 120_000}`);
    expect((await status(cookie)).runner.online).toBe(false);
  });
});

describe("the socket", () => {
  const connect = () => socket("/runner/ws", bearer);

  it("answers calls with the same shapes as HTTP, and pings without a call", async () => {
    const a = await seed("a", { thumb: "unsupported" });
    const { ws, next } = await connect();
    ws.send("ping");
    expect(await next()).toBe("pong");
    ws.send(JSON.stringify({ id: 7, method: "Claim", args: { kinds: ["render"] } }));
    expect(JSON.parse((await next())!)).toMatchObject({ id: 7, result: { items: [{ photo_id: a }] } });
    ws.send(JSON.stringify({ id: 8, method: "Nope" }));
    expect(JSON.parse((await next())!)).toMatchObject({ id: 8, error: { code: "invalid" } });
    ws.send("not json");
    expect(JSON.parse((await next())!)).toMatchObject({ error: { code: "invalid" } });
    ws.close();
    const { cookie } = await signIn("Vi", "viewer");
    expect((await runnerFetch("/runner/ws")).status).toBe(426);
    expect((await call("GET", "/runner/ws", undefined, cookie)).status).toBe(401);
  });

  it("closes the old socket when a new one comes", async () => {
    const one = await connect();
    const two = await connect();
    for (let i = 0; i < 100 && !one.closed.length; i++) await new Promise((r) => setTimeout(r, 5));
    expect(one.closed).toEqual([{ code: 1000, reason: "replaced" }]);
    two.ws.send("ping");
    expect(await two.next()).toBe("pong");
    const { cookie } = await signIn("Vi", "viewer");
    expect((await status(cookie)).runner.online).toBe(true); // a live socket is online without any report
    two.ws.close();
  });

  it("pushes {\"wake\":true} when work appears: a thumbnail Dropbox could not make, a render finished, a correction, a retry", async () => {
    const { messages, next } = await connect();
    const wakes = () => messages.filter((m) => m === '{"wake":true}').length;
    const { cookie } = await signIn("Ed", "editor");

    // A correction wants a reassign pass.
    const a = await seed("a");
    const [f] = await findFaces(a, [face(0)]);
    await call("PATCH", `/api/faces/${f}`, { newPerson: "Mum" }, cookie);
    expect(await next(1)).toBe('{"wake":true}');
    const before = wakes();

    // A render finishing makes the faces claimable.
    const h = await seed("h", { thumb: "unsupported" });
    const [item] = (await ok("Claim", { kinds: ["render"] })).items;
    for (const size of ["lg", "sm"]) await put(`/runner/thumb/id:h/${size}?version=${item.version}`);
    await ok("Finish", { kind: "render", photo_id: h, attempt: 1, version: item.version });
    expect(wakes()).toBe(before + 1);

    // A retry from the status screen.
    await ok("Fail", { kind: "faces", photo_id: (await ok("Claim", { kinds: ["faces"] })).items[0].photo_id, attempt: 1, version: "h-h", error: "x", permanent: true });
    await call("POST", "/api/status/retry", undefined, cookie);
    await next(before + 2);
    expect(wakes()).toBe(before + 2);

    // Dropbox giving up on a file: the Library notes it for the runner (pushed at the end of the alarm that did it).
    await runInDurableObject(libraryStub(), async (l: Library) => {
      await (l as unknown as { thumbOutcome(r: unknown, s: string, e: string | null): Promise<void> }).thumbOutcome({ id: a, dropbox_id: "id:a", content_hash: "h-a" }, "unsupported", "x");
    });
    await runInDurableObject(libraryStub(), (l: Library) => l.alarm());
    await next(before + 3);
    expect(wakes()).toBe(before + 3);
  });
});

// The knobs tests turn are put back, and a wake left pending or a socket left open by an earlier test is forgotten.
beforeEach(() =>
  inLibrary((l) => {
    Object.assign(l, { waitMs: 25_000, requeueUnit: 5000, runnerWork: false });
    for (const ws of (l as unknown as { ctx: DurableObjectState }).ctx.getWebSockets("runner")) ws.close(1000, "test");
  }));

describe("RequeueFaces in batches", () => {

  it("requeues one batch in the call and the rest from the alarm, drawing the alarm on until it is done", async () => {
    const ids: number[] = [];
    for (const n of ["a", "b", "c", "d", "e", "f", "g"]) ids.push(await seed(n));
    await libraryRows("UPDATE photos SET face_state = 'done', face_model = 'old'");
    await seed("video", { kind: "video" });
    await inLibrary((l) => (l.requeueUnit = 3));

    expect(await ok("RequeueFaces", { model: "new" })).toEqual({ requeued: 3 });
    const drained = async () => {
      for (let i = 0; i < 200 && (await libraryRows("SELECT 1 FROM sync_state WHERE key = 'requeue_faces'")).length; i++) await new Promise((r) => setTimeout(r, 10));
    };
    const pending = () => libraryRows<{ n: number }>("SELECT COUNT(*) AS n FROM photos WHERE face_state = 'pending' AND kind = 'photo'").then((r) => r[0].n);
    // The rest is the alarm's, which runs with no Dropbox link at all.
    await drained();
    expect(await pending()).toBe(7);
    expect(await libraryRows("SELECT id FROM photos WHERE face_state = 'done'")).toEqual([]); // nothing left to do or done twice
    expect((await photoRow(ids[0])).face_model).toBe("old");
  });

  it("leaves photos already on the model alone, and a photo done with it meanwhile is not requeued", async () => {
    const a = await seed("a");
    const b = await seed("b");
    await libraryRows("UPDATE photos SET face_state = 'done', face_model = 'old'");
    await libraryRows("UPDATE photos SET face_model = 'new' WHERE id = ?", b);
    await inLibrary((l) => (l.requeueUnit = 1));
    expect(await ok("RequeueFaces", { model: "new" })).toEqual({ requeued: 1 });
    for (let i = 0; i < 200 && (await photoRow(a)).face_state !== "pending"; i++) await new Promise((r) => setTimeout(r, 10));
    expect((await photoRow(a)).face_state).toBe("pending");
    expect((await photoRow(b)).face_state).toBe("done");
  });
});

describe("GET /runner/wait", () => {
  const wait = async () => (await J(await runnerFetch("/runner/wait"))) as { wake: boolean };
  const idle = () => ok("Claim", { kinds: ["faces"] }); // what the runner does after it hears a wake

  it("needs the token", async () => {
    expect((await worker.fetch(new Request(`${ORIGIN}/runner/wait`), workerEnv)).status).toBe(401);
    expect((await worker.fetch(new Request(`${ORIGIN}/runner/wait`, { headers: { Authorization: "Bearer nope" } }), workerEnv)).status).toBe(401);
  });

  it("answers at once for a wake raised while nobody listened, until the runner claims", async () => {
    await seed("a");
    await libraryRows("UPDATE photos SET face_state = 'done', face_model = 'old'");
    await idle();
    expect(await ok("RequeueFaces", { model: "new" })).toEqual({ requeued: 1 });
    expect(await wait()).toEqual({ wake: true });
    expect(await wait()).toEqual({ wake: true }); // still pending: the runner has not claimed
    await idle();
    await inLibrary((l) => (l.waitMs = 60));
    expect(await wait()).toEqual({ wake: false }); // an idle runner does not spin
  });

  it("wakes an idle runner when a person is renamed or hidden", async () => {
    const a = await seed("a");
    const [f] = await findFaces(a, [face(0)]);
    const { cookie } = await signIn("Ed", "editor");
    const person = (await J(await call("PATCH", `/api/faces/${f}`, { newPerson: "Mum" }, cookie))).person.id as number;
    await idle(); // the runner claims after hearing the correction's wake, and sleeps
    await inLibrary((l) => (l.waitMs = 60));
    expect(await wait()).toEqual({ wake: false });
    expect((await call("PATCH", `/api/people/${person}`, { name: "Mother" }, cookie)).status).toBe(200);
    expect(await wait()).toEqual({ wake: true });
    await idle();
    expect((await call("PATCH", `/api/people/${person}`, { hidden: true }, cookie)).status).toBe(200);
    expect(await wait()).toEqual({ wake: true });
  });

  it("holds the request until work appears, and answers false at the deadline, leaving nothing behind", async () => {
    await seed("a");
    await libraryRows("UPDATE photos SET face_state = 'done', face_model = 'old'");
    await idle();
    const held = runnerFetch("/runner/wait").then(J);
    await new Promise((r) => setTimeout(r, 50));
    expect(await inLibrary((l) => (l as any).waiters.size)).toBe(1);
    await ok("RequeueFaces", { model: "new" });
    expect(await held).toEqual({ wake: true });
    expect(await inLibrary((l) => (l as any).waiters.size)).toBe(0);
    await idle();

    await inLibrary((l) => (l.waitMs = 60));
    const t0 = Date.now();
    expect(await wait()).toEqual({ wake: false });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(55);
    expect(await inLibrary((l) => (l as any).waiters.size)).toBe(0);
  });
});
