import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Library } from "../src/worker/library";
import type { PhotosResponse, Status } from "../src/shared/types";
import { alarmAt, allThumbs, call, fakeDropbox, file, fileInfo, libraryRows, libraryStub, link, page, reset, settle, signIn, workerEnv } from "./helpers";
import { err, JPEG, ok, photoRow, put, rpc, seed } from "./runner-helpers";

beforeEach(reset);

// "ftyp" at byte 4 is what the Worker takes for an MP4.
const mp4 = (n = 100): Uint8Array<ArrayBuffer> => {
  const b = new Uint8Array(new ArrayBuffer(n));
  b.set([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70], 0);
  for (let i = 8; i < n; i++) b[i] = i % 251;
  return b;
};
const video = (name: string, o: Parameters<typeof seed>[1] = {}) => seed(name, { thumb: "unsupported", kind: "video", path: `/v/${name}.mov`, ...o });
const upload = async (name: string, version: string, preview = true, bytes: Uint8Array<ArrayBuffer> = mp4()) => {
  expect((await put(`/runner/thumb/id:${name}/lg?version=${version}`)).status).toBe(200);
  expect((await put(`/runner/thumb/id:${name}/sm?version=${version}`)).status).toBe(200);
  if (preview) expect((await put(`/runner/preview/id:${name}?version=${version}`, bytes)).status).toBe(200);
};
const times = async (name: string) =>
  (await libraryRows("SELECT taken_at, taken_source, date_exif_original, exif_offset, date_gps, duration, preview, width, height, thumb_state FROM photos WHERE dropbox_id = ?", `id:${name}`))[0] as Record<string, any>;

