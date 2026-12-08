import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Library } from "../src/worker/library";
import { Dropbox, type Entry } from "../src/worker/dropbox";
import { heicHead } from "./heic-fixture";
import type { FoldersResponse, PhotoDetail, PhotosResponse, Status } from "../src/shared/types";
import {
  alarmAt, allThumbs, call, deleted, fakeDropbox, file, fileInfo, fire, jpegWithExif, libraryRows, libraryStub, link, mediaInfo, notFound, page,
  pendingInfo, rateLimited, reset, settle, signIn, status, thumbBytes, thumbEntries, thumbFail, thumbOk, workerEnv,
} from "./helpers";

beforeEach(async () => {
  await reset();
  await link();
});

const sync = async () => {
  await runInDurableObject(libraryStub(), (l: Library) => l.requestSync());
  await settle();
};

// Lists `entries`, answering thumbnails and metadata as given (every thumbnail works, no media info, by default).
async function crawl(entries: Entry[], setup?: (fake: ReturnType<typeof fakeDropbox>) => void) {
  const fake = fakeDropbox(page(entries, "c1"));
  fake.on.thumbs = allThumbs();
  fake.on.metadata = () => fileInfo();
  setup?.(fake);
  await sync();
  return fake;
}

// Wakes the alarm for work that was put back in the queue.
const rerun = async () => {
  await runInDurableObject(libraryStub(), (_l: Library, state) => state.storage.setAlarm(Date.now()));
  await settle();
};
const row = async (id: string) => (await libraryRows(`SELECT * FROM photos WHERE dropbox_id = 'id:${id}'`))[0];
const decode = (b: ArrayBuffer) => new TextDecoder().decode(b);
const text = async (key: string) => decode(await (await workerEnv.BUCKET.get(key))!.arrayBuffer());
const keys = async () => (await workerEnv.BUCKET.list()).objects.map((o) => o.key).sort();
const big = (id: string, path: string) => ({ ...file(id, path), size: 30 * 1024 * 1024 });

describe("thumbnails", () => {
  it("writes the large and small JPEG for each photo, a few photos per call, and marks them done", async () => {
    const fake = await crawl(["a", "b", "c", "d", "e"].map((n) => file(n, `/p/${n}.jpg`)));
    const thumbCalls = fake.all.filter((c) => c.route === "get_thumbnail_batch");
    // Lanes claim three photos (six entries: large and small each) and the remaining two, side by side.
    expect(thumbCalls.map((c) => c.ids!.length)).toEqual([6, 4]);
    expect(thumbCalls[0].ids!.slice(0, 2)).toEqual(["id:a", "id:a"]);
    expect(await keys()).toEqual(["a", "b", "c", "d", "e"].flatMap((n) => [`thumbs/id:${n}/lg.jpg`, `thumbs/id:${n}/sm.jpg`]));
    expect(await text("thumbs/id:a/lg.jpg")).toBe(thumbBytes("id:a", "w2048h1536"));
    expect(await text("thumbs/id:a/sm.jpg")).toBe(thumbBytes("id:a", "w640h480"));
    expect((await workerEnv.BUCKET.head("thumbs/id:a/sm.jpg"))?.httpMetadata?.contentType).toBe("image/jpeg");
    expect(await status()).toMatchObject({ thumbs: { done: 5 }, meta: { done: 5 } });
  });

  it("asks Dropbox for a JPEG at the two sizes, by file id", async () => {
    const sent: unknown[] = [];
    await crawl([file("a", "/a.jpg")], (f) => {
      f.on.thumbs = (entries) => {
        sent.push(...entries);
        return allThumbs()(entries);
      };
    });
    expect(sent).toEqual([
      { path: "id:a", format: "jpeg", size: "w2048h1536", mode: "bestfit" },
      { path: "id:a", format: "jpeg", size: "w640h480", mode: "bestfit" },
    ]);
  });

  it("marks what Dropbox cannot convert unsupported and other failures failed, each with its reason", async () => {
    const fake = await crawl(
      [file("a", "/a.jpg"), file("h", "/h.heic"), file("c", "/c.jpg"), file("m", "/m.jpg"), file("o", "/o.jpg"), big("g", "/g.jpg"), file("v", "/v.mov")],
      (f) => {
        f.on.thumbs = allThumbs({
          "id:h": thumbFail("unsupported_extension"),
          "id:c": thumbFail("conversion_error"),
          "id:m": thumbFail("path", "not_found"),
          "id:o": thumbFail("other"), // Dropbox's own trouble, not a property of the file: it is tried again, not sent to the runner
        });
      },
    );
    expect(await row("a")).toMatchObject({ thumb_state: "done", error: null });
    expect(await row("h")).toMatchObject({ thumb_state: "unsupported", error: "thumbnail unsupported_extension" });
    expect(await row("c")).toMatchObject({ thumb_state: "unsupported", error: "thumbnail conversion_error" });
    expect(await row("m")).toMatchObject({ thumb_state: "failed", error: "thumbnail path/not_found" });
    expect(await row("o")).toMatchObject({ thumb_state: "failed", error: "thumbnail other" });
    // Over 20 MB is not even asked about; a video has no thumbnail to ask for.
    expect(await row("g")).toMatchObject({ thumb_state: "unsupported" });
    expect((await row("g")).error).toContain("20 MB");
    expect(await row("v")).toMatchObject({ thumb_state: "unsupported", error: null });
    expect(fake.all.flatMap((c) => (c.route === "get_thumbnail_batch" ? c.ids! : []))).not.toContain("id:g");
    expect(await keys()).toEqual(["thumbs/id:a/lg.jpg", "thumbs/id:a/sm.jpg"]);
  });

  it("fetches again when the content changes, replacing the old thumbnails", async () => {
    const fake = await crawl([file("a", "/a.jpg", "h1")]);
    fake.on.thumbs = (entries) => thumbEntries(entries.map((e) => ({ ...thumbOk(e.path, e.size), thumbnail: btoa(`new ${e.size}`) })));
    fake.on.metadata = () => fileInfo();
    const again = fakeDropbox(page([file("a", "/a.jpg", "h2")], "c2"));
    again.on.thumbs = fake.on.thumbs;
    again.on.metadata = fake.on.metadata;
    await sync();
    expect((await row("a")).content_hash).toBe("h2");
    expect(again.all.filter((c) => c.route === "get_thumbnail_batch")).toHaveLength(1);
    expect(await text("thumbs/id:a/lg.jpg")).toBe("new w2048h1536");
    expect(await text("thumbs/id:a/sm.jpg")).toBe("new w640h480");
  });

  it("removes old thumbnails when the new content cannot be converted", async () => {
    await crawl([file("a", "/a.jpg", "h1")]);
    const again = fakeDropbox(page([file("a", "/a.jpg", "h2")], "c2"));
    again.on.thumbs = allThumbs({ "id:a": thumbFail("unsupported_image") });
    again.on.metadata = () => fileInfo();
    await sync();
    expect(await row("a")).toMatchObject({ thumb_state: "unsupported" });
    expect(await keys()).toEqual([]);
  });

  it("splits a batch whose reply is over the cap into single photos", async () => {
    const fake = await crawl([file("a", "/a.jpg"), file("b", "/b.jpg")], (f) => {
      f.on.thumbs = (entries) => (entries.length > 2 ? new Response("x".repeat(7 * 1024 * 1024)) : allThumbs()(entries));
    });
    expect(fake.all.filter((c) => c.route === "get_thumbnail_batch").map((c) => c.ids!.length)).toEqual([4, 2, 2]);
    expect(await status()).toMatchObject({ thumbs: { done: 2 } });
  });

  it("deletes thumbnails when a tombstoned photo is purged", async () => {
    await crawl([file("a", "/a.jpg"), file("b", "/b.jpg")]);
    const del = fakeDropbox(page([deleted("/a.jpg")], "c2"));
    del.on.thumbs = allThumbs();
    del.on.metadata = () => fileInfo();
    await sync();
    expect(await keys()).toHaveLength(4); // tombstoned, kept for the grace period
    await libraryRows("UPDATE photos SET deleted_at = ? WHERE dropbox_id = 'id:a'", new Date(Date.now() - 8 * 86_400_000).toISOString());
    const purge = fakeDropbox(page([], "c3"));
    purge.on.thumbs = allThumbs();
    await sync();
    expect(await row("a")).toBeUndefined();
    expect(await keys()).toEqual(["thumbs/id:b/lg.jpg", "thumbs/id:b/sm.jpg"]);
    expect(await libraryRows("SELECT COUNT(*) AS n FROM r2_trash")).toEqual([{ n: 0 }]);
  });

  it("deletes thumbnails when an exclude prefix is added", async () => {
    await crawl([file("a", "/Keep/a.jpg"), file("b", "/Skip/b.jpg"), file("c", "/Skip/Deep/c.jpg")]);
    expect(await keys()).toHaveLength(6);
    const { cookie } = await signIn("Owner", "owner");
    await call("PUT", "/api/exclude-prefixes", { prefixes: ["/skip"] }, cookie);
    await settle();
    expect(await keys()).toEqual(["thumbs/id:a/lg.jpg", "thumbs/id:a/sm.jpg"]);
  });

  it("waits for Retry-After on a 429 instead of sleeping, then carries on", async () => {
    const fake = await crawl([file("a", "/a.jpg")], (f) => {
      f.on.thumbs = () => new Response("{}", { status: 429, headers: { "Retry-After": "120" } });
    });
    const t0 = Date.now();
    const at = (await alarmAt())!;
    expect(at - t0).toBeGreaterThan(100_000);
    expect(at - t0).toBeLessThan(130_000);
    // Metadata runs beside thumbnails, so it may already be done; only the thumbnails wait for Retry-After.
    expect(await row("a")).toMatchObject({ thumb_state: "pending" });
    expect((await status()).lastError).toContain("rate limit");
    fake.on.thumbs = allThumbs();
    await fire();
    expect(await row("a")).toMatchObject({ thumb_state: "done", meta_state: "done" });
    expect((await status()).lastError).toBeNull();
  });

  it("backs off when Dropbox is failing for everything, and then blames the photos at the head of the queue", async () => {
    const entries = ["a", "b", "c", "d", "e", "f"].map((n) => file(n, `/${n}.jpg`));
    await crawl(entries, (f) => {
      f.on.thumbs = () => new Response("down", { status: 503 });
    });
    expect((await status()).lastError).toContain("503");
    expect(await alarmAt()).toBeGreaterThan(Date.now());
    expect(await libraryRows("SELECT COUNT(*) AS n FROM photos WHERE thumb_state = 'pending'")).toEqual([{ n: 6 }]); // nothing blamed yet
    for (let i = 0; i < 5; i++) await fire();
    // Five rounds with nothing succeeding: the first three photos are marked failed (retryable), the rest go on.
    expect(await libraryRows("SELECT dropbox_id FROM photos WHERE thumb_state = 'failed' ORDER BY id")).toEqual(["a", "b", "c"].map((n) => ({ dropbox_id: `id:${n}` })));
    expect((await row("a")).error).toContain("503");
    expect(await row("e")).toMatchObject({ thumb_state: "pending" });
  });

  it("isolates a photo that always errors: the rest of its batch proceeds at once", async () => {
    const fake = await crawl(["a", "b", "bad", "d"].map((n) => file(n, `/${n}.jpg`)), (f) => {
      f.on.thumbs = (entries) => (entries.some((e) => e.path === "id:bad") ? new Response("boom", { status: 500 }) : allThumbs()(entries));
    });
    expect(await row("bad")).toMatchObject({ thumb_state: "failed" });
    expect((await row("bad")).error).toContain("500");
    expect(await status()).toMatchObject({ thumbs: { done: 3, failed: 1 }, lastError: null });
    // The batch, then one call per photo.
    expect(fake.all.filter((c) => c.route === "get_thumbnail_batch").map((c) => c.ids!.length)).toEqual([6, 2, 2, 2, 2]);
    expect(await alarmAt()).toBeNull(); // no backoff, nothing stalled
    // Retry from the status screen puts it back; it fails alone again without holding anything up.
    const editor = await signIn("Ed", "editor");
    fake.on.thumbs = allThumbs();
    await call("POST", "/api/status/retry", undefined, editor.cookie);
    await settle();
    expect(await row("bad")).toMatchObject({ thumb_state: "done" });
  });

  it("isolates a file whose metadata call always errors", async () => {
    await crawl(["a", "bad", "c"].map((n) => file(n, `/${n}.jpg`)), (f) => {
      f.on.metadata = (id) => (id === "id:bad" ? new Response("boom", { status: 500 }) : fileInfo(mediaInfo({ time: "2019-07-04T12:34:56Z" })));
    });
    expect(await row("bad")).toMatchObject({ meta_state: "failed" });
    expect((await row("bad")).meta_error).toContain("500");
    expect(await row("a")).toMatchObject({ meta_state: "done", taken_source: "media_info" });
    expect(await status()).toMatchObject({ meta: { done: 2, failed: 1 }, thumbs: { done: 3 } });
    expect(await alarmAt()).toBeNull();
  });
});

