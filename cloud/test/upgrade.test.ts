import { runInDurableObject } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";
import { encryptSecret } from "../src/worker/dropbox";
import { Library } from "../src/worker/library";
import { alarmAt, fakeDropbox, file, mediaInfo, fileInfo, page, reset, workerEnv } from "./helpers";

beforeEach(reset);

// The schema exactly as the listing-only version (git HEAD before thumbnails) created it.
const HEAD_SCHEMA = `
  CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE exclude_prefixes (prefix TEXT PRIMARY KEY);
  CREATE TABLE photos (
    id INTEGER PRIMARY KEY,
    dropbox_id TEXT NOT NULL UNIQUE,
    path_lower TEXT NOT NULL,
    path_display TEXT NOT NULL,
    rev TEXT NOT NULL,
    content_hash TEXT,
    size INTEGER NOT NULL,
    server_modified TEXT NOT NULL,
    taken_at TEXT,
    taken_source TEXT,
    lat REAL, lon REAL,
    width INTEGER, height INTEGER,
    kind TEXT NOT NULL,
    thumb_state TEXT NOT NULL DEFAULT 'pending',
    meta_state TEXT NOT NULL DEFAULT 'pending',
    face_state TEXT NOT NULL DEFAULT 'pending',
    deleted_at TEXT,
    error TEXT,
    seen_gen INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX photos_timeline ON photos (COALESCE(taken_at, server_modified) DESC, id DESC) WHERE deleted_at IS NULL;
  CREATE INDEX photos_path ON photos (path_lower);
  CREATE INDEX photos_hash ON photos (content_hash);
  CREATE INDEX photos_deleted ON photos (deleted_at) WHERE deleted_at IS NOT NULL;
  CREATE INDEX photos_states ON photos (thumb_state, meta_state, face_state) WHERE deleted_at IS NULL;
`;

it("starts on a database made by the listing-only version, finishes its crawl and does the new work", async () => {
  const sealed = await encryptSecret(workerEnv.TOKEN_KEY!, "the-refresh-token");
  const stub = workerEnv.LIBRARY.get(workerEnv.LIBRARY.idFromName("upgrade"));
  await runInDurableObject(stub, async (_old: Library, state) => {
    const sql = state.storage.sql;
    await state.storage.deleteAlarm();
    // Make the storage what the old version left, mid-crawl.
    sql.exec("DROP TABLE r2_trash");
    sql.exec("DROP TABLE photos");
    sql.exec("DROP TABLE sync_state");
    sql.exec("DROP TABLE exclude_prefixes");
    for (const stmt of HEAD_SCHEMA.split(";").map((x) => x.trim()).filter(Boolean)) sql.exec(stmt);
    const add = (id: string, path: string, kind: string, extra = "") =>
      sql.exec(
        `INSERT INTO photos (dropbox_id, path_lower, path_display, rev, content_hash, size, server_modified, kind, seen_gen ${extra ? ", deleted_at" : ""})
         VALUES (?, ?, ?, 'r', ?, 10, '2020-01-02T03:04:05Z', ?, 1 ${extra ? ", ?" : ""})`,
        ...[`id:${id}`, path, path, `h-${id}`, kind, ...(extra ? [extra] : [])],
      );
    add("p1", "/a/p1.jpg", "photo");
    add("v", "/a/clip.mov", "video"); // pending, as the old version left videos
    add("gone", "/a/gone.jpg", "photo", "2026-12-01T00:00:00Z"); // tombstoned
    for (const [k, v] of [["refresh_token", sealed], ["cursor", "c1"], ["listing_gen", "1"], ["gen", "1"]]) {
      sql.exec("INSERT INTO sync_state (key, value) VALUES (?, ?)", k, v);
    }

    // The new version starts on it.
    const fake = fakeDropbox(page([file("p1", "/a/p1.jpg", "h-p1"), file("p2", "/a/p2.jpg", "h-p2")], "c2"));
    fake.on.metadata = (id) => (id === "id:p2" ? fileInfo(mediaInfo({ time: "2019-07-04T12:34:56Z", width: 40, height: 30 })) : fileInfo());
    const lib = new Library(state, workerEnv);
    await new Promise((r) => setTimeout(r, 20)); // the constructor's migration runs behind blockConcurrencyWhile

    const rows = (q: string) => sql.exec(q).toArray() as Record<string, unknown>[];
    const names = (q: string) => rows(q).map((r) => r.name);
    expect(names("SELECT name FROM pragma_table_info('photos')")).toEqual(expect.arrayContaining(["meta_error", "meta_tries", "meta_after"]));
    expect(names("SELECT name FROM sqlite_master WHERE type = 'index'")).toEqual(
      expect.arrayContaining(["photos_thumb_todo", "photos_meta_todo", "photos_failed", "photos_live_path", "photos_timeline"]),
    );
    expect(names("SELECT name FROM sqlite_master WHERE type = 'table'")).toContain("r2_trash");
    expect(rows("SELECT thumb_state FROM photos WHERE dropbox_id = 'id:v'")).toEqual([{ thumb_state: "unsupported" }]);
    expect(rows("SELECT thumb_state FROM photos WHERE dropbox_id = 'id:p1'")).toEqual([{ thumb_state: "pending" }]);
    expect(rows("SELECT value FROM sync_state WHERE key = 'want_sync'")).toEqual([{ value: "1" }]); // the crawl goes on

    // Run the alarm as the runtime would, until nothing is left.
    for (let i = 0; i < 20; i++) {
      const at = await state.storage.getAlarm();
      if (i > 0 && at === null) break;
      await state.storage.deleteAlarm();
      await lib.alarm();
    }
    expect(await state.storage.getAlarm()).toBeNull();
    await state.storage.deleteAlarm();

    // The crawl resumed from the saved cursor, and nothing asked about the video's thumbnail.
    expect(fake.calls).toEqual([{ route: "list_folder/continue", cursor: "c1" }]);
    const thumbIds = fake.all.filter((c) => c.route === "get_thumbnail_batch").flatMap((c) => c.ids!);
    expect([...new Set(thumbIds)].sort()).toEqual(["id:p1", "id:p2"]);
    expect(fake.all.filter((c) => c.route === "get_metadata").map((c) => c.ids![0]).sort()).toEqual(["id:p1", "id:p2", "id:v"]);
    expect(rows("SELECT dropbox_id, thumb_state, meta_state, taken_source, deleted_at IS NOT NULL AS gone FROM photos ORDER BY dropbox_id")).toEqual([
      { dropbox_id: "id:gone", thumb_state: "pending", meta_state: "pending", taken_source: null, gone: 1 },
      { dropbox_id: "id:p1", thumb_state: "done", meta_state: "done", taken_source: "modified", gone: 0 },
      { dropbox_id: "id:p2", thumb_state: "done", meta_state: "done", taken_source: "media_info", gone: 0 },
      { dropbox_id: "id:v", thumb_state: "unsupported", meta_state: "done", taken_source: "modified", gone: 0 },
    ]);
    expect(lib.status()).toMatchObject({ crawling: false, photos: 3, deleted: 1, lastError: null });
    expect(rows("SELECT value FROM sync_state WHERE key = 'cursor'")).toEqual([{ value: "c2" }]);
  });
  expect(await alarmAt()).toBeNull();
});
