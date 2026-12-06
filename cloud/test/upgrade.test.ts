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
      expect.arrayContaining(["photos_thumb_todo", "photos_meta_todo", "photos_attention", "photos_live_path", "photos_timeline"]),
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

// The schema exactly as the deployed version (git HEAD: thumbnails and dates, no faces) creates it.
const DEPLOYED_SCHEMA = `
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
    meta_error TEXT,
    meta_tries INTEGER NOT NULL DEFAULT 0,
    meta_after INTEGER NOT NULL DEFAULT 0,
    seen_gen INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE r2_trash (dropbox_id TEXT PRIMARY KEY);
  CREATE INDEX photos_timeline ON photos (COALESCE(taken_at, server_modified) DESC, id DESC) WHERE deleted_at IS NULL;
  CREATE INDEX photos_path ON photos (path_lower);
  CREATE INDEX photos_hash ON photos (content_hash);
  CREATE INDEX photos_deleted ON photos (deleted_at) WHERE deleted_at IS NOT NULL;
  CREATE INDEX photos_states ON photos (thumb_state, meta_state, face_state) WHERE deleted_at IS NULL;
  CREATE INDEX photos_thumb_todo ON photos (id) WHERE thumb_state = 'pending' AND kind = 'photo' AND deleted_at IS NULL;
  CREATE INDEX photos_meta_todo ON photos (meta_after, id) WHERE meta_state = 'pending' AND deleted_at IS NULL;
  CREATE INDEX photos_failed ON photos (id) WHERE deleted_at IS NULL AND (thumb_state = 'failed' OR meta_state = 'failed');
  CREATE INDEX photos_live_path ON photos (path_lower) WHERE deleted_at IS NULL;
`;

it("upgrades the deployed schema in place: the runner's columns, people and faces tables, and the work queue over the existing rows", async () => {
  const stub = workerEnv.LIBRARY.get(workerEnv.LIBRARY.idFromName("upgrade-faces"));
  await runInDurableObject(stub, async (_old: Library, state) => {
    const sql = state.storage.sql;
    await state.storage.deleteAlarm();
    for (const t of ["faces", "people", "face_rejections", "face_trash", "runner_report", "r2_trash", "photos", "sync_state", "exclude_prefixes"]) sql.exec(`DROP TABLE IF EXISTS ${t}`);
    for (const stmt of DEPLOYED_SCHEMA.split(";").map((x) => x.trim()).filter(Boolean)) sql.exec(stmt);
    const add = (id: string, kind: string, thumb: string, extra: Record<string, string | number | null> = {}) => {
      const cols = { dropbox_id: `id:${id}`, path_lower: `/a/${id}.jpg`, path_display: `/a/${id}.jpg`, rev: "r", content_hash: `h-${id}`, size: 10,
        server_modified: "2020-01-02T03:04:05Z", taken_at: "2019-01-01T00:00:00Z", taken_source: "media_info", kind, thumb_state: thumb, meta_state: "done", ...extra };
      sql.exec(`INSERT INTO photos (${Object.keys(cols).join(", ")}) VALUES (${Object.keys(cols).map(() => "?").join(", ")})`, ...Object.values(cols));
    };
    add("done", "photo", "done"); // ready for faces
    add("heic", "photo", "unsupported", { error: "thumbnail unsupported_extension" }); // ready for the runner to render
    add("bad", "photo", "failed", { error: "thumbnail boom" });
    add("clip", "video", "unsupported");
    add("gone", "photo", "done", { deleted_at: "2026-12-01T00:00:00Z" });
    sql.exec("INSERT INTO sync_state (key, value) VALUES ('cursor', 'c9')");
    sql.exec("INSERT INTO r2_trash (dropbox_id) VALUES ('id:old')");

    const lib = new Library(state, workerEnv);
    await new Promise((r) => setTimeout(r, 20));
    const rows = (q: string) => sql.exec(q).toArray() as Record<string, unknown>[];
    const names = (q: string) => rows(q).map((r) => r.name);

    expect(names("SELECT name FROM pragma_table_info('photos')")).toEqual(
      expect.arrayContaining(["render_state", "render_tries", "render_after", "render_error", "face_tries", "face_after", "face_error", "face_model"]),
    );
    expect(names("SELECT name FROM sqlite_master WHERE type = 'table'")).toEqual(
      expect.arrayContaining(["people", "faces", "face_rejections", "face_trash", "runner_report"]),
    );
    const indexes = names("SELECT name FROM sqlite_master WHERE type = 'index'");
    expect(indexes).toEqual(expect.arrayContaining(["photos_render_todo", "photos_faces_todo", "photos_attention", "faces_person", "faces_rev", "faces_cover"]));
    expect(indexes).not.toContain("photos_failed"); // replaced: it did not know about the new failures
    // The data is as it was, with the new columns at their defaults, and the old state untouched.
    expect(rows("SELECT dropbox_id, thumb_state, face_state, render_state, render_tries, render_after, face_tries FROM photos ORDER BY id")).toEqual([
      { dropbox_id: "id:done", thumb_state: "done", face_state: "pending", render_state: "pending", render_tries: 0, render_after: 0, face_tries: 0 },
      { dropbox_id: "id:heic", thumb_state: "unsupported", face_state: "pending", render_state: "pending", render_tries: 0, render_after: 0, face_tries: 0 },
      { dropbox_id: "id:bad", thumb_state: "failed", face_state: "pending", render_state: "pending", render_tries: 0, render_after: 0, face_tries: 0 },
      { dropbox_id: "id:clip", thumb_state: "unsupported", face_state: "pending", render_state: "pending", render_tries: 0, render_after: 0, face_tries: 0 },
      { dropbox_id: "id:gone", thumb_state: "done", face_state: "pending", render_state: "pending", render_tries: 0, render_after: 0, face_tries: 0 },
    ]);
    expect(rows("SELECT value FROM sync_state WHERE key = 'cursor'")).toEqual([{ value: "c9" }]);
    expect(rows("SELECT dropbox_id FROM r2_trash")).toEqual([{ dropbox_id: "id:old" }]);

    // The queue works over the old rows: render takes the HEIC only, faces the photo with a thumbnail only.
    const claim = async (kind: string) => ((await lib.runnerCall("Claim", { kinds: [kind], limit: 10 })) as { result: { items: { dropbox_id: string }[] } }).result.items.map((i) => i.dropbox_id);
    expect(await claim("render")).toEqual(["id:heic"]);
    expect(await claim("faces")).toEqual(["id:done"]);
    expect(lib.status()).toMatchObject({ photos: 4, deleted: 1, queues: { render: { leased: 1, ready: 0 }, faces: { leased: 1, ready: 0 } }, runner: { online: false }, people: { faces: 0 } });
    expect(lib.listPhotos({ prefix: null, cursor: null, limit: 10, people: [1] }).photos).toEqual([]);

    // Starting again on the upgraded database changes nothing.
    new Library(state, workerEnv);
    await new Promise((r) => setTimeout(r, 20));
    expect(rows("SELECT COUNT(*) AS n FROM photos")).toEqual([{ n: 5 }]);
  });
});
