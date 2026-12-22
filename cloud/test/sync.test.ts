import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Library } from "../src/worker/library";
import type { PhotosResponse, Status } from "../src/shared/types";
import {
  alarmAt, call, cursorReset, deleted, fakeDropbox, file, fileInfo, fire, folder, libraryRows, libraryStub, link, page, rateLimited, raw, reset,
  revokedDropbox, serverError, settle, signIn, status,
} from "./helpers";

// These tests are about the listing; the fake Dropbox answers thumbnails and metadata with the defaults, and
// `calls` holds only the listing calls (photos.test.ts covers the rest).
beforeEach(async () => {
  await reset();
  await link();
});

const live = () => libraryRows<{ id: number; dropbox_id: string; path_lower: string }>(
  "SELECT id, dropbox_id, path_lower FROM photos WHERE deleted_at IS NULL ORDER BY dropbox_id",
);
const paths = async () => (await live()).map((r) => r.path_lower).sort();
const row = async (id: string) => (await libraryRows(`SELECT * FROM photos WHERE dropbox_id = 'id:${id}'`))[0];
// Asks for a sync (as a webhook or the cron would) and waits for it to finish or to wait for later.
const sync = async () => {
  await runInDurableObject(libraryStub(), (l: Library) => l.requestSync());
  await settle();
};

// A library that has finished its first listing of a, b and c.
async function seeded() {
  const fake = fakeDropbox(page([file("a", "/Pics/a.jpg"), file("b", "/Pics/Trip/b.jpg"), file("c", "/Pics/Trip/c.jpg")], "c1"));
  await sync();
  expect(fake.remaining()).toBe(0);
}

describe("the first crawl", () => {
  it("lists from the root, one page per alarm, keeping only media", async () => {
    const fake = fakeDropbox(
      page([folder("/Pics"), file("a", "/Pics/a.JPG"), file("n", "/Pics/notes.txt"), file("x", "/Pics/noext")], "c1", true),
      page([file("v", "/Pics/clip.MOV"), file("r", "/Pics/raw.dng"), file("d", "/Docs/scan.pdf")], "c2", true),
      page([file("h", "/Pics/h.heic")], "c3"),
    );
    // One alarm, one page: the alarm is armed again for the next, not looped on.
    await runInDurableObject(libraryStub(), async (l: Library, state) => {
      await l.requestSync();
      await state.storage.deleteAlarm();
      await l.alarm();
      expect(fake.calls).toEqual([{ route: "list_folder" }]);
      expect(await state.storage.getAlarm()).not.toBeNull();
      expect(l.status()).toMatchObject({ crawling: true, photos: 1, lastSyncAt: null });
    });
    await settle();

    expect(await paths()).toEqual(["/pics/a.jpg", "/pics/clip.mov", "/pics/h.heic", "/pics/raw.dng"]);
    expect(fake.calls).toEqual([{ route: "list_folder" }, { route: "list_folder/continue", cursor: "c1" }, { route: "list_folder/continue", cursor: "c2" }]);
    const s = await status();
    expect(s).toMatchObject({ crawling: false, photos: 4, deleted: 0, lastError: null, thumbs: { done: 3, unsupported: 1 }, meta: { done: 4 }, faces: { pending: 3 } }); // the video has no faces to wait for
    expect(s.lastSyncAt).toBeGreaterThan(0);
    expect((await row("v")).kind).toBe("video");
    expect((await row("a")).kind).toBe("photo");
    // No media info from the fake: the upload time stands in.
    expect(await row("a")).toMatchObject({ taken_at: "2020-01-02T03:04:05Z", taken_source: "modified" });
  });

  it("resumes an interrupted crawl from the saved cursor without duplicates", async () => {
    const fake = fakeDropbox(page([file("a", "/a.jpg"), file("b", "/b.jpg")], "c1", true), serverError());
    await sync();
    expect(await paths()).toEqual(["/a.jpg", "/b.jpg"]);
    expect((await status()).lastError).toContain("503");
    expect((await status()).crawling).toBe(true);
    expect(await alarmAt()).toBeGreaterThan(Date.now()); // the retry is armed for later, not slept on

    // Page two now succeeds, and overlaps page one.
    const again = fakeDropbox(page([file("b", "/b.jpg"), file("c", "/c.jpg")], "c2"));
    await fire();
    expect(again.calls).toEqual([{ route: "list_folder/continue", cursor: "c1" }]);
    expect(await paths()).toEqual(["/a.jpg", "/b.jpg", "/c.jpg"]);
    expect(await libraryRows("SELECT COUNT(*) AS n FROM photos")).toEqual([{ n: 3 }]);
    expect(await libraryRows("SELECT value FROM sync_state WHERE key = 'cursor'")).toEqual([{ value: "c2" }]);
    expect(fake.calls).toHaveLength(2);
    expect(await status()).toMatchObject({ crawling: false, lastError: null });
  });

  it("replays a page whose cursor was never saved without duplicating", async () => {
    fakeDropbox(page([file("a", "/a.jpg")], "c1", true), serverError());
    await sync();
    await libraryRows("DELETE FROM sync_state WHERE key = 'cursor'"); // crashed before the cursor was kept
    const again = fakeDropbox(page([file("a", "/a.jpg"), file("b", "/b.jpg")], "c9"));
    await fire();
    expect(again.calls).toEqual([{ route: "list_folder" }]);
    expect(await paths()).toEqual(["/a.jpg", "/b.jpg"]);
  });
});