describe("the video kind", () => {
  it("claims only videos, not trashed ones, and only when asked for", async () => {
    const a = await video("a");
    const heic = await seed("photo", { thumb: "unsupported" });
    const gone = await video("gone");
    await libraryRows("UPDATE photos SET trashed_at = '2024-01-01T00:00:00.000Z' WHERE id = ?", gone);
    expect((await ok("Claim", { kinds: ["render"], limit: 10 })).items.map((i: any) => i.kind + i.photo_id)).toEqual([`render${heic}`]);
    const claim = await ok("Claim", { kinds: ["video"], limit: 10 });
    expect(claim.items).toHaveLength(1);
    expect(claim.items[0]).toMatchObject({ kind: "video", photo_id: a, dropbox_id: "id:a", path: "/v/a.mov", size: 10, attempt: 1, version: "h-a" });
    // Photos are never queued for video work, though their column says pending.
    expect((await ok("Claim", { kinds: ["video"], limit: 10 })).items).toEqual([]);
  });

  it("takes the poster and preview, and records the length, size and recording time", async () => {
    const id = await video("a", { takenAt: null });
    const [item] = (await ok("Claim", { kinds: ["video"] })).items;
    const fin = { kind: "video", photo_id: id, attempt: 1, version: item.version, duration: 12.5, width: 1080, height: 1920, preview: true, recorded: "2023-05-06T07:08:09", recorded_offset: "-07:00" };
    await err("Finish", fin, "invalid"); // nothing uploaded
    expect((await put("/runner/preview/id:a?version=old", mp4())).status).toBe(409);
    expect((await put("/runner/preview/id:a?version=h-a", new Uint8Array(100))).status).toBe(400);
    expect((await put("/runner/preview/id:a?version=h-a", new Uint8Array(5 * 1024 * 1024))).status).toBe(413);
    expect((await put("/runner/preview/id:nope?version=h-a", mp4())).status).toBe(409);
    await upload("a", item.version, false);
    await err("Finish", fin, "invalid"); // it says there is a preview and there is none
    expect((await put("/runner/preview/id:a?version=h-a", mp4())).status).toBe(200);
    await err("Finish", { ...fin, recorded: "yesterday" }, "invalid");
    await err("Finish", { ...fin, recorded_offset: "7" }, "invalid");
    await err("Finish", { ...fin, width: undefined }, "invalid");
    await err("Finish", { ...fin, attempt: 2 }, "conflict");
    await ok("Finish", fin);
    expect(await times("a")).toMatchObject({
      thumb_state: "done", duration: 12.5, preview: 1, width: 1080, height: 1920,
      date_exif_original: "2023-05-06T07:08:09Z", exif_offset: "-07:00", taken_at: "2023-05-06T07:08:09Z", taken_source: "exif_original",
    });
    expect(await photoRow(id)).toMatchObject({ video_state: "done" });
    // Done: nothing more to claim, and a late upload is refused.
    expect((await ok("Claim", { kinds: ["video"] })).items).toEqual([]);
    expect((await put("/runner/preview/id:a?version=h-a", mp4())).status).toBe(409);
  });

  it("takes a UTC-only recording time as true UTC, and no preview or length as unknown", async () => {
    const id = await video("b", { takenAt: null });
    const [item] = (await ok("Claim", { kinds: ["video"] })).items;
    await upload("b", item.version, false);
    // An earlier preview of other content is removed when this file has none.
    await workerEnv.BUCKET.put("thumbs/id:b/preview.mp4", mp4(), { customMetadata: { version: "old" } });
    await ok("Finish", { kind: "video", photo_id: id, attempt: 1, version: item.version, width: 640, height: 360, recorded: "2023-05-06T07:08:09" });
    expect(await times("b")).toMatchObject({ duration: null, preview: null, date_exif_original: null, exif_offset: null, date_gps: "2023-05-06T07:08:09Z", taken_at: "2023-05-06T07:08:09Z", taken_source: "gps" });
    expect(await workerEnv.BUCKET.head("thumbs/id:b/preview.mp4")).toBeNull();
  });

  it("ranks the recording time as an EXIF original date, below media info and above the file name", async () => {
    const withInfo = await video("c", { takenAt: "2020-01-02T03:04:05Z", source: "media_info" });
    const named = await video("d", { takenAt: "2019-01-01T00:00:00Z", source: "filename" });
    const items = (await ok("Claim", { kinds: ["video"], limit: 2 })).items;
    for (const [name, id] of [["c", withInfo], ["d", named]] as const) {
      const item = items.find((i: any) => i.photo_id === id);
      await upload(name, item.version, false);
      await ok("Finish", { kind: "video", photo_id: id, attempt: 1, version: item.version, width: 10, height: 10, recorded: "2023-05-06T07:08:09", recorded_offset: "+02:00" });
    }
    expect(await times("c")).toMatchObject({ taken_source: "media_info", date_exif_original: "2023-05-06T07:08:09Z" });
    expect(await times("d")).toMatchObject({ taken_source: "exif_original", taken_at: "2023-05-06T07:08:09Z" });
  });

  it("stores the location the file gave only when the video has no position, and refuses a bad one", async () => {
    const a = await video("a");
    const b = await video("b");
    const c = await video("c");
    await libraryRows("UPDATE photos SET lat = 10, lon = 20 WHERE id = ?", b);
    const items = (await ok("Claim", { kinds: ["video"], limit: 3 })).items;
    const fin = async (name: string, id: number, extra: Record<string, unknown>) => {
      const item = items.find((i: any) => i.photo_id === id);
      await upload(name, item.version, false);
      return { kind: "video", photo_id: id, attempt: 1, version: item.version, width: 10, height: 10, ...extra };
    };
    await err("Finish", await fin("a", a, { lat: 91, lon: 0 }), "invalid");
    await err("Finish", await fin("a", a, { lat: 1 }), "invalid"); // both or neither
    await ok("Finish", await fin("a", a, { lat: 37.3349, lon: -122.009 }));
    await ok("Finish", await fin("b", b, { lat: 37.3349, lon: -122.009 }));
    await ok("Finish", await fin("c", c, { lat: 0, lon: 0 })); // 0,0 is unknown
    const pos = async (id: number) => (await libraryRows("SELECT lat, lon FROM photos WHERE id = ?", id))[0];
    expect(await pos(a)).toEqual({ lat: 37.3349, lon: -122.009 });
    expect(await pos(b)).toEqual({ lat: 10, lon: 20 });
    expect(await pos(c)).toEqual({ lat: null, lon: null });
    const { cookie } = await signIn("Vi", "viewer");
    const near = (await (await call("GET", "/api/map?zoom=0", undefined, cookie)).json()) as { total: number };
    expect(near.total).toBe(2);
  });

  it("waits and fails like a render, shows in the status, and is retried from it", async () => {
    const id = await video("a");
    const { cookie } = await signIn("Ow", "owner");
    const status = async () => (await (await call("GET", "/api/status", undefined, cookie)).json()) as Status;
    expect((await status()).queues.video).toEqual({ ready: 1, leased: 0, waiting: 0, failed: 0 });
    let [item] = (await ok("Claim", { kinds: ["video"] })).items;
    expect((await status()).queues.video).toMatchObject({ ready: 0, leased: 1 });
    const failed = await ok("Fail", { kind: "video", photo_id: id, attempt: 1, version: item.version, error: "ffprobe: no video stream" });
    expect(failed).toMatchObject({ state: "pending" });
    expect((await status()).queues.video).toMatchObject({ waiting: 1 });
    await libraryRows("UPDATE photos SET video_after = 0");
    [item] = (await ok("Claim", { kinds: ["video"] })).items;
    expect(await ok("Fail", { kind: "video", photo_id: id, attempt: 2, version: item.version, error: "bad", permanent: true })).toMatchObject({ state: "failed" });
    const s = await status();
    expect(s.queues.video).toMatchObject({ failed: 1 });
    expect(s.failed).toEqual([{ id, path: "/v/a.mov", stage: "video", error: "bad" }]);
    expect((await ok("Claim", { kinds: ["video"] })).items).toEqual([]);
    expect((await call("POST", "/api/status/retry", undefined, cookie)).status).toBe(200);
    expect((await ok("Claim", { kinds: ["video"] })).items).toHaveLength(1);
  });

  it("starts again when the file's content changes, clearing what was known of the old one", async () => {
    await link();
    const fake = fakeDropbox(page([file("a", "/a.mov", "hash-1")], "c1"));
    fake.on.thumbs = allThumbs();
    fake.on.metadata = () => fileInfo();
    await runInDurableObject(libraryStub(), (l: Library) => l.requestSync());
    await settle();
    expect(await libraryRows("SELECT kind, thumb_state, video_state FROM photos")).toEqual([{ kind: "video", thumb_state: "unsupported", video_state: "pending" }]);
    const [item] = (await ok("Claim", { kinds: ["video"] })).items;
    await upload("a", item.version);
    await ok("Finish", { kind: "video", photo_id: item.photo_id, attempt: 1, version: item.version, duration: 3, width: 10, height: 20, preview: true });
    expect(await times("a")).toMatchObject({ duration: 3, preview: 1, thumb_state: "done" });
    fakeDropbox(page([file("a", "/a.mov", "hash-2")], "c2")).on.metadata = () => fileInfo();
    await runInDurableObject(libraryStub(), (l: Library) => l.requestSync());
    await settle();
    expect(await times("a")).toMatchObject({ duration: null, preview: null, width: null, thumb_state: "unsupported" });
    expect(await photoRow(item.photo_id)).toMatchObject({ video_state: "pending", video_tries: 0 });
    const [again] = (await ok("Claim", { kinds: ["video"] })).items;
    expect(again.version).toBe("hash-2");
    // The old claim's result and uploads are refused.
    await err("Finish", { kind: "video", photo_id: item.photo_id, attempt: 1, version: item.version, width: 1, height: 1 }, "conflict");
    expect((await put("/runner/preview/id:a?version=hash-1", mp4())).status).toBe(409);
  });

  it("deletes the preview with the thumbnails when a photo is purged", async () => {
    await link();
    const fake = fakeDropbox(page([file("a", "/a.mov", "h1")], "c1"));
    fake.on.metadata = () => fileInfo();
    await runInDurableObject(libraryStub(), (l: Library) => l.requestSync());
    await settle();
    const [item] = (await ok("Claim", { kinds: ["video"] })).items;
    await upload("a", item.version);
    await ok("Finish", { kind: "video", photo_id: item.photo_id, attempt: 1, version: item.version, width: 10, height: 20, preview: true });
    expect((await workerEnv.BUCKET.list()).objects.map((o) => o.key).sort()).toEqual(["thumbs/id:a/lg.jpg", "thumbs/id:a/preview.mp4", "thumbs/id:a/sm.jpg"]);
    await libraryRows("UPDATE photos SET deleted_at = ?", new Date(Date.now() - 8 * 86_400_000).toISOString());
    const purge = fakeDropbox(page([], "c2"));
    purge.on.metadata = () => fileInfo();
    await runInDurableObject(libraryStub(), (l: Library) => l.requestSync());
    await settle();
    expect(await libraryRows("SELECT COUNT(*) AS n FROM photos")).toEqual([{ n: 0 }]);
    expect((await workerEnv.BUCKET.list()).objects).toEqual([]);
    expect(await alarmAt()).toSatisfy((v: number | null) => v === null || v > Date.now());
  });

  it("is in the photo list with its length and whether it has a preview", async () => {
    const id = await video("a");
    const { cookie } = await signIn("Vi", "viewer");
    const list = async () => ((await (await call("GET", "/api/photos", undefined, cookie)).json()) as PhotosResponse).photos[0];
    expect(await list()).toMatchObject({ kind: "video", duration: null, preview: false });
    const [item] = (await ok("Claim", { kinds: ["video"] })).items;
    await upload("a", item.version);
    await ok("Finish", { kind: "video", photo_id: id, attempt: 1, version: item.version, duration: 61.2, width: 10, height: 20, preview: true });
    expect(await list()).toMatchObject({ kind: "video", duration: 61.2, preview: true, width: 10, height: 20 });
    expect(await rpc("Claim", { kinds: ["video", "caption"] })).toMatchObject({ error: { code: "invalid" } });
  });
});