describe("one alarm", () => {
  it("does a listing page, then thumbnails, then metadata, in every alarm of a long crawl", async () => {
    const fake = fakeDropbox(
      page([file("a", "/a.jpg"), file("b", "/b.jpg")], "c1", true),
      page([file("c", "/c.jpg")], "c2", true),
      page([file("d", "/d.jpg")], "c3"),
    );
    fake.on.thumbs = allThumbs();
    fake.on.metadata = () => fileInfo();
    await sync();
    const routes = fake.all.map((c) => c.route).filter((r) => r !== "download"); // the looks at EXIF come in between
    // Thumbnails and metadata were fetched between the pages, not after the whole crawl.
    expect(routes.slice(0, 5)).toEqual(["list_folder", "get_thumbnail_batch", "get_metadata", "get_metadata", "list_folder/continue"]);
    expect(routes.indexOf("get_thumbnail_batch")).toBeLessThan(routes.lastIndexOf("list_folder/continue"));
    expect(await status()).toMatchObject({ crawling: false, photos: 4, thumbs: { done: 4 }, meta: { done: 4 } });
  });

  it("keeps listing while thumbnails and metadata are slow to drain, and coalesces sync requests", async () => {
    // Twenty photos need five thumbnail calls and two metadata units; a sync asked for meanwhile is one pass.
    const entries = Array.from({ length: 20 }, (_, i) => file(`p${i}`, `/p/${i}.jpg`));
    const fake = fakeDropbox(page(entries, "c1"), page([file("late", "/late.jpg")], "c2"));
    fake.on.thumbs = allThumbs();
    fake.on.metadata = () => fileInfo();
    await runInDurableObject(libraryStub(), async (l: Library) => {
      await l.requestSync();
      await l.requestSync();
      await l.requestSync();
    });
    await settle();
    await sync();
    expect(fake.all.filter((c) => c.route === "list_folder")).toHaveLength(1);
    expect(fake.all.filter((c) => c.route === "list_folder/continue")).toHaveLength(1);
    expect(await status()).toMatchObject({ photos: 21, thumbs: { done: 21 }, meta: { done: 21 } });
  });
});