describe("change tracking", () => {
  it("adds new files", async () => {
    await seeded();
    const fake = fakeDropbox(page([file("d", "/Pics/d.png"), file("t", "/Pics/readme.txt")], "c2"));
    await sync();
    await settle();
    expect(fake.calls).toEqual([{ route: "list_folder/continue", cursor: "c1" }]);
    expect(await paths()).toEqual(["/pics/a.jpg", "/pics/d.png", "/pics/trip/b.jpg", "/pics/trip/c.jpg"].sort());
  });

  it("keeps the row when a file is renamed", async () => {
    await seeded();
    const before = await row("a");
    fakeDropbox(page([file("a", "/Pics/Renamed.jpg")], "c2"));
    await sync();
    await settle();
    const after = await row("a");
    expect(after.id).toBe(before.id);
    expect(after.path_lower).toBe("/pics/renamed.jpg");
    expect(after.path_display).toBe("/Pics/Renamed.jpg");
    expect(await libraryRows("SELECT COUNT(*) AS n FROM photos")).toEqual([{ n: 3 }]);
  });

  it("resets the state of a file whose content changed, and only that file", async () => {
    await seeded();
    await libraryRows("UPDATE photos SET thumb_state='done', meta_state='done', face_state='done', taken_at='2019-01-01T00:00:00Z', taken_source='media_info', date_media_info='2019-01-01T00:00:00Z', width=10, lat=1.5");
    fakeDropbox(page([file("a", "/Pics/a.jpg", "h2"), file("b", "/Pics/Trip/b.jpg", "h1")], "c2"));
    await sync();
    await settle();
    const a = await row("a");
    // Everything derived from the old content is gone and has been derived again from the new.
    expect(a).toMatchObject({ content_hash: "h2", thumb_state: "done", meta_state: "done", face_state: "pending", taken_at: "2020-01-02T03:04:05Z", taken_source: "modified", width: null, lat: null });
    expect(await row("b")).toMatchObject({ thumb_state: "done", meta_state: "done", taken_at: "2019-01-01T00:00:00Z", width: 10 });
  });

  it("tombstones a deleted file", async () => {
    await seeded();
    fakeDropbox(page([deleted("/Pics/a.jpg")], "c2"));
    await sync();
    await settle();
    expect(await paths()).toEqual(["/pics/trip/b.jpg", "/pics/trip/c.jpg"]);
    expect((await row("a")).deleted_at).not.toBeNull();
    expect(await status()).toMatchObject({ photos: 2, deleted: 1 });
  });

  it("tombstones everything under a deleted folder, and nothing beside it", async () => {
    await seeded();
    await libraryRows("INSERT INTO photos (dropbox_id, path_lower, path_display, rev, size, server_modified, kind) VALUES ('id:sib', '/pics/trip2/s.jpg', '/Pics/Trip2/s.jpg', 'r', 1, '2020-01-01T00:00:00Z', 'photo')");
    fakeDropbox(page([deleted("/Pics/Trip")], "c2"));
    await sync();
    await settle();
    expect(await paths()).toEqual(["/pics/a.jpg", "/pics/trip2/s.jpg"]);
  });

  it("keeps the row of a move that arrives as delete then add, in either order", async () => {
    await seeded();
    const b = await row("b");
    const c = await row("c");
    fakeDropbox(page([deleted("/Pics/Trip/b.jpg"), file("b", "/Pics/Moved/b.jpg"), file("c", "/Pics/Moved/c.jpg"), deleted("/Pics/Trip/c.jpg")], "c2"));
    await sync();
    await settle();
    expect((await row("b")).id).toBe(b.id);
    expect((await row("c")).id).toBe(c.id);
    expect(await paths()).toEqual(["/pics/a.jpg", "/pics/moved/b.jpg", "/pics/moved/c.jpg"]);
    expect((await row("b")).deleted_at).toBeNull();
  });

  it("brings a tombstoned row back when the file returns, and purges one only after the grace period", async () => {
    await seeded();
    fakeDropbox(page([deleted("/Pics/a.jpg"), deleted("/Pics/Trip/b.jpg")], "c2"));
    await sync();
    await settle();
    const old = new Date(Date.now() - 8 * 86_400_000).toISOString();
    await libraryRows("UPDATE photos SET deleted_at = ? WHERE dropbox_id = 'id:b'", old);
    fakeDropbox(page([], "c3"));
    await sync();
    await settle();
    expect(await row("b")).toBeUndefined(); // past the grace period: purged
    expect(await row("a")).toMatchObject({ deleted_at: expect.any(String) }); // within it: kept

    fakeDropbox(page([file("a", "/Pics/back.jpg")], "c4"));
    await sync();
    await settle();
    expect((await row("a")).deleted_at).toBeNull();
  });

  it("drops a photo renamed to a non-media file", async () => {
    await seeded();
    fakeDropbox(page([file("a", "/Pics/a.txt")], "c2"));
    await sync();
    await settle();
    expect(await paths()).toEqual(["/pics/trip/b.jpg", "/pics/trip/c.jpg"]);
  });

  it("answers a notification that arrives mid-sync with one more pass", async () => {
    await seeded();
    await runInDurableObject(libraryStub(), async (l: Library, state) => {
      fakeDropbox(() => {
        // Dropbox is being asked when another notification lands.
        state.storage.sql.exec("INSERT OR REPLACE INTO sync_state (key, value) VALUES ('want_sync', '1')");
        return page([file("d", "/d.jpg")], "c2")();
      });
      await l.requestSync();
      await state.storage.deleteAlarm();
      await l.alarm();
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
    fakeDropbox(page([], "c3"));
    await settle();
    expect(await paths()).toContain("/d.jpg");
    expect(await libraryRows("SELECT value FROM sync_state WHERE key = 'cursor'")).toEqual([{ value: "c3" }]);
  });
});

describe("cursor reset", () => {
  it("lists again and reconciles by id instead of wiping", async () => {
    await seeded();
    await libraryRows("UPDATE photos SET thumb_state = 'done'");
    const a = await row("a");
    const fake = fakeDropbox(
      cursorReset(),
      page([file("a", "/Pics/a.jpg"), file("c", "/Pics/Elsewhere/c.jpg")], "n1", true),
      page([file("d", "/Pics/d.jpg")], "n2"),
    );
    await sync();
    await settle();
    expect(fake.calls).toEqual([
      { route: "list_folder/continue", cursor: "c1" },
      { route: "list_folder" },
      { route: "list_folder/continue", cursor: "n1" },
    ]);
    expect(await paths()).toEqual(["/pics/a.jpg", "/pics/d.jpg", "/pics/elsewhere/c.jpg"]);
    expect((await row("a")).id).toBe(a.id);
    expect(await row("a")).toMatchObject({ thumb_state: "done" }); // unchanged content keeps its work
    expect((await row("b")).deleted_at).not.toBeNull(); // not in the new listing
    expect((await status()).crawling).toBe(false);
  });

  it("does not tombstone anything until the new listing is complete", async () => {
    await seeded();
    fakeDropbox(cursorReset(), page([file("a", "/Pics/a.jpg")], "n1", true), serverError());
    await sync();
    expect((await status()).crawling).toBe(true);
    expect(await paths()).toHaveLength(3);
  });
});

describe("cursor reset in the middle of a full listing", () => {
  it("tombstones what the abandoned listing saw and the new one does not", async () => {
    await link();
    fakeDropbox(page([file("a", "/Pics/a.jpg")], "c1", true), cursorReset(), page([file("b", "/Pics/b.jpg")], "n1"));
    await sync();
    await settle();
    expect((await row("a")).deleted_at).not.toBeNull();
    expect((await row("b")).deleted_at).toBeNull();
    expect((await status()).crawling).toBe(false);
  });
});

describe("relinking a different Dropbox account in the middle of a listing", () => {
  it("starts a new generation, so rows of the abandoned account's listing are tombstoned", async () => {
    await link();
    fakeDropbox(page([file("a", "/Pics/a.jpg")], "c1"));
    await sync();
    // As the old account's unfinished listing left it: a cursor, its generation, and a row carrying that generation.
    await libraryRows("INSERT OR REPLACE INTO sync_state (key, value) VALUES ('account_id', 'dbid:old'), ('listing_gen', '1'), ('cursor', 'old-cursor')");
    expect((await row("a")).seen_gen).toBe(1);
    const owner = await signIn("Owner", "owner");
    const fake = fakeDropbox(page([file("b", "/Pics/b.jpg")], "n1"));
    await call("GET", "/api/dropbox/connect", undefined, owner.cookie);
    const [{ value }] = await libraryRows<{ value: string }>("SELECT value FROM sync_state WHERE key = 'oauth'");
    await call("GET", `/api/dropbox/callback?code=abc&state=${JSON.parse(value).state}`, undefined, owner.cookie); // the fake answers account dbid:me
    await settle();
    expect(fake.calls[0].cursor).toBeUndefined(); // listed from the start
    expect((await row("a")).deleted_at).not.toBeNull();
    expect((await row("b")).deleted_at).toBeNull();
  });
});

describe("rate limits", () => {
  it("re-arms the alarm for Retry-After instead of sleeping", async () => {
    await seeded();
    const fake = fakeDropbox(rateLimited(120));
    const started = Date.now();
    await sync();
    expect(Date.now() - started).toBeLessThan(5000);
    const at = (await alarmAt())!;
    expect(at - started).toBeGreaterThan(110_000);
    expect(at - started).toBeLessThan(130_000);
    expect(fake.calls).toHaveLength(1);
    expect((await status()).lastError).toContain("rate limit");

    // A notification during the wait does not hurry it.
    await sync();
    expect(await alarmAt()).toBe(at);
    expect(fake.calls).toHaveLength(1);

    const again = fakeDropbox(page([file("d", "/d.jpg")], "c2"));
    await fire();
    expect(again.calls).toEqual([{ route: "list_folder/continue", cursor: "c1" }]);
    expect(await paths()).toContain("/d.jpg");
    expect((await status()).lastError).toBeNull();
  });

  it("waits a minute when Dropbox gives no Retry-After", async () => {
    await seeded();
    fakeDropbox(raw("<html>slow down</html>", 429));
    const t0 = Date.now();
    await sync();
    expect((await alarmAt())! - t0).toBeGreaterThan(55_000);
  });

  it("reads retry_after from the body when the header is missing", async () => {
    await seeded();
    fakeDropbox(raw({ error: { retry_after: 200 } }, 429));
    const t0 = Date.now();
    await sync();
    expect((await alarmAt())! - t0).toBeGreaterThan(195_000);
  });
});

describe("Dropbox failures", () => {
  it("refuses an oversize response and keeps the index and cursor as they were", async () => {
    await seeded();
    fakeDropbox(raw("x".repeat(9 * 1024 * 1024)));
    await sync();
    expect((await status()).lastError).toContain("too large");
    expect(await libraryRows("SELECT value FROM sync_state WHERE key = 'cursor'")).toEqual([{ value: "c1" }]);
    expect(await alarmAt()).toBeGreaterThan(Date.now());
  });

  it("stops retrying after repeated failures and starts again on the next ask", async () => {
    await seeded();
    fakeDropbox(...Array.from({ length: 6 }, serverError));
    await sync();
    for (let i = 0; i < 5; i++) await fire();
    expect(await alarmAt()).toBeNull();
    expect((await status()).lastError).toContain("503");
    fakeDropbox(page([], "c2"));
    await sync();
    expect((await status()).lastError).toBeNull();
  });

  it("says so when the link was revoked, and does not retry", async () => {
    await seeded();
    await link(); // a fresh client, with no access token yet
    revokedDropbox();
    await sync();
    expect((await status()).lastError).toContain("revoked");
    expect(await alarmAt()).toBeNull();
  });

  it("does nothing while Dropbox is not linked", async () => {
    await libraryRows("DELETE FROM sync_state");
    const fake = fakeDropbox();
    await sync();
    expect(fake.calls).toHaveLength(0);
    expect(await alarmAt()).toBeNull();
    expect(await status()).toMatchObject({ linked: false, photos: 0, lastSyncAt: null });
  });
});

describe("excluded prefixes", () => {
  it("removes what is under a new prefix and keeps it out of later listings", async () => {
    await seeded();
    const res = await call("PUT", "/api/exclude-prefixes", { prefixes: ["/pics/Trip/"] }, (await signIn("Owner", "owner")).cookie);
    expect(await res.json()).toEqual({ prefixes: ["/pics/trip"] });
    expect(await paths()).toEqual(["/pics/a.jpg"]);
    expect(await libraryRows("SELECT COUNT(*) AS n FROM photos")).toEqual([{ n: 1 }]);
    fakeDropbox(page([file("e", "/Pics/Trip/e.jpg"), file("f", "/Pics/Tripoli/f.jpg")], "c2"));
    await sync();
    await settle();
    expect(await paths()).toEqual(["/pics/a.jpg", "/pics/tripoli/f.jpg"]);
  });

  it("lists again when a prefix is removed", async () => {
    await seeded();
    const owner = await signIn("Owner", "owner");
    await call("PUT", "/api/exclude-prefixes", { prefixes: ["/pics/trip"] }, owner.cookie);
    const fake = fakeDropbox(page([file("a", "/Pics/a.jpg"), file("b", "/Pics/Trip/b.jpg")], "n1"));
    await call("PUT", "/api/exclude-prefixes", { prefixes: [] }, owner.cookie);
    await settle();
    expect(fake.calls).toEqual([{ route: "list_folder" }]);
    expect(await paths()).toEqual(["/pics/a.jpg", "/pics/trip/b.jpg"]);
  });

  it("rejects what is not a path", async () => {
    const owner = await signIn("Owner", "owner");
    expect((await call("PUT", "/api/exclude-prefixes", { prefixes: [3] }, owner.cookie)).status).toBe(400);
    expect((await call("PUT", "/api/exclude-prefixes", { prefixes: ["/"] }, owner.cookie)).status).toBe(400);
  });
});

describe("the timeline", () => {
  async function fill() {
    const entries = [1, 2, 3, 4, 5].map((n) => ({ ...file(`p${n}`, `/${n % 2 ? "odd" : "even"}/p${n}.jpg`), server_modified: `2020-01-0${n}T00:00:00Z` }));
    fakeDropbox(page(entries, "c1"));
    await sync();
    await settle();
    // p1 was taken long after it was uploaded; p3 and p4 share a time, so id breaks the tie.
    await libraryRows("UPDATE photos SET taken_at = '2021-06-01T00:00:00Z' WHERE dropbox_id = 'id:p1'");
    await libraryRows("UPDATE photos SET taken_at = '2020-01-03T12:00:00Z' WHERE dropbox_id IN ('id:p3', 'id:p4')");
  }
  const get = async (query: string, cookie: string) => (await (await call("GET", `/api/photos${query}`, undefined, cookie)).json()) as PhotosResponse;

  it("is newest first by taken_at, falling back to server_modified, in keyset pages", async () => {
    await fill();
    const { cookie } = await signIn("Vi", "viewer");
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res: PhotosResponse = await get(`?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, cookie);
      seen.push(...res.photos.map((p) => p.dropboxId));
      cursor = res.nextCursor;
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(seen).toEqual(["id:p1", "id:p5", "id:p4", "id:p3", "id:p2"]);
    const all = await get("", cookie);
    expect(all.nextCursor).toBeNull();
    expect(all.photos[0]).toMatchObject({ takenAt: "2021-06-01T00:00:00Z", sortAt: "2021-06-01T00:00:00Z", width: null, thumbState: "done" });
    expect(all.photos[4]).toMatchObject({ takenAt: "2020-01-02T00:00:00Z", takenSource: "modified", sortAt: "2020-01-02T00:00:00Z" });
  });

  it("filters by path prefix and leaves out deleted rows", async () => {
    await fill();
    const { cookie } = await signIn("Vi", "viewer");
    expect((await get("?prefix=/ODD", cookie)).photos.map((p) => p.dropboxId)).toEqual(["id:p1", "id:p5", "id:p3"]);
    await libraryRows("UPDATE photos SET deleted_at = '2022-01-01T00:00:00Z' WHERE dropbox_id = 'id:p5'");
    expect((await get("?prefix=/odd", cookie)).photos.map((p) => p.dropboxId)).toEqual(["id:p1", "id:p3"]);
    expect((await get("?prefix=/od", cookie)).photos).toEqual([]);
  });

  it("refuses bad parameters", async () => {
    const { cookie } = await signIn("Vi", "viewer");
    expect((await call("GET", "/api/photos?limit=0", undefined, cookie)).status).toBe(400);
    expect((await call("GET", "/api/photos?limit=9999", undefined, cookie)).status).toBe(400);
    expect((await call("GET", "/api/photos?cursor=garbage", undefined, cookie)).status).toBe(400);
  });
});

describe("linking Dropbox", () => {
  it("sends the owner to Dropbox with PKCE and offline access, then stores the token encrypted", async () => {
    await libraryRows("DELETE FROM sync_state");
    const owner = await signIn("Owner", "owner");
    const start = await call("GET", "/api/dropbox/connect", undefined, owner.cookie);
    expect(start.status).toBe(302);
    const url = new URL(start.headers.get("Location")!);
    expect(url.origin + url.pathname).toBe("https://www.dropbox.com/oauth2/authorize");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: "test-app-key", response_type: "code", token_access_type: "offline", code_challenge_method: "S256",
      redirect_uri: "https://photos.test/api/dropbox/callback",
    });
    expect(url.searchParams.get("code_challenge")).toBeTruthy();

    const fake = fakeDropbox(page([file("a", "/a.jpg")], "c1"));
    const bad = await call("GET", "/api/dropbox/callback?code=abc&state=wrong", undefined, owner.cookie);
    expect(bad.headers.get("Location")).toContain("dropbox=failed");

    await call("GET", "/api/dropbox/connect", undefined, owner.cookie);
    const state = await libraryRows<{ value: string }>("SELECT value FROM sync_state WHERE key = 'oauth'");
    const good = await call("GET", `/api/dropbox/callback?code=abc&state=${JSON.parse(state[0].value).state}`, undefined, owner.cookie);
    expect(good.headers.get("Location")).toBe("https://photos.test/account?dropbox=linked");
    expect(fake.tokens[0].get("code_verifier")).toBe(JSON.parse(state[0].value).verifier);
    expect(fake.tokens[0].get("code")).toBe("abc");

    const [stored] = await libraryRows<{ value: string }>("SELECT value FROM sync_state WHERE key = 'refresh_token'");
    expect(stored.value).not.toContain("the-refresh-token");
    expect(stored.value).not.toBe("the-refresh-token");
    await settle(); // the link starts the first crawl
    expect(await paths()).toEqual(["/a.jpg"]);
    expect(fake.tokens[1].get("grant_type")).toBe("refresh_token");
    expect(fake.tokens[1].get("refresh_token")).toBe("the-refresh-token");
    expect((await call("GET", "/api/status", undefined, owner.cookie).then((r) => r.json())) as Status).toMatchObject({ linked: true, photos: 1 });
  });

  it("refuses to complete a link attempt twice", async () => {
    await libraryRows("DELETE FROM sync_state");
    const owner = await signIn("Owner", "owner");
    await call("GET", "/api/dropbox/connect", undefined, owner.cookie);
    const [{ value }] = await libraryRows<{ value: string }>("SELECT value FROM sync_state WHERE key = 'oauth'");
    const state = JSON.parse(value).state;
    fakeDropbox(page([], "c1"));
    expect((await call("GET", `/api/dropbox/callback?code=a&state=${state}`, undefined, owner.cookie)).headers.get("Location")).toContain("linked");
    expect((await call("GET", `/api/dropbox/callback?code=a&state=${state}`, undefined, owner.cookie)).headers.get("Location")).toContain("failed");
  });
});

describe("indexes and settings", () => {
  it("refreshes a photo whose content changed even when Dropbox gives no content hash", async () => {
    const noHash = (rev: string) => ({ ...file("n", "/Pics/n.jpg"), content_hash: undefined, rev });
    fakeDropbox(page([noHash("r1")], "c1"));
    await sync();
    await libraryRows("UPDATE photos SET face_state='done', caption='old', taken_at='2019-01-01T00:00:00Z'");
    fakeDropbox(page([noHash("r1")], "c2"));
    await sync();
    expect(await row("n")).toMatchObject({ face_state: "done", caption: "old" }); // same rev: untouched
    fakeDropbox(page([noHash("r2")], "c3"));
    await sync();
    expect(await row("n")).toMatchObject({ rev: "r2", face_state: "pending", caption: null });
  });

  it("reads a file again when, with no content hash, its rev changed while its metadata was being read", async () => {
    const fake = fakeDropbox(page([{ ...file("n", "/Pics/n.jpg"), content_hash: undefined, rev: "r1" }], "c1"));
    let first = true;
    fake.on.metadata = async () => {
      if (first) await libraryRows("UPDATE photos SET rev = 'r2'");
      first = false;
      return fileInfo();
    };
    await sync();
    expect(fake.all.filter((c) => c.route === "get_metadata")).toHaveLength(2);
    expect(await row("n")).toMatchObject({ rev: "r2", meta_state: "done" });
  });

  it("keeps the indexes status() reads, and not the one nothing reads", async () => {
    const names = (await libraryRows<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index'")).map((r) => r.name);
    expect(names).toContain("photos_status");
    expect(names).toContain("faces_unassigned");
    expect(names).not.toContain("photos_hash");
    expect(names).not.toContain("photos_states");
  });

  it("answers the status counts from indexes", async () => {
    const plan = async (query: string) => (await libraryRows<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`)).map((r) => r.detail).join(" | ");
    // The queries status() runs: SHOWN also reads trashed_at, so the indexes hold it.
    const counts = await plan("SELECT thumb_state, meta_state, face_state, render_state, embed_state, kind, COUNT(*) AS n FROM photos WHERE deleted_at IS NULL AND trashed_at IS NULL GROUP BY 1, 2, 3, 4, 5, 6");
    expect(counts).toContain("COVERING INDEX photos_status");
    expect(counts).not.toContain("TEMP B-TREE");
    expect(await plan("SELECT taken_source, COUNT(*) AS n FROM photos WHERE deleted_at IS NULL AND trashed_at IS NULL GROUP BY 1")).toContain("COVERING INDEX photos_source");
    expect(await plan("SELECT COUNT(*) AS n FROM faces WHERE gone = 0 AND person_id IS NULL AND assigned_by IS NULL")).toContain("COVERING INDEX faces_unassigned");
    expect(await plan("SELECT COUNT(*) AS n FROM faces WHERE gone = 0")).toMatch(/COVERING INDEX faces_(photo|person|cover|unassigned)/);
  });

  it("does not hurry a rate-limit wait when a setting is saved or failed photos are retried", async () => {
    await seeded();
    fakeDropbox(rateLimited(900));
    await sync();
    const at = (await alarmAt())!;
    const { cookie } = await signIn("Owner", "owner");
    await libraryRows("UPDATE photos SET thumb_state='failed' WHERE dropbox_id = 'id:a'");
    expect((await call("PUT", "/api/captions/cap", { perDay: 7 }, cookie)).status).toBe(200);
    expect(await alarmAt()).toBe(at);
    expect((await call("POST", "/api/status/retry", {}, cookie)).status).toBe(200);
    expect(await alarmAt()).toBe(at);
  });
});

describe("a request pulls forward an alarm armed for later", () => {
  const later = (ms: number) => runInDurableObject(libraryStub(), (_l: Library, state) => state.storage.setAlarm(Date.now() + ms));

  it("indexes a new upload at once while a metadata retry is armed 30 minutes out", async () => {
    await seeded();
    await libraryRows("UPDATE photos SET meta_state = 'pending', meta_after = ? WHERE dropbox_id = 'id:a'", Date.now() + 30 * 60_000);
    await later(30 * 60_000);
    fakeDropbox(page([file("d", "/Pics/d.png")], "c2"));
    await sync();
    expect(await row("d")).toMatchObject({ dropbox_id: "id:d", thumb_state: "done" });
    expect(await row("a")).toMatchObject({ meta_state: "pending" }); // its own wait is kept
    expect(await alarmAt()).toBeGreaterThan(Date.now() + 20 * 60_000);
  });

  it("indexes a new upload at once while the caption cap is 0 and the alarm waits for midnight", async () => {
    await seeded();
    await runInDurableObject(libraryStub(), (l: Library) => void ((l as unknown as { env: { ANTHROPIC_API_KEY: string } }).env.ANTHROPIC_API_KEY = "sk-ant-test"));
    const { cookie } = await signIn("Owner", "owner");
    expect((await call("PUT", "/api/captions/cap", { perDay: 0 }, cookie)).status).toBe(200);
    await settle();
    const midnight = Date.parse(new Date().toISOString().slice(0, 10)) + 86_400_000;
    expect(await alarmAt()).toBe(midnight);
    fakeDropbox(page([file("d", "/Pics/d.png")], "c2"));
    await sync();
    expect(await row("d")).toMatchObject({ dropbox_id: "id:d", thumb_state: "done" });
    expect(await alarmAt()).toBe(midnight);
  });
});