describe("GET /thumb/{id}/{version}/preview", () => {
  const clip = mp4(1000);
  const setup = async () => {
    const id = await video("a");
    const [item] = (await ok("Claim", { kinds: ["video"] })).items;
    await upload("a", item.version, true, clip);
    await ok("Finish", { kind: "video", photo_id: id, attempt: 1, version: item.version, width: 10, height: 20, preview: true });
    return (await signIn("Vi", "viewer")).cookie;
  };
  const get = async (path: string, cookie: string | null, range?: string) => {
    const { default: worker } = await import("../src/worker/index");
    return worker.fetch(new Request(`https://photos.test${path}`, { headers: { ...(cookie ? { Cookie: cookie } : {}), ...(range ? { Range: range } : {}) } }), workerEnv);
  };
  const bytes = async (r: Response) => new Uint8Array(await r.arrayBuffer());

  it("needs a session, and serves the clip whole with its type, length and cache rules", async () => {
    const cookie = await setup();
    expect((await get("/thumb/id:a/h-a/preview", null)).status).toBe(401);
    const res = (await get("/thumb/id:a/h-a/preview", cookie))!;
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("video/mp4");
    expect(res.headers.get("Accept-Ranges")).toBe("bytes");
    expect(res.headers.get("Content-Length")).toBe("1000");
    expect(res.headers.get("Cache-Control")).toBe("private, max-age=31536000, immutable");
    expect(await bytes(res)).toEqual(clip);
    const again = (await get("/thumb/id:a/h-a/preview", cookie))!;
    const etag = again.headers.get("ETag")!;
    await again.body?.cancel();
    const { default: worker } = await import("../src/worker/index");
    const cached = await worker.fetch(new Request("https://photos.test/thumb/id:a/h-a/preview", { headers: { Cookie: cookie, "If-None-Match": etag } }), workerEnv);
    expect(cached.status).toBe(304);
  });

  it("answers a byte range with 206 and Content-Range", async () => {
    const cookie = await setup();
    const part = async (range: string) => (await get("/thumb/id:a/h-a/preview", cookie, range))!;
    let r = await part("bytes=0-1");
    expect(r.status).toBe(206);
    expect(r.headers.get("Content-Range")).toBe("bytes 0-1/1000");
    expect(r.headers.get("Content-Length")).toBe("2");
    expect(r.headers.get("Accept-Ranges")).toBe("bytes");
    expect(r.headers.get("Content-Type")).toBe("video/mp4");
    expect(await bytes(r)).toEqual(clip.slice(0, 2));
    r = await part("bytes=990-");
    expect(r.headers.get("Content-Range")).toBe("bytes 990-999/1000");
    expect(await bytes(r)).toEqual(clip.slice(990));
    r = await part("bytes=-10");
    expect(r.headers.get("Content-Range")).toBe("bytes 990-999/1000");
    expect(await bytes(r)).toEqual(clip.slice(990));
    r = await part("bytes=500-5000"); // an end past the file is the end
    expect(r.status).toBe(206);
    expect(r.headers.get("Content-Range")).toBe("bytes 500-999/1000");
    expect((await bytes(r)).length).toBe(500);
    r = await part("bytes=-5000"); // a suffix longer than the file is all of it
    expect(r.headers.get("Content-Range")).toBe("bytes 0-999/1000");
    r = await part("bytes=0-"); // what Safari asks for first
    expect(r.status).toBe(206);
    expect(r.headers.get("Content-Range")).toBe("bytes 0-999/1000");
  });

  it("answers 416 for a range outside the clip, and the whole clip for a header it does not understand", async () => {
    const cookie = await setup();
    for (const range of ["bytes=1000-", "bytes=2000-3000", "bytes=-0", "bytes=10-5"]) {
      const r = (await get("/thumb/id:a/h-a/preview", cookie, range))!;
      expect(r.status, range).toBe(416);
      expect(r.headers.get("Content-Range"), range).toBe("bytes */1000");
      await r.body?.cancel();
    }
    for (const range of ["bytes=0-1,5-6", "items=0-1", "bytes=a-b", "bytes=-"]) {
      const r = (await get("/thumb/id:a/h-a/preview", cookie, range))!;
      expect(r.status, range).toBe(200);
      expect((await bytes(r)).length).toBe(1000);
    }
  });

  it("404s for a wrong version, an unknown video or a photo without a preview", async () => {
    const cookie = await setup();
    for (const path of ["/thumb/id:a/other/preview", "/thumb/id:zzz/h-a/preview"]) {
      const r = (await get(path, cookie))!;
      expect(r.status, path).toBe(404);
      await r.body?.cancel();
      expect((await get(path, cookie, "bytes=0-1"))!.status, path).toBe(404);
    }
    await video("none");
    expect((await get("/thumb/id:none/h-none/preview", cookie))!.status).toBe(404);
    // The sizes are still only sm and lg.
    expect((await get("/thumb/id:a/h-a/other", cookie))!.status).toBe(404);
  });
});