describe("the work budget", () => {
  const entries = Array.from({ length: 10 }, (_, i) => file(`p${i}`, `/p/${i}.jpg`));
  const setup = () => {
    const fake = fakeDropbox(page(entries, "c1"));
    fake.on.thumbs = allThumbs();
    fake.on.metadata = () => fileInfo();
    return fake;
  };

  it("does one unit of each per alarm when the budget is spent at once, and many units when it is not", async () => {
    const fake = setup();
    await runInDurableObject(libraryStub(), async (l: Library, state) => {
      l.workBudgetMs = 0;
      await l.requestSync();
      await state.storage.deleteAlarm();
      await l.alarm(); // the listing, then one unit of each (one per thumbnail lane)
      expect(fake.all.filter((c) => c.route === "get_thumbnail_batch")).toHaveLength(3);
      expect(fake.all.filter((c) => c.route === "get_metadata")).toHaveLength(10);
      expect(await state.storage.getAlarm()).not.toBeNull();
      await state.storage.deleteAlarm();
      l.workBudgetMs = 20_000;
      await l.alarm(); // everything that is left, in one alarm
      expect(fake.all.filter((c) => c.route === "get_thumbnail_batch")).toHaveLength(4);
      expect(l.status()).toMatchObject({ thumbs: { done: 10 }, meta: { done: 10 } });
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it("stops the loop on a rate limit and re-arms for later, for thumbnails and metadata alike", async () => {
    const fake = setup();
    fake.on.thumbs = () => new Response("{}", { status: 429, headers: { "Retry-After": "90" } });
    fake.on.metadata = () => new Response("{}", { status: 429, headers: { "Retry-After": "90" } });
    await sync();
    const at = (await alarmAt())!;
    expect(at - Date.now()).toBeGreaterThan(60_000);
    expect(fake.all.filter((c) => c.route === "get_thumbnail_batch")).toHaveLength(3); // one per lane, none after
    expect(await status()).toMatchObject({ thumbs: { pending: 10 }, meta: { pending: 10 } });
  });
});

describe("capture time, place and size", () => {
  it("takes the time, GPS and dimensions from media info", async () => {
    await crawl([file("a", "/a.jpg"), file("v", "/v.mov"), file("n", "/n.jpg")], (f) => {
      f.on.metadata = (id) =>
        id === "id:a" ? fileInfo(mediaInfo({ time: "2019-07-04T12:34:56Z", width: 4000, height: 3000, lat: 47.6, lon: -122.3 }))
        : id === "id:v" ? fileInfo(mediaInfo({ kind: "video", time: "2018-01-01T00:00:01Z", width: 1920, height: 1080 }))
        : fileInfo(mediaInfo({ lat: 0, lon: 0 })); // no time, a (0, 0) fix
    });
    expect(await row("a")).toMatchObject({ meta_state: "done", taken_at: "2019-07-04T12:34:56Z", taken_source: "media_info", width: 4000, height: 3000, lat: 47.6, lon: -122.3 });
    expect(await row("v")).toMatchObject({ taken_at: "2018-01-01T00:00:01Z", taken_source: "media_info", width: 1920, height: 1080, lat: null, lon: null });
    expect(await row("n")).toMatchObject({ taken_at: "2020-01-02T03:04:05Z", taken_source: "modified", width: null, lat: null, lon: null });
  });

  it("falls back to a date in the file name, then to the upload time, and rejects impossible dates", async () => {
    const names: [string, string | null][] = [
      ["2019-07-04 12.34.56.jpg", "2019-07-04T12:34:56Z"],
      ["IMG_20190704_123456.jpg", "2019-07-04T12:34:56Z"],
      ["PXL_20190704_123456789.jpg", "2019-07-04T12:34:56Z"],
      ["Screenshot 2019-07-04 at 12.34.56.png", "2019-07-04T12:34:56Z"],
      ["Screenshot 2019-07-04 at 1.34.56 PM.png", "2019-07-04T13:34:56Z"],
      ["20190704_123456.jpg", "2019-07-04T12:34:56Z"],
      ["2019-07-04 beach.jpg", "2019-07-04T00:00:00Z"],
      ["IMG_20191340_123456.jpg", null], // month 13
      ["2019-02-30 10.00.00.jpg", null], // no 30th of February
      ["IMG_20190704_256000.jpg", null], // hour 25
      ["2099-01-01 10.00.00.jpg", null], // the future
      ["IMG_1234.jpg", null],
    ];
    await crawl(names.map(([name], i) => file(`f${i}`, `/Pics/${name}`)), (f) => {
      f.on.metadata = (id) => (id === "id:f0" ? fileInfo({ ".tag": "metadata", metadata: {} }) : fileInfo());
    });
    for (const [i, [name, expected]] of names.entries()) {
      const r = await row(`f${i}`);
      expect([name, r.taken_at, r.taken_source]).toEqual(expected ? [name, expected, "filename"] : [name, "2020-01-02T03:04:05Z", "modified"]);
    }
  });

  it("prefers media info over the file name", async () => {
    await crawl([file("a", "/IMG_20190704_123456.jpg")], (f) => {
      f.on.metadata = () => fileInfo(mediaInfo({ time: "2015-05-12T15:50:38Z" }));
    });
    expect(await row("a")).toMatchObject({ taken_at: "2015-05-12T15:50:38Z", taken_source: "media_info" });
  });

  it("leaves a photo pending while Dropbox is still working out its media info, then settles after the retry limit", async () => {
    let asked = 0;
    const fake = await crawl([file("a", "/IMG_20190704_123456.jpg"), file("b", "/b.jpg")], (f) => {
      f.on.metadata = (id) => {
        if (id === "id:b") return fileInfo(mediaInfo({ time: "2017-03-04T05:06:07Z" }));
        asked++;
        return pendingInfo();
      };
    });
    expect(await row("a")).toMatchObject({ meta_state: "pending", meta_tries: 1, taken_at: null });
    expect(await row("b")).toMatchObject({ meta_state: "done" });
    expect((await row("a")).meta_after).toBeGreaterThan(Date.now());
    expect(await alarmAt()).toBeGreaterThan(Date.now() + 5 * 60_000); // a later try, not a loop
    expect(asked).toBe(1);
    for (let i = 0; i < 3; i++) {
      await libraryRows("UPDATE photos SET meta_after = 0");
      await fire();
      expect(await row("a")).toMatchObject({ meta_state: "pending", meta_tries: i + 2 });
    }
    await libraryRows("UPDATE photos SET meta_after = 0");
    await fire();
    // The fifth answer is still pending: stop asking, and keep the best date there is.
    expect(await row("a")).toMatchObject({ meta_state: "done", taken_at: "2019-07-04T12:34:56Z", taken_source: "filename" });
    expect(asked).toBe(5);
    expect(await alarmAt()).toBeNull();
    expect(fake.all.filter((c) => c.ids?.[0] === "id:a")).toHaveLength(7); // five metadata calls, one thumbnail call, one look at the file's EXIF
  });

  it("asks at most three at a time", async () => {
    let live = 0;
    let peak = 0;
    const entries = Array.from({ length: 10 }, (_, i) => file(`p${i}`, `/p${i}.jpg`));
    await crawl(entries, (f) => {
      f.on.metadata = () => {
        live++;
        peak = Math.max(peak, live);
        return new Promise((done) => setTimeout(() => (live--, done(fileInfo())), 5));
      };
    });
    expect(await status()).toMatchObject({ meta: { done: 10 } });
    expect(peak).toBe(3);
  });

  it("marks a file Dropbox no longer has as failed", async () => {
    await crawl([file("a", "/a.jpg")], (f) => {
      f.on.metadata = () => notFound();
    });
    expect(await row("a")).toMatchObject({ meta_state: "failed", meta_error: "not found in Dropbox" });
  });
});

describe("the source chain: media info, EXIF, file name, the file's modified time, the upload time", () => {
  const withClient = (id: string, path: string, clientModified: string) => ({ ...file(id, path), client_modified: clientModified });

  it("uses the file's modified time ahead of the upload time, when it is plausible and not after the upload", async () => {
    await crawl([
      withClient("a", "/a.jpg", "2016-05-06T07:08:09Z"), // older than the upload (2020-01-02): a better guess
      withClient("b", "/b.jpg", "2021-01-01T00:00:00Z"), // after the upload: a wrong clock
      withClient("c", "/c.jpg", "1985-01-01T00:00:00Z"), // not plausible
      withClient("d", "/IMG_20190704_123456.jpg", "2016-05-06T07:08:09Z"), // the file name is better
      file("e", "/e.jpg"), // Dropbox sent none
    ]);
    expect(await row("a")).toMatchObject({ client_modified: "2016-05-06T07:08:09Z", taken_at: "2016-05-06T07:08:09Z", taken_source: "client_modified" });
    expect(await row("b")).toMatchObject({ client_modified: "2021-01-01T00:00:00Z", taken_at: "2020-01-02T03:04:05Z", taken_source: "modified" });
    expect(await row("c")).toMatchObject({ taken_at: "2020-01-02T03:04:05Z", taken_source: "modified" });
    expect(await row("d")).toMatchObject({ taken_at: "2019-07-04T12:34:56Z", taken_source: "filename" });
    expect(await row("e")).toMatchObject({ client_modified: null, taken_source: "modified" });
  });

  it("takes client_modified from get_metadata when the listing did not have it", async () => {
    await crawl([file("a", "/a.jpg")], (f) => {
      f.on.metadata = () => new Response(JSON.stringify({ ".tag": "file", client_modified: "2016-05-06T07:08:09Z" }));
    });
    expect(await row("a")).toMatchObject({ client_modified: "2016-05-06T07:08:09Z", taken_source: "client_modified" });
  });

  it("keeps every source apart, and a re-run keeps the EXIF dates found before and takes what Dropbox says now", async () => {
    const fake = await crawl([withClient("a", "/IMG_20190704_123456.jpg", "2016-05-06T07:08:09Z")], (f) => {
      f.on.metadata = () => fileInfo(mediaInfo({ time: "2015-05-12T15:50:38Z" }));
    });
    expect(await row("a")).toMatchObject({
      date_media_info: "2015-05-12T15:50:38Z", date_filename: "2019-07-04T12:34:56Z", client_modified: "2016-05-06T07:08:09Z",
      taken_at: "2015-05-12T15:50:38Z", taken_source: "media_info",
    });
    // The runner (or an earlier read) found an EXIF date; Dropbox now has no media info. The EXIF date outranks the rest.
    await libraryRows("UPDATE photos SET meta_state = 'pending', meta_after = 0, date_exif_original = '2014-01-01T00:00:00Z', exif_offset = '+01:00'");
    fake.on.metadata = () => fileInfo();
    await rerun();
    expect(await row("a")).toMatchObject({
      meta_state: "done", date_media_info: null, date_exif_original: "2014-01-01T00:00:00Z", exif_offset: "+01:00",
      taken_at: "2014-01-01T00:00:00Z", taken_source: "exif_original",
    });
  });

  it("counts the live photos by where their date came from", async () => {
    await crawl([withClient("a", "/a.jpg", "2016-05-06T07:08:09Z"), file("b", "/b.jpg"), file("c", "/c.jpg"), file("d", "/d.jpg")], (f) => {
      f.on.metadata = (id) => (id === "id:c" ? fileInfo(mediaInfo({ time: "2015-05-12T15:50:38Z" })) : fileInfo());
    });
    await libraryRows("UPDATE photos SET taken_source = NULL, taken_at = NULL WHERE dropbox_id = 'id:d'");
    await libraryRows("UPDATE photos SET deleted_at = '2026-12-01T00:00:00Z' WHERE dropbox_id = 'id:b'");
    expect((await status()).dates).toEqual({ client_modified: 1, media_info: 1, unknown: 1 });
    const plan = await libraryRows("EXPLAIN QUERY PLAN SELECT taken_source, COUNT(*) FROM photos WHERE deleted_at IS NULL GROUP BY 1");
    expect(JSON.stringify(plan)).toContain("photos_source");
  });
});

describe("EXIF read by the Worker", () => {
  const heads: { id: string; range: string | null }[] = [];
  const serve = (f: ReturnType<typeof fakeDropbox>, bytes: (id: string) => Uint8Array | Response) => {
    heads.length = 0;
    f.on.download = (id, range) => {
      heads.push({ id, range });
      const b = bytes(id);
      return b instanceof Response ? b : new Response(b as BodyInit, { status: 206 });
    };
  };

  it("reads the first 128 KB of every photo, and keeps its EXIF dates beside the others", async () => {
    await crawl([file("a", "/a.JPG"), file("b", "/b.jpeg"), file("c", "/c.jpg"), file("d", "/d.png"), file("e", "/e.jpg")], (f) => {
      f.on.metadata = (id) => (id === "id:c" ? fileInfo(mediaInfo({ time: "2015-05-12T15:50:38Z" })) : fileInfo());
      serve(f, (id) => (id === "id:e" ? jpegWithExif({}) : jpegWithExif({ original: "2019:07:04 12:34:56", little: id === "id:a" })));
    });
    expect(heads.map((h) => h.id).sort()).toEqual(["id:a", "id:b", "id:c", "id:d", "id:e"]); // the one with media info too
    expect(heads[0].range).toBe("bytes=0-131071");
    expect(await row("a")).toMatchObject({ taken_at: "2019-07-04T12:34:56Z", taken_source: "exif_original", date_exif_original: "2019-07-04T12:34:56Z" });
    expect(await row("b")).toMatchObject({ taken_at: "2019-07-04T12:34:56Z", taken_source: "exif_original" });
    expect(await row("c")).toMatchObject({ taken_at: "2015-05-12T15:50:38Z", taken_source: "media_info", date_exif_original: "2019-07-04T12:34:56Z" });
    expect(await row("d")).toMatchObject({ taken_source: "exif_original" });
    expect(await row("e")).toMatchObject({ meta_state: "done", taken_source: "modified" }); // no EXIF is no result
  });

  it("puts EXIF ahead of the file name and the file's modified time, and counts the call", async () => {
    await crawl([{ ...file("a", "/IMG_20190704_123456.jpg"), client_modified: "2016-05-06T07:08:09Z" }], (f) => {
      serve(f, () => jpegWithExif({ original: "2018:01:02 03:04:05" }));
    });
    expect(await row("a")).toMatchObject({ taken_at: "2018-01-02T03:04:05Z", taken_source: "exif_original" });
    const rate = JSON.parse((await libraryRows("SELECT value FROM sync_state WHERE key = 'rate_meta'"))[0].value as string) as { calls: number; photos: number }[];
    expect(rate.reduce((n, b) => n + b.calls, 0)).toBe(2);
    expect(rate.reduce((n, b) => n + b.photos, 0)).toBe(1);
  });

  it("reads no more than it asked for from a server that ignores Range, and handles an empty file", async () => {
    let sent = 0;
    await crawl([file("a", "/a.jpg"), file("b", "/b.jpg")], (f) => {
      serve(f, (id) => {
        if (id === "id:b") return new Response(null, { status: 416 });
        const head = jpegWithExif({ original: "2019:07:04 12:34:56" });
        const whole = new Uint8Array(5 * 1024 * 1024);
        whole.set(head);
        sent = whole.length;
        return new Response(whole, { status: 200 });
      });
    });
    expect(sent).toBeGreaterThan(128 * 1024);
    expect(await row("a")).toMatchObject({ taken_source: "exif_original", taken_at: "2019-07-04T12:34:56Z" });
    expect(await row("b")).toMatchObject({ meta_state: "done", taken_source: "modified" });
  });

  it("treats a failed read like a failed metadata call: the file is marked, and a retry works", async () => {
    const fake = await crawl([file("a", "/a.jpg"), file("b", "/b.jpg")], (f) => {
      serve(f, (id) => (id === "id:a" ? new Response("down", { status: 503 }) : id === "id:b" ? new Response("gone", { status: 409 }) : new Uint8Array()));
    });
    expect(await row("a")).toMatchObject({ meta_state: "failed", taken_source: null });
    expect((await row("a")).meta_error).toContain("503");
    expect(await row("b")).toMatchObject({ meta_state: "failed", meta_error: "not found in Dropbox" });
    serve(fake, () => jpegWithExif({ original: "2019:07:04 12:34:56" }));
    await libraryRows("UPDATE photos SET meta_state = 'pending', meta_error = NULL, meta_after = 0");
    await rerun();
    expect(await row("a")).toMatchObject({ meta_state: "done", taken_source: "exif_original" });
  });

  it("stops on a rate limit and leaves the file pending, to be tried again", async () => {
    const fake = await crawl([file("a", "/a.jpg")], (f) => {
      serve(f, () => rateLimited(7)());
    });
    expect(await row("a")).toMatchObject({ meta_state: "pending", taken_source: null });
    expect((await status()).lastError).toContain("rate limit");
    serve(fake, () => jpegWithExif({ original: "2019:07:04 12:34:56" }));
    await libraryRows("UPDATE sync_state SET value = '0' WHERE key = 'wait_until'");
    await fire();
    expect(await row("a")).toMatchObject({ meta_state: "done", taken_source: "exif_original" });
  });
});

describe("every source of a date, and the order between them", () => {
  const ORDER = ["media_info", "exif_original", "exif_digitized", "exif_modified", "gps", "filename", "client_modified", "modified"];
  const exif = () => jpegWithExif({
    original: "2019:07:04 12:34:56", digitized: "2019:07:04 12:34:57", time0: "2019:07:05 00:00:00", zoneOriginal: "+02:00", gpsDate: "2019:07:04", gpsTime: [10, 34, 55],
  });
  const seed = () => crawl([{ ...file("a", "/IMG_20180101_010101.jpg"), client_modified: "2016-05-06T07:08:09Z" }, file("b", "/b.jpg")], (f) => {
    f.on.metadata = (id) => (id === "id:a" ? fileInfo(mediaInfo({ time: "2015-05-12T15:50:38Z" })) : fileInfo());
    f.on.download = (id) => new Response((id === "id:a" ? exif() : new Uint8Array()) as BodyInit, { status: 206 });
  });

  it("stores all of them, and takes taken_at from the first in the default order", async () => {
    await seed();
    expect(await row("a")).toMatchObject({
      date_media_info: "2015-05-12T15:50:38Z", date_exif_original: "2019-07-04T12:34:56Z", date_exif_digitized: "2019-07-04T12:34:57Z",
      date_exif_modified: "2019-07-05T00:00:00Z", exif_offset: "+02:00", date_gps: "2019-07-04T10:34:55Z", date_filename: "2018-01-01T01:01:01Z",
      client_modified: "2016-05-06T07:08:09Z", taken_at: "2015-05-12T15:50:38Z", taken_source: "media_info",
    });
    expect(await row("b")).toMatchObject({ date_media_info: null, date_exif_original: null, date_gps: null, taken_at: "2020-01-02T03:04:05Z", taken_source: "modified" });
    const detail = await runInDurableObject(libraryStub(), (l: Library) => l.photo(1));
    expect(detail?.dates).toEqual({
      sources: {
        media_info: "2015-05-12T15:50:38Z", exif_original: "2019-07-04T12:34:56Z", exif_digitized: "2019-07-04T12:34:57Z", exif_modified: "2019-07-05T00:00:00Z",
        gps: "2019-07-04T10:34:55Z", filename: "2018-01-01T01:01:01Z", client_modified: "2016-05-06T07:08:09Z", modified: "2020-01-02T03:04:05Z",
      },
      exifOffset: "+02:00",
    });
  });

  it("re-dates every dated photo when the owner changes the order, with no call to Dropbox", async () => {
    const fake = await seed();
    const owner = await signIn("Owner", "owner");
    const editor = await signIn("Ed", "editor");
    expect((await call("PUT", "/api/date-order", { order: ["gps"] }, editor.cookie)).status).toBe(403);
    expect((await call("PUT", "/api/date-order", { order: ["nonsense"] }, owner.cookie)).status).toBe(400);
    expect((await call("PUT", "/api/date-order", { order: ["gps", "gps"] }, owner.cookie)).status).toBe(400);
    expect((await call("PUT", "/api/date-order", { order: "gps" }, owner.cookie)).status).toBe(400);
    const before = fake.all.length;
    // The ones left out follow in the default order, so the upload time is always last.
    const res = await call("PUT", "/api/date-order", { order: ["filename", "gps"] }, owner.cookie);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ order: ["filename", "gps", "media_info", "exif_original", "exif_digitized", "exif_modified", "client_modified", "modified"] });
    expect(fake.all.length).toBe(before);
    expect(await row("a")).toMatchObject({ taken_at: "2018-01-01T01:01:01Z", taken_source: "filename" });
    expect(await row("b")).toMatchObject({ taken_at: "2020-01-02T03:04:05Z", taken_source: "modified" });
    const s = (await (await call("GET", "/api/status", undefined, owner.cookie)).json()) as Status;
    expect(s.dateOrder.slice(0, 2)).toEqual(["filename", "gps"]);
    expect(s.dates).toEqual({ filename: 1, modified: 1 });
    // The timeline follows, and the order outlives the object: a photo found later is dated by it too.
    expect(((await (await call("GET", "/api/photos", undefined, owner.cookie)).json()) as PhotosResponse).photos.map((p) => [p.dropboxId, p.sortAt])).toEqual([["id:b", "2020-01-02T03:04:05Z"], ["id:a", "2018-01-01T01:01:01Z"]]);
    await call("PUT", "/api/date-order", { order: ["client_modified"] }, owner.cookie);
    expect(await row("a")).toMatchObject({ taken_source: "client_modified", taken_at: "2016-05-06T07:08:09Z" });
    await call("PUT", "/api/date-order", { order: [] }, owner.cookie);
    expect(((await (await call("GET", "/api/status", undefined, owner.cookie)).json()) as Status).dateOrder).toEqual(ORDER);
    expect(await row("a")).toMatchObject({ taken_source: "media_info" });
  });

  it("uses the order when the metadata comes in, and dates a photo again when it is renamed", async () => {
    await crawl([file("a", "/a.jpg")]);
    expect(await row("a")).toMatchObject({ taken_source: "modified", date_filename: null });
    const owner = await signIn("Owner", "owner");
    await call("PUT", "/api/date-order", { order: ["filename"] }, owner.cookie);
    fakeDropbox(page([file("a", "/2019-07-04 12.34.56.jpg")], "c2"));
    await sync();
    expect(await row("a")).toMatchObject({ date_filename: "2019-07-04T12:34:56Z", taken_at: "2019-07-04T12:34:56Z", taken_source: "filename" });
    fakeDropbox(page([file("a", "/renamed.jpg")], "c3"));
    await sync();
    expect(await row("a")).toMatchObject({ date_filename: null, taken_at: "2020-01-02T03:04:05Z", taken_source: "modified" });
  });

  it("lists by one source, only the photos that have it, with from and to on that source", async () => {
    await seed();
    await libraryRows("UPDATE photos SET date_gps = '2019-07-04T10:34:55Z' WHERE dropbox_id = 'id:b'");
    const { cookie } = await signIn("Vi", "viewer");
    const get = async (q: string) => ((await (await call("GET", `/api/photos${q}`, undefined, cookie)).json()) as PhotosResponse).photos.map((p) => [p.dropboxId, p.sortAt]);
    expect(await get("?sort=exif_original")).toEqual([["id:a", "2019-07-04T12:34:56Z"]]);
    expect(await get("?sort=gps")).toEqual([["id:b", "2019-07-04T10:34:55Z"], ["id:a", "2019-07-04T10:34:55Z"]]);
    expect(await get("?sort=media_info")).toEqual([["id:a", "2015-05-12T15:50:38Z"]]);
    expect(await get("?sort=client_modified")).toEqual([["id:a", "2016-05-06T07:08:09Z"]]);
    expect(await get("?sort=filename&from=2018-01-01&to=2018-01-02")).toEqual([["id:a", "2018-01-01T01:01:01Z"]]);
    expect(await get("?sort=filename&from=2018-01-02")).toEqual([]);
    expect(await get("?sort=exif_original&from=2019-07-04&to=2019-07-05")).toEqual([["id:a", "2019-07-04T12:34:56Z"]]);
    expect(await get("?sort=gps&to=2019-07-04T10:34:55Z")).toEqual([]); // to is exclusive
    // The date taken bounds the date taken: media info (2015) is the best date of a.
    expect(await get("?from=2019-01-01")).toEqual([["id:b", "2020-01-02T03:04:05Z"]]);
    for (const bad of ["modified", "taken_at", "server_modified; DROP TABLE photos", ""]) {
      if (bad) expect((await call("GET", `/api/photos?sort=${encodeURIComponent(bad)}`, undefined, cookie)).status).toBe(400);
    }
    const plan = await libraryRows("EXPLAIN QUERY PLAN SELECT * FROM photos WHERE deleted_at IS NULL AND date_gps IS NOT NULL ORDER BY date_gps DESC, id DESC LIMIT 5");
    expect(JSON.stringify(plan)).toContain("photos_date_gps");
  });
});

describe("EXIF of a HEIC, read beyond the first bytes", () => {
  it("makes ranged reads for the meta box and the Exif item when they are past the head, at most two", async () => {
    const head = heicHead();
    const reads: string[] = [];
    // A file of 200 KB with the fixture's ftyp and meta boxes, and its Exif item moved to 150000, past the first 128 KB.
    const file1 = new Uint8Array(200_000);
    file1.set(head.subarray(0, 0x1300)); // ftyp and meta (which ends at 0x123e)
    file1.set(head.subarray(25316, 25316 + 2396), 150_000);
    // The iloc says 0x62e4 (25316) for the Exif item: make it 150000.
    for (let i = 0; i + 4 < 0x1300; i++) if (file1[i] === 0 && file1[i + 1] === 0 && file1[i + 2] === 0x62 && file1[i + 3] === 0xe4) file1.set([0, 2, 0x49, 0xf0], i); // 150000
    await crawl([file("a", "/a.heic")], (f) => {
      f.on.download = (_id, range) => {
        reads.push(range ?? "");
        const [from, to] = range!.replace("bytes=", "").split("-").map(Number);
        return new Response(file1.slice(from, to + 1), { status: 206 });
      };
    });
    expect(reads).toEqual(["bytes=0-131071", "bytes=150000-152395"]);
    expect(await row("a")).toMatchObject({ date_exif_original: "2023-09-28T09:44:03Z", exif_offset: "+02:00", taken_source: "exif_original", meta_state: "done" });
  });

  it("gives up quietly on a file that is cut short, without failing its metadata", async () => {
    const reads: string[] = [];
    await crawl([file("a", "/a.heic")], (f) => {
      f.on.download = (_id, range) => {
        reads.push(range!);
        return new Response((range === "bytes=0-131071" ? heicHead().subarray(0, 5000) : new Uint8Array()) as BodyInit, { status: 206 });
      };
    });
    expect(reads).toEqual(["bytes=0-131071"]); // the file is short: what the head lacks is not there
    expect(await row("a")).toMatchObject({ meta_state: "done", date_exif_original: null, taken_source: "modified" });
  });
});

describe("sort by date added", () => {
  const get = async (query: string, cookie: string) => (await (await call("GET", `/api/photos${query}`, undefined, cookie)).json()) as PhotosResponse;
  const ids = (r: PhotosResponse) => r.photos.map((p) => p.dropboxId.slice(3));
  // Taken order is e, d, c, b, a (d and e have no taken date, so they sort by their upload time); added order is e, d, a, b, c.
  async function seed() {
    const added = { a: "2020-03-01T00:00:00Z", b: "2020-02-01T00:00:00Z", c: "2020-01-01T00:00:00Z", d: "2020-04-01T00:00:00Z", e: "2020-04-01T00:00:00Z" };
    const taken: Record<string, string> = { a: "2010-01-01T00:00:00Z", b: "2011-01-01T00:00:00Z", c: "2012-01-01T00:00:00Z" };
    await crawl(Object.entries(added).map(([n, at]) => ({ ...file(n, `/${n}.jpg`), server_modified: at })), (f) => {
      f.on.metadata = (id) => (taken[id.slice(3)] ? fileInfo(mediaInfo({ time: taken[id.slice(3)] })) : fileInfo());
    });
    return signIn("Vi", "viewer");
  }

  it("sorts by the date taken unless asked for the date added, and reports the key it sorted by as sortAt", async () => {
    const { cookie } = await seed();
    expect(ids(await get("", cookie))).toEqual(["e", "d", "c", "b", "a"]);
    expect(ids(await get("?sort=taken", cookie))).toEqual(["e", "d", "c", "b", "a"]);
    const added = await get("?sort=added", cookie);
    expect(ids(added)).toEqual(["e", "d", "a", "b", "c"]);
    expect(added.photos.map((p) => p.sortAt)).toEqual(["2020-04-01T00:00:00Z", "2020-04-01T00:00:00Z", "2020-03-01T00:00:00Z", "2020-02-01T00:00:00Z", "2020-01-01T00:00:00Z"]);
    expect(added.photos[2]).toMatchObject({ takenAt: "2010-01-01T00:00:00Z" });
    expect((await call("GET", "/api/photos?sort=newest", undefined, cookie)).status).toBe(400);
  });

  it("pages by keyset on the date added, ties by id, and filters on the date taken", async () => {
    const { cookie } = await seed();
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const res: PhotosResponse = await get(`?sort=added&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, cookie);
      seen.push(...ids(res));
      cursor = res.nextCursor;
    } while (cursor);
    expect(seen).toEqual(["e", "d", "a", "b", "c"]);
    // from and to bound what the sort is on: here the date added, February and March: a and b.
    expect(ids(await get("?sort=added&from=2020-02-01&to=2020-03-02", cookie))).toEqual(["a", "b"]);
    const plan = await libraryRows("EXPLAIN QUERY PLAN SELECT * FROM photos WHERE deleted_at IS NULL ORDER BY server_modified DESC, id DESC LIMIT 5");
    expect(JSON.stringify(plan)).toContain("photos_added");
  });
});

describe("GET /thumb", () => {
  const thumbPath = async (dropboxId: string, size: string) => {
    const [p] = await libraryRows<{ thumbVersion?: string; content_hash: string }>("SELECT content_hash FROM photos WHERE dropbox_id = ?", dropboxId);
    return `/thumb/${dropboxId}/${p.content_hash.slice(0, 16)}/${size}`;
  };

  it("needs a session and serves the R2 object, cached for good because the URL names the content", async () => {
    await crawl([file("a", "/a.jpg", "hash-1")]);
    const photos = (await (await call("GET", "/api/photos", undefined, (await signIn("Vi", "viewer")).cookie)).json()) as PhotosResponse;
    // The list gives the client everything it needs to build the URL.
    expect(photos.photos[0]).toMatchObject({ dropboxId: "id:a", thumbVersion: "hash-1" });
    const path = `/thumb/${"id:a"}/hash-1/sm`;
    expect(path).toBe(await thumbPath("id:a", "sm"));
    expect((await call("GET", path)).status).toBe(401);
    const { cookie } = await signIn("Vi2", "viewer");
    const res = await call("GET", path, undefined, cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/jpeg");
    expect(res.headers.get("Cache-Control")).toBe("private, max-age=31536000, immutable");
    expect(decode(await res.arrayBuffer())).toBe(thumbBytes("id:a", "w640h480"));
    expect(decode(await (await call("GET", "/thumb/id:a/hash-1/lg", undefined, cookie)).arrayBuffer())).toBe(thumbBytes("id:a", "w2048h1536"));
  });

  it("404s for a missing photo, a bad size or name, and an out-of-date version", async () => {
    await crawl([file("a", "/a.jpg", "hash-1"), file("h", "/h.heic")], (f) => {
      f.on.thumbs = allThumbs({ "id:h": thumbFail("unsupported_extension") });
    });
    const { cookie } = await signIn("Vi", "viewer");
    const get = (path: string) => call("GET", path, undefined, cookie).then((r) => r.status);
    expect(await get("/thumb/id:h/h1/sm")).toBe(404); // no thumbnail was made
    expect(await get("/thumb/id:nope/h1/sm")).toBe(404);
    expect(await get("/thumb/id:a/hash-1/xl")).toBe(404);
    expect(await get("/thumb/a/hash-1/sm")).toBe(404);
    expect(await get("/thumb/id:a/hash-0/sm")).toBe(404); // content has changed since that URL was made
    expect(await get("/thumb/id:a/hash-1/sm")).toBe(200);
    expect(await text("thumbs/id:a/sm.jpg")).toBe(thumbBytes("id:a", "w640h480"));
    expect((await workerEnv.BUCKET.head("thumbs/id:a/sm.jpg"))?.customMetadata).toEqual({ version: "hash-1" });
  });

  it("serves the new content's version after a change", async () => {
    await crawl([file("a", "/a.jpg", "hash-1")]);
    const again = fakeDropbox(page([file("a", "/a.jpg", "hash-2")], "c2"));
    await sync();
    const { cookie } = await signIn("Vi", "viewer");
    expect((await call("GET", "/thumb/id:a/hash-1/sm", undefined, cookie)).status).toBe(404);
    expect((await call("GET", "/thumb/id:a/hash-2/sm", undefined, cookie)).status).toBe(200);
    expect(again.all.some((c) => c.route === "get_thumbnail_batch")).toBe(true);
  });

  it("has an ETag from the content version, and answers 304 to a matching If-None-Match", async () => {
    await crawl([file("a", "/a.jpg", "hash-1")]);
    const { cookie } = await signIn("Vi", "viewer");
    const get = (etag?: string) => workerFetch("/thumb/id:a/hash-1/sm", { Cookie: cookie, ...(etag ? { "If-None-Match": etag } : {}) });
    const etag = (await get()).headers.get("ETag")!;
    expect(etag).toBe('"hash-1-sm"');
    const cached = await get(etag);
    expect(cached.status).toBe(304);
    expect(cached.headers.get("ETag")).toBe(etag);
    expect(cached.headers.get("Cache-Control")).toContain("immutable");
    expect((await get('"other"')).status).toBe(200);
    expect((await get(`W/${etag}`)).status).toBe(304);
    expect((await workerFetch("/thumb/id:a/hash-1/sm", { "If-None-Match": etag })).status).toBe(401); // 304 needs a session too
  });
});

async function workerFetch(path: string, headers: Record<string, string>): Promise<Response> {
  const { default: worker } = await import("../src/worker/index");
  return worker.fetch(new Request(`https://photos.test${path}`, { headers }), workerEnv);
}

describe("GET /api/photos", () => {
  async function dated() {
    const names = [["a", "/Trips/2019/a.jpg", "2019-03-15T10:00:00Z"], ["b", "/Trips/2019/b.jpg", "2019-03-15T11:00:00Z"], ["c", "/Trips/2020/c.jpg", "2020-01-31T23:59:59Z"],
      ["d", "/Trips/2020/d.jpg", "2020-02-01T00:00:00Z"], ["e", "/Home/e.jpg", "2021-06-01T08:00:00Z"]];
    await crawl(names.map(([n, p]) => file(n, p)), (f) => {
      f.on.metadata = (id) => fileInfo(mediaInfo({ time: names.find(([n]) => `id:${n}` === id)![2], width: 400, height: 300 }));
    });
  }
  const get = async (query: string, cookie: string) => (await (await call("GET", `/api/photos${query}`, undefined, cookie)).json()) as PhotosResponse;
  const ids = (r: PhotosResponse) => r.photos.map((p) => p.dropboxId.slice(3));

  it("filters by a half-open date range on the sort date", async () => {
    await dated();
    const { cookie } = await signIn("Vi", "viewer");
    expect(ids(await get("?from=2019-03-15&to=2019-03-16", cookie))).toEqual(["b", "a"]);
    expect(ids(await get("?from=2020-01-01&to=2020-02-01", cookie))).toEqual(["c"]);
    expect(ids(await get("?from=2020-02-01", cookie))).toEqual(["e", "d"]);
    expect(ids(await get("?to=2019-03-15T11:00:00Z", cookie))).toEqual(["a"]);
    expect(ids(await get("?from=2030-01-01", cookie))).toEqual([]);
    expect((await call("GET", "/api/photos?from=yesterday", undefined, cookie)).status).toBe(400);
    expect((await call("GET", "/api/photos?to=2020-13", undefined, cookie)).status).toBe(400);
  });

  it("combines range, prefix and keyset paging, and carries dimensions", async () => {
    await dated();
    const { cookie } = await signIn("Vi", "viewer");
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res: PhotosResponse = await get(`?prefix=/trips&from=2019-01-01&to=2021-01-01&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, cookie);
      seen.push(...ids(res));
      cursor = res.nextCursor;
      pages++;
    } while (cursor);
    expect(seen).toEqual(["d", "c", "b", "a"]);
    expect(pages).toBe(2);
    const all = await get("?prefix=/Trips/2019", cookie);
    expect(all.photos[0]).toMatchObject({ width: 400, height: 300, takenSource: "media_info", thumbState: "done", metaState: "done" });
    expect(ids(all)).toEqual(["b", "a"]);
  });

  it("takes several prefixes, and lists the photos under any of them", async () => {
    await dated();
    const { cookie } = await signIn("Vi", "viewer");
    expect(ids(await get("?prefix=/Home&prefix=/Trips/2019", cookie))).toEqual(["e", "b", "a"]);
    expect(ids(await get("?prefix=/Trips/2019&prefix=/trips/2020", cookie))).toEqual(["d", "c", "b", "a"]);
    expect(ids(await get("?prefix=/Home&prefix=/nowhere", cookie))).toEqual(["e"]);
    expect(ids(await get("?prefix=/Home&prefix=/Trips&from=2020-01-01&to=2021-01-01", cookie))).toEqual(["d", "c"]);
  });
});

describe("GET /api/photos/{id}", () => {
  it("returns the metadata, path, date and its source, GPS and states", async () => {
    await crawl([file("a", "/Pics/A.jpg")], (f) => {
      f.on.metadata = () => fileInfo(mediaInfo({ time: "2019-07-04T12:34:56Z", width: 40, height: 30, lat: 1.5, lon: 2.5 }));
    });
    const [{ id }] = await libraryRows<{ id: number }>("SELECT id FROM photos");
    const { cookie } = await signIn("Vi", "viewer");
    expect((await call("GET", `/api/photos/${id}`)).status).toBe(401);
    const photo = (await (await call("GET", `/api/photos/${id}`, undefined, cookie)).json()) as PhotoDetail;
    expect(photo).toMatchObject({
      id, path: "/Pics/A.jpg", kind: "photo", takenAt: "2019-07-04T12:34:56Z", takenSource: "media_info", sortAt: "2019-07-04T12:34:56Z",
      lat: 1.5, lon: 2.5, width: 40, height: 30, thumbState: "done", metaState: "done", serverModified: "2020-01-02T03:04:05Z", thumbError: null,
    });
    expect((await call("GET", "/api/photos/12345", undefined, cookie)).status).toBe(404);
  });
});

describe("GET /api/folders", () => {
  it("lists the child folders with the photos under each, from an index and without deleted rows", async () => {
    await crawl([
      file("a", "/Trips/2019/a.jpg"), file("b", "/Trips/2019/Spring/b.jpg"), file("c", "/Trips/2020/c.jpg"), file("d", "/Trips/d.jpg"),
      file("e", "/Home/e.jpg"), file("f", "/Home/Pets/f.jpg"), file("g", "/Tripsy/g.jpg"), file("r", "/root.jpg"), file("x", "/Trips/2019/x.jpg"),
    ]);
    await libraryRows("UPDATE photos SET deleted_at = '2022-01-01T00:00:00Z' WHERE dropbox_id = 'id:x'");
    const { cookie } = await signIn("Vi", "viewer");
    const get = async (q: string) => (await (await call("GET", `/api/folders${q}`, undefined, cookie)).json()) as FoldersResponse;
    expect((await get("")).folders).toEqual([
      { name: "Home", path: "/home", photos: 2 },
      { name: "Trips", path: "/trips", photos: 4 },
      { name: "Tripsy", path: "/tripsy", photos: 1 },
    ]);
    expect(await get("?prefix=/trips")).toEqual({
      prefix: "/trips",
      photos: 4,
      folders: [{ name: "2019", path: "/trips/2019", photos: 2 }, { name: "2020", path: "/trips/2020", photos: 1 }],
    });
    expect((await get("?prefix=/Trips/2019/")).folders).toEqual([{ name: "Spring", path: "/trips/2019/spring", photos: 1 }]);
    expect((await get("?prefix=/trips/2020")).folders).toEqual([]);
    expect((await call("GET", "/api/folders")).status).toBe(401);
  });
});

describe("GET /api/folders with many direct files", () => {
  it("steps over the photos sitting directly in a folder in one query, at the root and below it", async () => {
    const direct = Array.from({ length: 150 }, (_, i) => file(`d${i}`, `/Camera Uploads/${String(i).padStart(4, "0")}.jpg`));
    const root = Array.from({ length: 20 }, (_, i) => file(`r${i}`, `/${String(i).padStart(2, "0")}.jpg`));
    await crawl([...direct, ...root, file("s1", "/Camera Uploads/Old/s1.jpg"), file("s2", "/Camera Uploads/Old/deep/s2.jpg"), file("z", "/Camera Uploads/Zed/z.jpg"), file("o", "/Other/o.jpg"), file("e0", "/Other/😀😀/e0.jpg"), file("e1", "/Other/😀😀/a/e1.jpg")]);
    const { cookie } = await signIn("Vi", "viewer");
    const get = async (q: string) => (await (await call("GET", `/api/folders${q}`, undefined, cookie)).json()) as FoldersResponse;
    expect(await get("")).toEqual({
      prefix: "",
      photos: 176,
      folders: [{ name: "Camera Uploads", path: "/camera uploads", photos: 153 }, { name: "Other", path: "/other", photos: 3 }],
    });
    expect((await get("?prefix=/Camera Uploads")).folders).toEqual([
      { name: "Old", path: "/camera uploads/old", photos: 2 },
      { name: "Zed", path: "/camera uploads/zed", photos: 1 },
    ]);
    expect((await get("?prefix=/camera uploads/old")).folders).toEqual([{ name: "deep", path: "/camera uploads/old/deep", photos: 1 }]);
    expect((await get("?prefix=/other")).folders).toEqual([{ name: "😀😀", path: "/other/😀😀", photos: 2 }]);
    // A one-letter folder under a name of astral characters, which SQLite and JavaScript count differently.
    expect((await get("?prefix=/other/😀😀")).folders).toEqual([{ name: "a", path: "/other/😀😀/a", photos: 1 }]);
  });

  it("flags a list cut at the limit, and only then", async () => {
    const insert = (n: number) => libraryRows(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${n})
       INSERT INTO photos (dropbox_id, path_lower, path_display, rev, content_hash, size, server_modified, kind, thumb_state, meta_state)
       SELECT 'id:' || i, '/f' || printf('%05d', i) || '/a.jpg', '/F' || printf('%05d', i) || '/a.jpg', 'r', 'h', 10, '2020-01-02T03:04:05Z', 'photo', 'done', 'done' FROM n`,
    );
    const { cookie } = await signIn("Vi", "viewer");
    const get = async () => (await (await call("GET", "/api/folders", undefined, cookie)).json()) as FoldersResponse;
    await insert(1000);
    const exact = await get();
    expect(exact.folders).toHaveLength(1000);
    expect(exact.truncated).toBeUndefined();
    await libraryRows("INSERT INTO photos (dropbox_id, path_lower, path_display, rev, content_hash, size, server_modified, kind, thumb_state, meta_state) VALUES ('id:x', '/g/a.jpg', '/G/a.jpg', 'r', 'h', 10, '2020-01-02T03:04:05Z', 'photo', 'done', 'done')");
    const cut = await get();
    expect(cut.folders).toHaveLength(1000);
    expect(cut.truncated).toBe(true);
  });
});

describe("GET /api/photos/{id}/original", () => {
  it("redirects to a fresh Dropbox link and never caches it", async () => {
    const fake = await crawl([file("a", "/a.jpg")]);
    let n = 0;
    fake.on.link = () => new Response(JSON.stringify({ link: `https://dl.dropboxusercontent.com/temp/${++n}`, metadata: {} }));
    const [{ id }] = await libraryRows<{ id: number }>("SELECT id FROM photos");
    expect((await call("GET", `/api/photos/${id}/original`)).status).toBe(401);
    const { cookie } = await signIn("Vi", "viewer");
    const one = await call("GET", `/api/photos/${id}/original`, undefined, cookie);
    expect(one.status).toBe(302);
    expect(one.headers.get("Location")).toBe("https://dl.dropboxusercontent.com/temp/1");
    expect(one.headers.get("Cache-Control")).toBe("no-store");
    expect((await call("GET", `/api/photos/${id}/original`, undefined, cookie)).headers.get("Location")).toBe("https://dl.dropboxusercontent.com/temp/2");
    expect(fake.all.filter((c) => c.route === "get_temporary_link").map((c) => c.ids)).toEqual([["id:a"], ["id:a"]]);
  });

  it("answers 404 for an unknown photo or a file gone from Dropbox, and 503 when rate limited", async () => {
    const fake = await crawl([file("a", "/a.jpg")]);
    const [{ id }] = await libraryRows<{ id: number }>("SELECT id FROM photos");
    const { cookie } = await signIn("Vi", "viewer");
    expect((await call("GET", "/api/photos/999/original", undefined, cookie)).status).toBe(404);
    fake.on.link = () => notFound();
    expect((await call("GET", `/api/photos/${id}/original`, undefined, cookie)).status).toBe(404);
    fake.on.link = () => new Response("{}", { status: 429, headers: { "Retry-After": "5" } });
    expect((await call("GET", `/api/photos/${id}/original`, undefined, cookie)).status).toBe(503);
  });
});

describe("status and retry", () => {
  it("lists failures with their errors, bounded, and retry needs an editor or owner", async () => {
    const entries = Array.from({ length: 60 }, (_, i) => file(`f${i}`, `/f${i}.jpg`));
    const fail = Object.fromEntries(entries.map((e) => [e.id, thumbFail("path", "not_found")]));
    const fake = await crawl(entries, (f) => {
      f.on.thumbs = allThumbs(fail);
      f.on.metadata = (id) => (id === "id:f0" ? notFound() : fileInfo());
    });
    const owner = await signIn("Owner", "owner");
    const s = (await (await call("GET", "/api/status", undefined, owner.cookie)).json()) as Status;
    expect(s.thumbs).toEqual({ failed: 60 });
    expect(s.meta).toEqual({ failed: 1, done: 59 });
    expect(s.failed).toHaveLength(50);
    expect(s.failed[0]).toMatchObject({ stage: "thumbnail", path: "/f0.jpg", error: "thumbnail path/not_found" });
    expect(s.failed[1]).toMatchObject({ stage: "metadata", path: "/f0.jpg", error: "not found in Dropbox" });

    const viewer = await signIn("Vi", "viewer");
    expect((await call("POST", "/api/status/retry", undefined, viewer.cookie)).status).toBe(403);
    expect((await call("POST", "/api/status/retry")).status).toBe(401);
    expect(await status()).toMatchObject({ thumbs: { failed: 60 } });

    fake.on.thumbs = allThumbs();
    fake.on.metadata = () => fileInfo();
    const editor = await signIn("Ed", "editor");
    const res = await call("POST", "/api/status/retry", undefined, editor.cookie);
    expect(await res.json()).toEqual({ retried: 60 });
    await settle();
    expect(await status()).toMatchObject({ thumbs: { done: 60 }, meta: { done: 60 }, failed: [] });
  });

  it("lets an owner retry too", async () => {
    await crawl([file("a", "/a.jpg")], (f) => {
      f.on.thumbs = allThumbs({ "id:a": thumbFail("path", "not_found") });
    });
    const owner = await signIn("Owner", "owner");
    expect((await call("POST", "/api/status/retry", undefined, owner.cookie)).status).toBe(200);
  });
});

describe("a thumbnail call that keeps failing", () => {
  it("blames the photos at the head of the queue after the sixth failure, so the rest go on", async () => {
    await crawl([file("a", "/a.jpg"), file("b", "/b.jpg")], (f) => {
      f.on.thumbs = () => new Response("down", { status: 503 });
    });
    // The crawl's own alarm was failure one; each of these is another, and the sixth gives up on the head photos.
    for (let i = 0; i < 6; i++) {
      if ((await status()).thumbs.failed) break;
      await fire();
    }
    expect((await status()).thumbs.failed).toBe(2);
    expect(await row("a")).toMatchObject({ thumb_state: "failed" });
    expect((await row("a")).error).toContain("503");
  });
});

describe("a failing R2 clean-up", () => {
  const bucket = (failing: boolean) =>
    runInDurableObject(libraryStub(), (l: Library) => {
      const env = (l as unknown as { env: { BUCKET: R2Bucket } }).env;
      const real = ((env as unknown as { real?: R2Bucket }).real ??= env.BUCKET);
      env.BUCKET = failing ? new Proxy(real, { get: (t, k) => (k === "delete" ? () => Promise.reject(new Error("R2 is down")) : Reflect.get(t, k).bind(t)) }) : real;
    });
  afterEach(() => bucket(false));

  it("backs off without stopping indexing or re-arming the alarm for now, and finishes when R2 is back", async () => {
    await crawl([file("a", "/a.jpg")]);
    await bucket(true);
    await libraryRows("INSERT INTO r2_trash (dropbox_id) VALUES ('id:gone')");
    const fake = fakeDropbox(page([file("b", "/b.jpg")], "c2"));
    fake.on.thumbs = allThumbs();
    fake.on.metadata = () => fileInfo();
    await sync();
    expect(await row("b")).toMatchObject({ thumb_state: "done", meta_state: "done" }); // indexing ran despite the trash failure
    expect(await alarmAt()).toBeGreaterThan(Date.now() + 20_000);
    expect(await libraryRows("SELECT COUNT(*) AS n FROM r2_trash")).toEqual([{ n: 1 }]);

    // Well past the five failures it gives up on: still backing off, still indexing, nothing stopped.
    for (let i = 0; i < 7; i++) await fire();
    expect(await libraryRows("SELECT value FROM sync_state WHERE key = 'work_stopped'")).toEqual([]);
    expect(await alarmAt()).toBeGreaterThan(Date.now() + 20_000);
    await bucket(false);
    await fire();
    expect(await libraryRows("SELECT COUNT(*) AS n FROM r2_trash")).toEqual([{ n: 0 }]);
  });
});

describe("thumbnail lanes", () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => file(`p${i}`, `/p/${i}.jpg`));
  const slow = <T,>(v: T) => new Promise<T>((done) => setTimeout(() => done(v), 10));
  const batchCalls = (fake: ReturnType<typeof fakeDropbox>) => fake.all.filter((c) => c.route === "get_thumbnail_batch");

  it("runs three batches at once and never fetches a photo twice", async () => {
    let live = 0;
    let peak = 0;
    const fake = await crawl(many(20), (f) => {
      f.on.thumbs = async (entries) => {
        live++;
        peak = Math.max(peak, live);
        const res = await slow(allThumbs()(entries));
        live--;
        return res;
      };
    });
    expect(peak).toBe(3);
    const asked = batchCalls(fake).flatMap((c) => c.ids!.filter((_, i) => i % 2 === 0));
    expect(asked).toHaveLength(20);
    expect(new Set(asked).size).toBe(20);
    expect(await status()).toMatchObject({ thumbs: { done: 20 } });
    expect(await keys()).toHaveLength(40);
  });

  it("halts every lane on a rate limit and re-arms for Retry-After", async () => {
    const fake = await crawl(many(30), (f) => {
      f.on.thumbs = async () => slow(new Response("{}", { status: 429, headers: { "Retry-After": "120" } }));
      f.on.metadata = () => fileInfo();
    });
    expect(batchCalls(fake)).toHaveLength(3); // the lanes in flight when it hit; no fourth call
    expect((await alarmAt())! - Date.now()).toBeGreaterThan(100_000);
    expect(await status()).toMatchObject({ thumbs: { pending: 30 } });
    expect((await status()).lastError).toContain("rate limit");
  });

  it("keeps a failing photo from failing the photos in the other lanes", async () => {
    const fake = await crawl([...many(5), file("bad", "/bad.jpg"), ...["x", "y", "z"].map((n) => file(n, `/${n}.jpg`))], (f) => {
      f.on.thumbs = async (entries) => slow(entries.some((e) => e.path === "id:bad") ? new Response("boom", { status: 500 }) : allThumbs()(entries));
    });
    expect(await status()).toMatchObject({ thumbs: { done: 8, failed: 1 }, lastError: null });
    expect(await row("bad")).toMatchObject({ thumb_state: "failed" });
    expect(await alarmAt()).toBeNull();
    // Each photo asked about in a batch call, or alone after its batch failed: none more than twice.
    const asked = batchCalls(fake).flatMap((c) => c.ids!.filter((_, i) => i % 2 === 0));
    const times = new Map<string, number>();
    for (const id of asked) times.set(id, (times.get(id) ?? 0) + 1);
    expect(Math.max(...times.values())).toBeLessThanOrEqual(2);
  });

  it("is done only when both sizes are in R2", async () => {
    await crawl(many(7), (f) => {
      // Only the small size of p4 fails.
      f.on.thumbs = (entries) => thumbEntries(entries.map((e) => (e.path === "id:p4" && e.size === "w640h480" ? thumbFail("path", "not_found") : thumbOk(e.path, e.size))));
    });
    expect(await row("p4")).toMatchObject({ thumb_state: "failed" });
    expect(await keys()).not.toContain("thumbs/id:p4/lg.jpg");
    expect(await status()).toMatchObject({ thumbs: { done: 6, failed: 1 } });
  });

  it("reports photos a minute and the time of a Dropbox call and an R2 write", async () => {
    expect((await status()).rates).toEqual({ thumbs: { perMinute: null, dropboxMs: null, r2Ms: null }, meta: { perMinute: null, dropboxMs: null, r2Ms: null } });
    await crawl(many(12));
    const { thumbs, meta } = (await status()).rates;
    expect(thumbs.perMinute).toBeGreaterThan(0);
    expect(thumbs.perMinute).toBeLessThanOrEqual(12);
    expect(thumbs.dropboxMs).not.toBeNull();
    expect(thumbs.r2Ms).not.toBeNull();
    expect(meta.perMinute).toBeGreaterThan(0);
    expect(meta.dropboxMs).not.toBeNull();
    expect(meta.r2Ms).toBeNull();
  });
});

describe("a Dropbox token that cannot be opened", () => {
  it("shows in the status as the error, instead of staying linked with nothing wrong", async () => {
    await libraryRows("INSERT OR REPLACE INTO sync_state (key, value) VALUES ('refresh_token', 'not-sealed-with-this-key')");
    await sync();
    expect((await status()).lastError).toBeTruthy();
  });
});

describe("a crawl cut between a page and the flag", () => {
  it("keeps the next page wanted once the page is committed", async () => {
    const wanted = await runInDurableObject(libraryStub(), (l: Library, state) => {
      state.storage.sql.exec("DELETE FROM sync_state WHERE key = 'want_sync'");
      (l as unknown as { applyPage(p: unknown, gen: number | null): void }).applyPage({ entries: [], cursor: "c1", has_more: true }, 1);
      return state.storage.sql.exec("SELECT value FROM sync_state WHERE key = 'want_sync'").toArray();
    });
    expect(wanted).toEqual([{ value: "1" }]);
  });
});

describe("a metadata wait for content that has changed", () => {
  it("does not spend the new content's tries", async () => {
    await crawl([file("a", "/a.jpg")]);
    await libraryRows("UPDATE photos SET meta_state = 'pending', meta_tries = 0, meta_after = 0, rev = 'new', content_hash = 'new'");
    await runInDurableObject(libraryStub(), (l: Library) => {
      const stale = { id: 1, meta_tries: 3, content_hash: "old", rev: "old" };
      const pending = { ".tag": "file", media_info: { ".tag": "pending" } };
      (l as unknown as { metaOutcome(r: unknown, md: unknown, exif: null): void }).metaOutcome(stale, pending, null);
    });
    expect(await row("a")).toMatchObject({ meta_tries: 0, meta_after: 0 });
  });
});

describe("the Dropbox client", () => {
  it("asks for one access token when several calls find it stale together", async () => {
    const fake = fakeDropbox();
    fake.on.metadata = () => fileInfo();
    const dropbox = new Dropbox({ key: "k", secret: "s" }, "the-refresh-token");
    await Promise.all(Array.from({ length: 6 }, (_, i) => dropbox.metadata(`id:${i}`)));
    expect(fake.tokens).toHaveLength(1);
    expect(fake.all).toHaveLength(6);
  });
});

describe("a metadata call that keeps failing", () => {
  it("blames the photos at the head of the queue after the sixth failure, so the rest go on", async () => {
    await crawl(["a", "b", "c", "d", "e", "f"].map((n) => file(n, `/${n}.jpg`)), (f) => {
      f.on.metadata = () => new Response("down", { status: 503 });
    });
    for (let i = 0; i < 6; i++) {
      if ((await libraryRows("SELECT COUNT(*) AS n FROM photos WHERE meta_state = 'failed'"))[0].n) break;
      await libraryRows("UPDATE photos SET meta_after = 0");
      await fire();
    }
    expect(await libraryRows("SELECT dropbox_id FROM photos WHERE meta_state = 'failed' ORDER BY id")).toEqual(["a", "b", "c"].map((n) => ({ dropbox_id: `id:${n}` })));
    expect((await row("a")).meta_error).toContain("503");
    expect(await libraryRows("SELECT COUNT(*) AS n FROM photos WHERE meta_state = 'pending'")).toEqual([{ n: 3 }]); // the rest wait their turn
  });
});