describe("the redirect to the original of a video", () => {
  it("keeps the Dropbox link for a few minutes, so that each range a player asks for does not call Dropbox", async () => {
    await link();
    const fake = fakeDropbox(page([file("a", "/a.mov", "h1"), file("p", "/p.jpg", "h2")], "c1"));
    fake.on.thumbs = allThumbs();
    fake.on.metadata = () => fileInfo();
    let n = 0;
    fake.on.link = () => new Response(JSON.stringify({ link: `https://dl.dropboxusercontent.com/temp/${++n}`, metadata: {} }));
    await runInDurableObject(libraryStub(), (l: Library) => l.requestSync());
    await settle();
    const { cookie } = await signIn("Vi", "viewer");
    const idOf = async (d: string) => (await libraryRows<{ id: number }>("SELECT id FROM photos WHERE dropbox_id = ?", d))[0].id;
    const original = async (d: string) => call("GET", `/api/photos/${await idOf(d)}/original`, undefined, cookie);
    const v1 = await original("id:a");
    const v2 = await original("id:a");
    expect(v1.status).toBe(302);
    expect(v1.headers.get("Cache-Control")).toBe("no-store");
    expect(v1.headers.get("Location")).toBe(v2.headers.get("Location"));
    expect(fake.all.filter((c) => c.route === "get_temporary_link")).toHaveLength(1);
    // A photo's link is made per click.
    expect((await original("id:p")).headers.get("Location")).not.toBe((await original("id:p")).headers.get("Location"));
  });
});

describe("waking the runner for videos", () => {
  it("counts a video waiting for its poster as work", async () => {
    await video("a");
    const res = await (await import("../src/worker/index")).default.fetch(new Request("https://photos.test/wake", { headers: { Authorization: "Bearer test-wake-token" } }), workerEnv);
    expect(await res.json()).toEqual({ wake: true, reason: "videos wait for their poster" });
  });
});

describe("the locate kind", () => {
  // A video already indexed (its poster made) whose position the migration queued to be read.
  const queued = async (name: string, o: Parameters<typeof seed>[1] = {}) => {
    const id = await video(name, o);
    await libraryRows("UPDATE photos SET thumb_state = 'done', video_state = 'done', locate_state = 'pending' WHERE id = ?", id);
    return id;
  };

  it("is never queued for a new video, a video waiting for its poster, a photo or a video in the bin", async () => {
    await video("new"); // video_state pending, locate_state its default
    const fresh = await video("fresh");
    await libraryRows("UPDATE photos SET video_state = 'done' WHERE id = ?", fresh); // done, but locate never queued
    const waiting = await video("waiting");
    await libraryRows("UPDATE photos SET locate_state = 'pending' WHERE id = ?", waiting); // video work still to do
    const photo = await seed("photo");
    await libraryRows("UPDATE photos SET locate_state = 'pending' WHERE id = ?", photo);
    const bin = await queued("bin");
    await libraryRows("UPDATE photos SET trashed_at = '2024-01-01T00:00:00.000Z' WHERE id = ?", bin);
    expect((await ok("Claim", { kinds: ["locate"], limit: 10 })).items).toEqual([]);
    const a = await queued("a");
    const claim = await ok("Claim", { kinds: ["locate"], limit: 10 });
    expect(claim.items).toHaveLength(1);
    expect(claim.items[0]).toMatchObject({ kind: "locate", photo_id: a, dropbox_id: "id:a", path: "/v/a.mov", size: 10, attempt: 1, version: "h-a" });
  });

  it("stores the position it reads, keeps one that is there, and finishes a video with no tag as done", async () => {
    const a = await queued("a");
    const b = await queued("b");
    const c = await queued("c");
    const d = await queued("d");
    await libraryRows("UPDATE photos SET lat = 10, lon = 20 WHERE id = ?", b);
    const items = (await ok("Claim", { kinds: ["locate"], limit: 10 })).items;
    const fin = (id: number, extra: Record<string, unknown>) => ({ kind: "locate", photo_id: id, attempt: 1, version: items.find((i: any) => i.photo_id === id).version, ...extra });
    await err("Finish", fin(a, { lat: 95, lon: 0 }), "invalid");
    await err("Finish", fin(a, { lon: 5 }), "invalid");
    await err("Finish", { ...fin(a, {}), attempt: 2 }, "conflict");
    await ok("Finish", fin(a, { lat: 37.3349, lon: -122.009 }));
    await ok("Finish", fin(b, { lat: 37.3349, lon: -122.009 }));
    await ok("Finish", fin(c, {}));
    await ok("Finish", fin(d, { lat: 0, lon: 0 }));
    const rows = await libraryRows("SELECT id, lat, lon, locate_state, thumb_state, video_state FROM photos ORDER BY id");
    expect(rows).toEqual([
      { id: a, lat: 37.3349, lon: -122.009, locate_state: "done", thumb_state: "done", video_state: "done" },
      { id: b, lat: 10, lon: 20, locate_state: "done", thumb_state: "done", video_state: "done" },
      { id: c, lat: null, lon: null, locate_state: "done", thumb_state: "done", video_state: "done" },
      { id: d, lat: null, lon: null, locate_state: "done", thumb_state: "done", video_state: "done" },
    ]);
    await err("Finish", fin(a, {}), "conflict"); // done: a second result is stale
    expect((await ok("Claim", { kinds: ["locate"], limit: 10 })).items).toEqual([]);
    expect((await workerEnv.BUCKET.list()).objects).toEqual([]);
  });

  it("waits and fails like the others, shows in the status, and is retried from it", async () => {
    const id = await queued("a");
    const { cookie } = await signIn("Ow", "owner");
    const status = async () => (await (await call("GET", "/api/status", undefined, cookie)).json()) as Status;
    expect((await status()).queues.locate).toEqual({ ready: 1, leased: 0, waiting: 0, failed: 0 });
    expect((await status()).queues.video).toMatchObject({ ready: 0 });
    let [item] = (await ok("Claim", { kinds: ["locate"] })).items;
    expect((await status()).queues.locate).toMatchObject({ ready: 0, leased: 1 });
    expect(await ok("Fail", { kind: "locate", photo_id: id, attempt: 1, version: item.version, error: "ffprobe: boom" })).toMatchObject({ state: "pending" });
    expect((await status()).queues.locate).toMatchObject({ waiting: 1 });
    await libraryRows("UPDATE photos SET locate_after = 0");
    [item] = (await ok("Claim", { kinds: ["locate"] })).items;
    expect(await ok("Fail", { kind: "locate", photo_id: id, attempt: 2, version: item.version, error: "gone", permanent: true })).toMatchObject({ state: "failed" });
    const s = await status();
    expect(s.queues.locate).toMatchObject({ failed: 1 });
    expect(s.failed).toEqual([{ id, path: "/v/a.mov", stage: "locate", error: "gone" }]);
    expect((await call("POST", "/api/status/retry", undefined, cookie)).status).toBe(200);
    expect((await ok("Claim", { kinds: ["locate"] })).items).toHaveLength(1);
  });

  it("can be released and extended like the other kinds, and wakes the runner", async () => {
    await queued("a");
    const [item] = (await ok("Claim", { kinds: ["locate"] })).items;
    const claim = { kind: "locate", photo_id: item.photo_id, attempt: 1, version: item.version };
    expect((await ok("Extend", { items: [claim] })).extended).toHaveLength(1);
    expect(await ok("Release", { items: [claim] })).toMatchObject({ released: 1, stale: [] });
    const res = await (await import("../src/worker/index")).default.fetch(new Request("https://photos.test/wake", { headers: { Authorization: "Bearer test-wake-token" } }), workerEnv);
    expect(await res.json()).toEqual({ wake: true, reason: "videos wait for their location" });
  });

  it("is settled when the file's content changes: the video's own work reports the location then", async () => {
    await link();
    const fake = fakeDropbox(page([file("a", "/a.mov", "hash-1")], "c1"));
    fake.on.thumbs = allThumbs();
    fake.on.metadata = () => fileInfo();
    await runInDurableObject(libraryStub(), (l: Library) => l.requestSync());
    await settle();
    const id = (await libraryRows<{ id: number }>("SELECT id FROM photos"))[0].id;
    expect(await photoRow(id)).toMatchObject({ locate_state: "done" }); // a new video is not queued
    await libraryRows("UPDATE photos SET video_state = 'done', locate_state = 'pending', locate_tries = 2, locate_after = 5, locate_error = 'x', lat = 1, lon = 2 WHERE id = ?", id);
    fakeDropbox(page([file("a", "/a.mov", "hash-2")], "c2")).on.metadata = () => fileInfo();
    await runInDurableObject(libraryStub(), (l: Library) => l.requestSync());
    await settle();
    expect(await photoRow(id)).toMatchObject({ video_state: "pending", locate_state: "done", locate_tries: 0, locate_after: 0, locate_error: null, lat: null, lon: null });
  });
});
