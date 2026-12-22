import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { encryptSecret } from "../src/worker/dropbox";
import { Library } from "../src/worker/library";
import type { Env } from "../src/worker/http";
import { fakeAnthropic, result, sentImage } from "./anthropic-fake";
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
    // A tombstone inside the purge window: the alarm's clean-up deletes one deleted more than PURGE_AFTER ago, so a
    // date written down here goes stale and the row stops existing.
    add("gone", "/a/gone.jpg", "photo", new Date(Date.now() - 60_000).toISOString());
    for (const [k, v] of [["cursor", "c1"], ["listing_gen", "1"], ["gen", "1"]]) {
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

    // Linked now (the checks above need the alarm not to run yet): run the alarm as the runtime would, until nothing is left.
    sql.exec("INSERT INTO sync_state (key, value) VALUES ('refresh_token', ?)", sealed);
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

    // The one whose thumbnail had failed is tagged, and nothing else.
    expect(rows("SELECT p.dropbox_id, t.tag, t.source FROM photo_tags t JOIN photos p ON p.id = t.photo_id")).toEqual([{ dropbox_id: "id:bad", tag: "no_thumbnail", source: "app" }]);

    // The queue works over the old rows: render takes the HEIC only, faces the photo with a thumbnail only.
    const claim = async (kind: string) => ((await lib.runnerCall("Claim", { kinds: [kind], limit: 10 })) as { result: { items: { dropbox_id: string }[] } }).result.items.map((i) => i.dropbox_id);
    expect(await claim("render")).toEqual(["id:heic"]);
    expect(await claim("faces")).toEqual(["id:done"]);
    expect(lib.status()).toMatchObject({ photos: 4, deleted: 1, queues: { render: { leased: 1, ready: 0 }, faces: { leased: 1, ready: 0 } }, runner: { online: false }, people: { faces: 0 } });
    expect(lib.listPhotos({ prefixes: null, cursor: null, limit: 10, people: [1] }).photos).toEqual([]);

    // Starting again on the upgraded database changes nothing.
    new Library(state, workerEnv);
    await new Promise((r) => setTimeout(r, 20));
    expect(rows("SELECT COUNT(*) AS n FROM photos")).toEqual([{ n: 5 }]);
  });
});

// The schema exactly as git HEAD (the runner's columns, no captions or text index) creates it.
const FACES_SCHEMA = `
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
    seen_gen INTEGER NOT NULL DEFAULT 0,
    render_state TEXT NOT NULL DEFAULT 'pending',
    render_tries INTEGER NOT NULL DEFAULT 0,
    render_after INTEGER NOT NULL DEFAULT 0,
    render_error TEXT,
    face_tries INTEGER NOT NULL DEFAULT 0,
    face_after INTEGER NOT NULL DEFAULT 0,
    face_error TEXT,
    face_model TEXT
  );
  CREATE TABLE r2_trash (dropbox_id TEXT PRIMARY KEY);
  CREATE INDEX photos_timeline ON photos (COALESCE(taken_at, server_modified) DESC, id DESC) WHERE deleted_at IS NULL;
  CREATE INDEX photos_path ON photos (path_lower);
  CREATE INDEX photos_hash ON photos (content_hash);
  CREATE INDEX photos_deleted ON photos (deleted_at) WHERE deleted_at IS NOT NULL;
  CREATE INDEX photos_states ON photos (thumb_state, meta_state, face_state) WHERE deleted_at IS NULL;
  CREATE INDEX photos_thumb_todo ON photos (id) WHERE thumb_state = 'pending' AND kind = 'photo' AND deleted_at IS NULL;
  CREATE INDEX photos_meta_todo ON photos (meta_after, id) WHERE meta_state = 'pending' AND deleted_at IS NULL;
  CREATE INDEX photos_attention ON photos (id)
    WHERE deleted_at IS NULL AND (thumb_state = 'failed' OR meta_state = 'failed' OR render_state = 'failed' OR face_state = 'failed');
  CREATE INDEX photos_live_path ON photos (path_lower) WHERE deleted_at IS NULL;
  CREATE INDEX photos_render_todo ON photos (render_after, id) WHERE render_state = 'pending' AND thumb_state = 'unsupported' AND kind = 'photo' AND deleted_at IS NULL;
  CREATE INDEX photos_faces_todo ON photos (face_after, id) WHERE face_state = 'pending' AND thumb_state = 'done' AND kind = 'photo' AND deleted_at IS NULL;
`;

it("upgrades git HEAD's schema in place: caption columns, the text index filled in by the alarm, and the stage working over the old rows", async () => {
  const stub = workerEnv.LIBRARY.get(workerEnv.LIBRARY.idFromName("upgrade-captions"));
  await runInDurableObject(stub, async (_old: Library, state) => {
    const sql = state.storage.sql;
    await state.storage.deleteAlarm();
    for (const t of ["photo_text", "photo_tags", "caption_batches", "caption_batch_photos", "caption_usage", "r2_trash", "photos", "sync_state", "exclude_prefixes"]) sql.exec(`DROP TABLE IF EXISTS ${t}`);
    for (const stmt of FACES_SCHEMA.split(";").map((x) => x.trim()).filter(Boolean)) sql.exec(stmt);
    const add = (id: string, path: string, kind: string, extra: Record<string, string | number | null> = {}) => {
      const cols = { dropbox_id: `id:${id}`, path_lower: path.toLowerCase(), path_display: path, rev: "r", content_hash: `h-${id}`, size: 10,
        server_modified: "2020-01-02T03:04:05Z", taken_at: "2019-01-01T00:00:00Z", taken_source: "media_info", kind, thumb_state: "done", meta_state: "done", ...extra };
      sql.exec(`INSERT INTO photos (${Object.keys(cols).join(", ")}) VALUES (${Object.keys(cols).map(() => "?").join(", ")})`, ...Object.values(cols));
    };
    add("p1", "/Trips/Italy 2019/IMG_0001.jpg", "photo", { face_state: "done", face_model: "m1" });
    add("p2", "/Trips/Spain/IMG_0002.jpg", "photo", { taken_at: "2019-02-01T00:00:00Z" });
    add("heic", "/Trips/Italy 2019/IMG_0003.heic", "photo", { thumb_state: "unsupported" });
    add("clip", "/Trips/Italy 2019/clip.mov", "video", { thumb_state: "unsupported" });
    add("gone", "/Trips/Italy 2019/gone.jpg", "photo", { deleted_at: "2026-12-01T00:00:00Z" });
    add("bad", "/Trips/Spain/bad.jpg", "photo", { thumb_state: "failed", error: "thumbnail boom" });
    for (const id of ["p1", "p2"]) await workerEnv.BUCKET.put(`thumbs/id:${id}/sm.jpg`, `sm-of-${id}`, { customMetadata: { version: `h-${id}` } });
    sql.exec("INSERT INTO sync_state (key, value) VALUES ('cursor', 'c9')");
    const before = sql.exec("SELECT * FROM photos ORDER BY id").toArray();

    const env = { ...workerEnv, ANTHROPIC_API_KEY: "sk-ant-test" } as Env;
    const lib = new Library(state, env);
    await new Promise((r) => setTimeout(r, 20)); // the constructor's migration runs behind blockConcurrencyWhile
    const rows = (q: string) => sql.exec(q).toArray() as Record<string, unknown>[];
    const names = (q: string) => rows(q).map((r) => r.name);

    expect(names("SELECT name FROM pragma_table_info('photos')")).toEqual(
      expect.arrayContaining(["caption_state", "caption_tries", "caption_after", "caption_error", "caption_model", "caption", "tags"]),
    );
    expect(names("SELECT name FROM sqlite_master WHERE type = 'table'")).toEqual(expect.arrayContaining(["photo_text", "photo_tags", "caption_batches", "caption_batch_photos", "caption_usage"]));
    expect(names("SELECT name FROM sqlite_master WHERE type = 'trigger'").sort()).toEqual(["people_changed_delete", "people_changed_insert", "people_changed_update", "photo_embeddings_delete", "photo_no_thumbnail_off", "photo_no_thumbnail_on", "photo_tags_delete", "photo_text_delete", "photo_text_insert", "photo_text_update", "smart_example_keep", "smart_example_stale", "smart_score_drop"]);
    expect(names("SELECT name FROM sqlite_master WHERE type = 'index'")).toEqual(expect.arrayContaining(["photos_caption_todo", "photos_attention", "photos_faces_todo", "photos_timeline"]));
    // The index of photos in need of attention now knows about captions.
    expect(rows("SELECT sql FROM sqlite_master WHERE name = 'photos_attention'")[0].sql).toContain("caption_state");
    // Every old column and row is as it was; the new columns are at their defaults.
    const after = rows("SELECT * FROM photos ORDER BY id");
    // (the metadata of the live rows is queued again, for client_modified)
    for (const [i, b] of before.entries()) expect(after[i]).toMatchObject({ ...b, ...(b.deleted_at ? {} : { meta_state: "pending" }) });
    expect(after.map((r) => [r.caption_state, r.caption_tries, r.caption_after, r.caption, r.tags])).toEqual(after.map(() => ["pending", 0, 0, null, null]));
    expect(rows("SELECT value FROM sync_state WHERE key = 'cursor'")).toEqual([{ value: "c9" }]);

    // The text index of the old rows is filled in by the alarm that the upgrade arms, with no one asking.
    for (let i = 0; i < 100 && rows("SELECT 1 FROM sync_state WHERE key = 'fts_backfill'").length; i++) await new Promise((r) => setTimeout(r, 20));
    expect(rows("SELECT 1 FROM sync_state WHERE key = 'fts_backfill'")).toEqual([]);
    expect(rows("SELECT 1 FROM sync_state WHERE key = 'tags_backfill'")).toEqual([]); // the tags table's too (these rows have no tags)
    expect(rows("SELECT COUNT(*) AS n FROM photo_text")).toEqual([{ n: 6 }]);
    const found = (q: string) => lib.listPhotos({ prefixes: null, cursor: null, limit: 10, q }).photos.map((p) => p.dropboxId);
    expect(found("italy")).toEqual(["id:clip", "id:heic", "id:p1"]); // the deleted one is in the index but not in results
    expect(found("spain img")).toEqual(["id:p2"]);
    // New rows are kept by the triggers from now on.
    sql.exec("INSERT INTO photos (dropbox_id, path_lower, path_display, rev, size, server_modified, kind) VALUES ('id:new', '/new folder/x.jpg', '/New Folder/x.jpg', 'r', 1, '2021-01-01T00:00:00Z', 'photo')");
    expect(found("folder")).toEqual(["id:new"]);

    // The caption stage works over the old rows: the two photos with thumbnails are sent, nothing else.
    const fake = fakeAnthropic();
    await lib.alarm();
    sql.exec("UPDATE sync_state SET value = '1' WHERE key = 'caption_first_at'");
    await lib.alarm();
    expect(fake.created()).toHaveLength(1);
    expect(fake.last().requests.map((r) => sentImage(r)).sort()).toEqual(["sm-of-p1", "sm-of-p2"]);
    fake.end(fake.last(), (rs) => rs.map((r) => result.ok(r.custom_id, { caption: "An old photo of a cathedral", tags: ["cathedral"] })));
    sql.exec("DELETE FROM sync_state WHERE key IN ('caption_poll_at', 'caption_next_at')");
    await lib.alarm();
    expect(rows("SELECT dropbox_id, caption_state FROM photos WHERE caption_state = 'done' ORDER BY id")).toEqual([
      { dropbox_id: "id:p1", caption_state: "done" }, { dropbox_id: "id:p2", caption_state: "done" },
    ]);
    expect(found("cathedral")).toEqual(["id:p2", "id:p1"]); // newest first: p1 was taken in 2019-01, p2 in 2019-02
    expect(lib.status()).toMatchObject({ photos: 6, captions: { enabled: true, counts: { done: 2, pending: 3 }, messages: 2, inputTokens: 960, outputTokens: 260 } });
    expect(lib.status().failed.map((f) => f.stage)).toEqual(["thumbnail"]);

    // Starting again on the upgraded database changes nothing.
    new Library(state, env);
    await new Promise((r) => setTimeout(r, 20));
    expect(rows("SELECT COUNT(*) AS n FROM photos")).toEqual([{ n: 7 }]);
    expect(rows("SELECT COUNT(*) AS n FROM photo_text")).toEqual([{ n: 7 }]);
    expect(rows("SELECT 1 FROM sync_state WHERE key = 'fts_backfill'")).toEqual([]);
    await state.storage.deleteAlarm();
  });
});

// The people and faces tables exactly as git HEAD creates them (no per-face model, no similarity, decisions or merge log).
const HEAD_PEOPLE_SCHEMA = `
  CREATE TABLE people (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, hidden INTEGER NOT NULL DEFAULT 0, cover_face_id INTEGER);
  CREATE TABLE faces (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    photo_id INTEGER NOT NULL,
    x REAL NOT NULL, y REAL NOT NULL, w REAL NOT NULL, h REAL NOT NULL,
    det_score REAL NOT NULL,
    embedding BLOB NOT NULL,
    person_id INTEGER,
    assigned_by TEXT,
    assign_score REAL,
    rev INTEGER NOT NULL,
    gone INTEGER NOT NULL DEFAULT 0,
    gone_at INTEGER
  );
  CREATE TABLE face_rejections (face_id INTEGER NOT NULL, person_id INTEGER NOT NULL, PRIMARY KEY (face_id, person_id)) WITHOUT ROWID;
  CREATE TABLE face_trash (face_id INTEGER PRIMARY KEY);
  CREATE INDEX faces_person ON faces (person_id, photo_id) WHERE gone = 0;
  CREATE INDEX faces_cover ON faces (person_id, det_score DESC) WHERE gone = 0;
  CREATE INDEX faces_photo ON faces (photo_id) WHERE gone = 0;
  CREATE INDEX faces_rev ON faces (rev, id);
  CREATE INDEX faces_gone ON faces (gone_at) WHERE gone = 1;
  CREATE INDEX face_rejections_person ON face_rejections (person_id);
`;

it("upgrades git HEAD's people and faces tables in place: the model column, the new tables, and merging over the old rows", async () => {
  const stub = workerEnv.LIBRARY.get(workerEnv.LIBRARY.idFromName("upgrade-merging"));
  await runInDurableObject(stub, async (_old: Library, state) => {
    const sql = state.storage.sql;
    await state.storage.deleteAlarm();
    for (const t of ["people", "faces", "face_rejections", "face_trash", "person_similarity", "person_different", "auto_merges", "people_changes"]) sql.exec(`DROP TABLE IF EXISTS ${t}`);
    sql.exec("DELETE FROM sync_state");
    sql.exec("DELETE FROM photos");
    for (const stmt of HEAD_PEOPLE_SCHEMA.split(";").map((x) => x.trim()).filter(Boolean)) sql.exec(stmt);
    const unit = (i: number) => {
      const v = new Float32Array(512);
      v[i] = 1;
      return v.buffer as ArrayBuffer;
    };
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) {
      sql.exec(
        `INSERT INTO photos (dropbox_id, path_lower, path_display, rev, content_hash, size, server_modified, kind, thumb_state, meta_state, face_state, face_model)
         VALUES (?, ?, ?, 'r', ?, 10, '2020-01-02T03:04:05Z', 'photo', 'done', 'done', 'done', 'buffalo_l@1')`,
        `id:u${n}`, `/u/${n}.jpg`, `/u/${n}.jpg`, `h-u${n}`,
      );
    }
    // Mum (named, two faces the user placed), a five-face group nobody has named, a hidden stranger, one rejection.
    sql.exec("INSERT INTO people (name, hidden, cover_face_id) VALUES ('Mum', 0, 1), (NULL, 0, 3), ('Stranger', 1, 8)");
    const face = (id: number, photo: number, person: number | null, by: string | null) =>
      sql.exec(
        "INSERT INTO faces (id, photo_id, x, y, w, h, det_score, embedding, person_id, assigned_by, rev) VALUES (?, ?, 0.1, 0.1, 0.2, 0.2, 0.9, ?, ?, ?, ?)",
        id, photo, unit(id), person, by, id,
      );
    face(1, 1, 1, "user"); face(2, 2, 1, "user");
    for (const id of [3, 4, 5, 6, 7]) face(id, id - 1, 2, "auto");
    face(8, 8, 3, "user");
    sql.exec("INSERT INTO face_rejections (face_id, person_id) VALUES (3, 3)");
    sql.exec("INSERT INTO sync_state (key, value) VALUES ('face_rev', '8')");

    const lib = new Library(state, workerEnv);
    await new Promise((r) => setTimeout(r, 20));
    const rows = (q: string) => sql.exec(q).toArray() as Record<string, unknown>[];
    const names = (q: string) => rows(q).map((r) => r.name);
    expect(names("SELECT name FROM pragma_table_info('faces')")).toContain("model");
    expect(names("SELECT name FROM pragma_table_info('people')")).toEqual(expect.arrayContaining(["cover_chosen", "representatives", "core_faces"]));
    expect(names("SELECT name FROM sqlite_master WHERE type = 'table'")).toEqual(expect.arrayContaining(["person_similarity", "person_different", "change_log", "people_changes"]));
    expect(names("SELECT name FROM sqlite_master WHERE type = 'index'")).toEqual(
      expect.arrayContaining(["person_similarity_a", "person_similarity_b", "person_similarity_score", "person_different_b", "change_log_person"]),
    );
    // Nothing was lost.
    expect(rows("SELECT COUNT(*) AS n FROM faces")).toEqual([{ n: 8 }]);
    expect(rows("SELECT id, name, hidden, cover_face_id FROM people ORDER BY id")).toEqual([
      { id: 1, name: "Mum", hidden: 0, cover_face_id: 1 }, { id: 2, name: null, hidden: 0, cover_face_id: 3 }, { id: 3, name: "Stranger", hidden: 1, cover_face_id: 8 },
    ]);
    expect(rows("SELECT face_id, person_id FROM face_rejections")).toEqual([{ face_id: 3, person_id: 3 }]);
    expect(lib.listPeople(false, null, false).people.map((p) => [p.name, p.faces])).toEqual([["Mum", 2], [null, 5]]);

    // Every person who existed before changes were logged is in a first pull, named or hidden as they are.
    const feed = (await lib.runnerCall("PullPeople", { since: "" })) as { result: { people: unknown[]; next: string; more: boolean } };
    expect(feed.result).toMatchObject({ people: [{ id: 1, named: true, hidden: false }, { id: 2, named: false, hidden: false }, { id: 3, named: true, hidden: true }], more: false });

    // The runner is told the model of faces made before faces kept one: their photo's.
    const pull = (await lib.runnerCall("PullFaces", { embeddings: false })) as { result: { faces: { id: number; model: string }[] } };
    expect(pull.result.faces.map((f) => f.model)).toEqual(Array(8).fill("buffalo_l@1"));
    // New faces carry their own.
    const claim = (await lib.runnerCall("Claim", { kinds: ["faces"], limit: 1 })) as { result: { items: { photo_id: number }[]; reassign_ready: boolean; auto_merge: boolean } };
    expect(claim.result).toMatchObject({ items: [], reassign_ready: false, auto_merge: true });

    // The new work runs over the old rows: the similarity list, a refused pair, and an automatic merge with its undo.
    const call = async (method: string, args: unknown) => ((await lib.runnerCall(method, args)) as { result: any }).result;
    expect(await call("SimilarityReplace", { generation: 1, final: true, pairs: [{ person_a: 2, person_b: 1, score: 0.8, faces_a: [3, 4, 1], faces_b: [1] }, { person_a: 1, person_b: 3, score: 0.7, faces_a: [], faces_b: [] }] })).toEqual({ stored: 2, skipped: 0, live: true });
    expect(lib.similarPeople(1, 10).map((s) => [s.person.id, s.mine.map((f) => f.id), s.theirs.map((f) => f.id)])).toEqual([[2, [1], [3, 4]]]); // the hidden one is left out; faces of the other person only
    const refused = await call("ProposeMerges", { merges: [{ person_a: 1, person_b: 3, score: 0.7 }] });
    expect(refused.refused).toEqual([{ index: 0, reason: "hidden" }]);
    const merged = await call("ProposeMerges", { merges: [{ person_a: 1, person_b: 2, score: 0.8 }] });
    expect(merged.applied).toEqual([{ from: 2, into: 1, faces: 5 }]);
    expect(((await lib.runnerCall("PullPeople", { since: feed.result.next })) as { result: { people: unknown[] } }).result.people).toEqual([{ id: 2, gone: true }]);
    expect(rows("SELECT person_id, assigned_by, COUNT(*) AS n FROM faces GROUP BY 1, 2 ORDER BY 1, 2")).toEqual([
      { person_id: 1, assigned_by: "auto", n: 5 }, { person_id: 1, assigned_by: "user", n: 2 }, { person_id: 3, assigned_by: "user", n: 1 },
    ]);
    const [m] = lib.changes().changes;
    const fresh = lib.undoChange(m.id, "u1");
    expect(fresh).toMatchObject({ name: null, faces: 5 });
    expect(rows("SELECT person_a, person_b FROM person_different")).toEqual([{ person_a: 1, person_b: fresh.id }]);
    expect((await call("PullFaces", { since: "", embeddings: false })).faces.find((f: { id: number }) => f.id === 3)).toMatchObject({ person_id: fresh.id, assigned_by: "auto", rejected: [1, 3] });

    // The new columns work on the old rows: stored typical faces, and a chosen picture.
    expect(await call("Representatives", { people: [{ person_id: 1, faces: [2, 1, 8], core: [1] }] })).toEqual({ stored: 1, skipped: 0 });
    expect(lib.personPictures(1)).toMatchObject({ faces: [{ id: 2 }, { id: 1 }], fromRunner: true });
    expect(lib.patchPerson(1, undefined, undefined, 2).coverFaceId).toBe(2);

    // Starting again on the upgraded database changes nothing.
    new Library(state, workerEnv);
    await new Promise((r) => setTimeout(r, 20));
    expect(rows("SELECT COUNT(*) AS n FROM faces")).toEqual([{ n: 8 }]);
    expect(rows("SELECT COUNT(*) AS n FROM person_different")).toEqual([{ n: 1 }]);
    expect(rows("SELECT COUNT(DISTINCT person_id) AS n FROM people_changes")).toEqual([{ n: 4 }]); // the three, and the fresh group
    await state.storage.deleteAlarm();
  });
});

it("puts the metadata of existing rows back in the queue when client_modified is added, and arms the alarm", async () => {
  const sealed = await encryptSecret(workerEnv.TOKEN_KEY!, "the-refresh-token");
  const stub = workerEnv.LIBRARY.get(workerEnv.LIBRARY.idFromName("upgrade-client-modified"));
  await runInDurableObject(stub, async (_old: Library, state) => {
    const sql = state.storage.sql;
    await state.storage.deleteAlarm();
    for (const t of ["photo_text", "photo_tags", "caption_batches", "caption_batch_photos", "caption_usage", "r2_trash", "photos", "sync_state", "exclude_prefixes"]) sql.exec(`DROP TABLE IF EXISTS ${t}`);
    for (const stmt of FACES_SCHEMA.split(";").map((x) => x.trim()).filter(Boolean)) sql.exec(stmt);
    const add = (id: string, extra: Record<string, string | number | null>) => {
      const cols = { dropbox_id: `id:${id}`, path_lower: `/a/${id}.jpg`, path_display: `/a/${id}.jpg`, rev: "r", content_hash: `h-${id}`, size: 10,
        server_modified: "2020-01-02T03:04:05Z", taken_at: "2020-01-02T03:04:05Z", taken_source: "modified", kind: "photo", thumb_state: "done", meta_state: "done", ...extra };
      sql.exec(`INSERT INTO photos (${Object.keys(cols).join(", ")}) VALUES (${Object.keys(cols).map(() => "?").join(", ")})`, ...Object.values(cols));
    };
    add("old", { meta_tries: 3, meta_after: 99 }); // dated by the upload time
    add("sure", { taken_at: "2015-05-12T15:50:38Z", taken_source: "media_info" });
    add("gone", { deleted_at: "2026-12-01T00:00:00Z" });
    add("failed", { meta_state: "failed", meta_error: "boom" });
    sql.exec("INSERT INTO sync_state (key, value) VALUES ('refresh_token', ?)", sealed);

    const fake = fakeDropbox();
    fake.on.metadata = (id) =>
      new Response(JSON.stringify({ ".tag": "file", client_modified: "2016-05-06T07:08:09Z", ...(id === "id:sure" ? { media_info: mediaInfo({ time: "2015-05-12T15:50:38Z" }) } : {}) }));
    const lib = new Library(state, workerEnv);
    // The migration armed the alarm: no one asks for the work, and the runtime runs it.
    await new Promise((r) => setTimeout(r, 20)); // the constructor's migration runs behind blockConcurrencyWhile
    for (let i = 0; i < 100 && (sql.exec("SELECT 1 FROM photos WHERE meta_state = 'pending' AND deleted_at IS NULL").toArray().length || (await state.storage.getAlarm()) !== null); i++) await new Promise((r) => setTimeout(r, 20));
    const rows = (q: string) => sql.exec(q).toArray() as Record<string, unknown>[];
    expect(rows("SELECT dropbox_id, meta_state, meta_tries, meta_after, client_modified, taken_at, taken_source FROM photos ORDER BY id")).toEqual([
      { dropbox_id: "id:old", meta_state: "done", meta_tries: 0, meta_after: 0, client_modified: "2016-05-06T07:08:09Z", taken_at: "2016-05-06T07:08:09Z", taken_source: "client_modified" },
      { dropbox_id: "id:sure", meta_state: "done", meta_tries: 0, meta_after: 0, client_modified: "2016-05-06T07:08:09Z", taken_at: "2015-05-12T15:50:38Z", taken_source: "media_info" },
      { dropbox_id: "id:gone", meta_state: "done", meta_tries: 0, meta_after: 0, client_modified: null, taken_at: "2020-01-02T03:04:05Z", taken_source: "modified" }, // tombstoned: left alone
      { dropbox_id: "id:failed", meta_state: "done", meta_tries: 0, meta_after: 0, client_modified: "2016-05-06T07:08:09Z", taken_at: "2016-05-06T07:08:09Z", taken_source: "client_modified" },
    ]);
    expect(fake.all.filter((c) => c.route === "get_metadata").map((c) => c.ids![0]).sort()).toEqual(["id:failed", "id:old", "id:sure"]);
    expect(lib.status().dates).toEqual({ client_modified: 2, media_info: 1 });

    // Starting again does not queue it again.
    await state.storage.deleteAlarm();
    new Library(state, workerEnv);
    await new Promise((r) => setTimeout(r, 20));
    expect(rows("SELECT COUNT(*) AS n FROM photos WHERE meta_state = 'pending'")).toEqual([{ n: 0 }]);
    expect(await state.storage.getAlarm()).toBeNull();
  });
});

it("keeps what is known of each date source when the sources get their own columns, and queues the metadata again", async () => {
  const stub = workerEnv.LIBRARY.get(workerEnv.LIBRARY.idFromName("upgrade-date-sources"));
  await runInDurableObject(stub, async (_old: Library, state) => {
    const sql = state.storage.sql;
    await state.storage.deleteAlarm();
    for (const t of ["photo_text", "photo_tags", "caption_batches", "caption_batch_photos", "caption_usage", "r2_trash", "photos", "sync_state", "exclude_prefixes"]) sql.exec(`DROP TABLE IF EXISTS ${t}`);
    for (const stmt of FACES_SCHEMA.split(";").map((x) => x.trim()).filter(Boolean)) sql.exec(stmt);
    const add = (id: string, taken: string, source: string, extra: Record<string, string | number | null> = {}) => {
      const cols = { dropbox_id: `id:${id}`, path_lower: `/a/${id}.jpg`, path_display: `/a/${id}.jpg`, rev: "r", content_hash: `h-${id}`, size: 10,
        server_modified: "2020-01-02T03:04:05Z", taken_at: taken, taken_source: source, kind: "photo", thumb_state: "done", meta_state: "done", ...extra };
      sql.exec(`INSERT INTO photos (${Object.keys(cols).join(", ")}) VALUES (${Object.keys(cols).map(() => "?").join(", ")})`, ...Object.values(cols));
    };
    add("info", "2015-05-12T15:50:38Z", "media_info");
    add("name", "2019-07-04T12:34:56Z", "filename");
    add("exif", "2018-01-02T03:04:05Z", "exif");
    add("upload", "2020-01-02T03:04:05Z", "modified");
    add("gone", "2014-01-01T00:00:00Z", "media_info", { deleted_at: "2026-12-01T00:00:00Z" });

    const lib = new Library(state, workerEnv); // not linked to Dropbox: nothing runs, so what the migration left can be seen
    await new Promise((r) => setTimeout(r, 20));
    const rows = (q: string) => sql.exec(q).toArray() as Record<string, unknown>[];
    const dates = "SELECT dropbox_id, meta_state, taken_at, taken_source, date_media_info, date_filename, date_exif_original, date_exif_digitized, date_exif_modified, date_gps, exif_offset FROM photos ORDER BY id";
    const none = { date_exif_digitized: null, date_exif_modified: null, date_gps: null, exif_offset: null };
    const expected = [
      { dropbox_id: "id:info", meta_state: "pending", taken_at: "2015-05-12T15:50:38Z", taken_source: "media_info", date_media_info: "2015-05-12T15:50:38Z", date_filename: null, date_exif_original: null, ...none },
      { dropbox_id: "id:name", meta_state: "pending", taken_at: "2019-07-04T12:34:56Z", taken_source: "filename", date_media_info: null, date_filename: "2019-07-04T12:34:56Z", date_exif_original: null, ...none },
      { dropbox_id: "id:exif", meta_state: "pending", taken_at: "2018-01-02T03:04:05Z", taken_source: "exif_original", date_media_info: null, date_filename: null, date_exif_original: "2018-01-02T03:04:05Z", ...none },
      { dropbox_id: "id:upload", meta_state: "pending", taken_at: "2020-01-02T03:04:05Z", taken_source: "modified", date_media_info: null, date_filename: null, date_exif_original: null, ...none },
      { dropbox_id: "id:gone", meta_state: "done", taken_at: "2014-01-01T00:00:00Z", taken_source: "media_info", date_media_info: "2014-01-01T00:00:00Z", date_filename: null, date_exif_original: null, ...none },
    ];
    expect(rows(dates)).toEqual(expected);
    expect(lib.status().dateOrder).toEqual(["media_info", "exif_original", "exif_digitized", "exif_modified", "gps", "filename", "client_modified", "modified"]);
    expect(rows("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'photos_date_%' ORDER BY name").map((r) => r.name)).toEqual([
      "photos_date_client_modified", "photos_date_exif_digitized", "photos_date_exif_modified", "photos_date_exif_original", "photos_date_filename", "photos_date_gps", "photos_date_media_info",
    ]);

    // Starting again changes nothing: the seed and the queueing happen once.
    sql.exec("UPDATE photos SET meta_state = 'done'");
    new Library(state, workerEnv);
    await new Promise((r) => setTimeout(r, 20));
    expect(rows(dates)).toEqual(expected.map((r) => ({ ...r, meta_state: "done" })));
  });
});

it("moves the log of automatic merges into the log of changes, keeping ids, and its Undo still works", async () => {
  const stub = workerEnv.LIBRARY.get(workerEnv.LIBRARY.idFromName("upgrade-change-log"));
  await runInDurableObject(stub, async (_old: Library, state) => {
    const sql = state.storage.sql;
    await state.storage.deleteAlarm();
    sql.exec("DROP TABLE IF EXISTS change_log");
    sql.exec(`CREATE TABLE auto_merges (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, from_id INTEGER NOT NULL, into_id INTEGER NOT NULL,
      score REAL NOT NULL, faces INTEGER NOT NULL, face_ids TEXT NOT NULL, undone_at INTEGER)`);
    sql.exec("CREATE INDEX auto_merges_into ON auto_merges (into_id)");
    sql.exec("DELETE FROM faces");
    sql.exec("DELETE FROM people");
    sql.exec("INSERT INTO people (id, name) VALUES (1, 'Mum')");
    for (const id of [1, 2]) {
      sql.exec("INSERT INTO photos (dropbox_id, path_lower, path_display, rev, content_hash, size, server_modified, kind) VALUES (?, ?, ?, 'r', ?, 10, '2020-01-02T03:04:05Z', 'photo')", `id:c${id}`, `/c/${id}.jpg`, `/c/${id}.jpg`, `h-c${id}`);
      sql.exec("INSERT INTO faces (id, photo_id, x, y, w, h, det_score, embedding, person_id, assigned_by, rev) VALUES (?, (SELECT MAX(id) FROM photos), 0.1, 0.1, 0.2, 0.2, 0.9, zeroblob(2048), 1, 'auto', ?)", id, id);
    }
    sql.exec("INSERT INTO auto_merges (id, at, from_id, into_id, score, faces, face_ids, undone_at) VALUES (7, ?, 5, 1, 0.8, 2, '[1,2]', NULL), (8, 1, 6, 1, 0.7, 1, '[3]', 5)", Date.now());
    const lib = new Library(state, workerEnv);
    await new Promise((r) => setTimeout(r, 20));
    const rows = (q: string) => sql.exec(q).toArray() as Record<string, unknown>[];
    expect(rows("SELECT name FROM sqlite_master WHERE name = 'auto_merges'")).toEqual([]);
    expect(rows("SELECT id, kind, person_id, source_id, faces, undone_at FROM change_log ORDER BY id")).toEqual([
      { id: 7, kind: "auto_merge", person_id: 1, source_id: 5, faces: 2, undone_at: null },
      { id: 8, kind: "auto_merge", person_id: 1, source_id: 6, faces: 1, undone_at: 5 },
    ]);
    expect(lib.changes().changes.map((c) => [c.id, c.kind, c.person?.name])).toEqual([[7, "auto_merge", "Mum"]]);
    expect(lib.undoChange(7, "u1")).toMatchObject({ name: null, faces: 2 });
    // Starting again changes nothing.
    new Library(state, workerEnv);
    await new Promise((r) => setTimeout(r, 20));
    expect(rows("SELECT COUNT(*) AS n FROM change_log")).toEqual([{ n: 2 }]);
    await state.storage.deleteAlarm();
  });
});

it("replaces the status indexes made before they held trashed_at, which could not cover status()", async () => {
  const stub = workerEnv.LIBRARY.get(workerEnv.LIBRARY.idFromName("old-indexes"));
  await runInDurableObject(stub, async (_old: Library, state) => {
    const sql = state.storage.sql;
    await state.storage.deleteAlarm();
    sql.exec("DROP INDEX photos_status");
    sql.exec("DROP INDEX photos_source");
    sql.exec("CREATE INDEX photos_status ON photos (thumb_state, meta_state, face_state, render_state, kind, deleted_at) WHERE deleted_at IS NULL");
    sql.exec("CREATE INDEX photos_source ON photos (taken_source) WHERE deleted_at IS NULL");
    new Library(state, workerEnv);
    await new Promise((r) => setTimeout(r, 20)); // the constructor's migration runs behind blockConcurrencyWhile
    const plan = (q: string) => sql.exec(`EXPLAIN QUERY PLAN ${q}`).toArray().map((r) => r.detail).join(" | ");
    expect(plan("SELECT thumb_state, meta_state, face_state, render_state, embed_state, kind, COUNT(*) AS n FROM photos WHERE deleted_at IS NULL AND trashed_at IS NULL GROUP BY 1, 2, 3, 4, 5, 6")).toContain("COVERING INDEX photos_status");
    expect(plan("SELECT taken_source, COUNT(*) AS n FROM photos WHERE deleted_at IS NULL AND trashed_at IS NULL GROUP BY 1")).toContain("COVERING INDEX photos_source");
  });
});

it("queues the videos indexed before locations were read, and only those with a poster and no position", async () => {
  const stub = workerEnv.LIBRARY.get(workerEnv.LIBRARY.idFromName("upgrade-locate"));
  await runInDurableObject(stub, async (_old: Library, state) => {
    const sql = state.storage.sql;
    await state.storage.deleteAlarm();
    const add = (id: string, kind: string, video: string, extra: Record<string, string | number | null> = {}) => {
      const cols = { dropbox_id: `id:${id}`, path_lower: `/a/${id}`, path_display: `/a/${id}`, rev: "r", content_hash: `h-${id}`, size: 10,
        server_modified: "2020-01-02T03:04:05Z", kind, thumb_state: "done", meta_state: "done", video_state: video, ...extra };
      sql.exec(`INSERT INTO photos (${Object.keys(cols).join(", ")}) VALUES (${Object.keys(cols).map(() => "?").join(", ")})`, ...Object.values(cols));
    };
    add("plain", "video", "done");
    add("placed", "video", "done", { lat: 1, lon: 2 });
    add("waiting", "video", "pending");
    add("failed", "video", "failed");
    add("photo", "photo", "done");
    add("tombstone", "video", "done", { deleted_at: "2099-01-01T00:00:00Z" });
    add("bin", "video", "done", { trashed_at: "2024-01-01T00:00:00.000Z" });
    // The table as the version before the locate columns made it.
    sql.exec("DROP INDEX IF EXISTS photos_locate_todo");
    sql.exec("DROP INDEX photos_attention");
    for (const c of ["locate_state", "locate_tries", "locate_after", "locate_error"]) sql.exec(`ALTER TABLE photos DROP COLUMN ${c}`);

    const lib = new Library(state, workerEnv);
    await new Promise((r) => setTimeout(r, 20));
    const rows = (q: string) => sql.exec(q).toArray() as Record<string, unknown>[];
    expect(rows("SELECT dropbox_id, locate_state, locate_tries, locate_after FROM photos ORDER BY id")).toEqual([
      { dropbox_id: "id:plain", locate_state: "pending", locate_tries: 0, locate_after: 0 },
      { dropbox_id: "id:placed", locate_state: "done", locate_tries: 0, locate_after: 0 },
      { dropbox_id: "id:waiting", locate_state: "done", locate_tries: 0, locate_after: 0 },
      { dropbox_id: "id:failed", locate_state: "done", locate_tries: 0, locate_after: 0 },
      { dropbox_id: "id:photo", locate_state: "done", locate_tries: 0, locate_after: 0 },
      { dropbox_id: "id:tombstone", locate_state: "done", locate_tries: 0, locate_after: 0 },
      { dropbox_id: "id:bin", locate_state: "pending", locate_tries: 0, locate_after: 0 },
    ]);
    expect(rows("SELECT name FROM sqlite_master WHERE name IN ('photos_locate_todo', 'photos_attention', 'photos_place') ORDER BY name").map((r) => r.name)).toEqual(["photos_attention", "photos_locate_todo", "photos_place"]);
    const claim = (await lib.runnerCall("Claim", { kinds: ["locate"], limit: 10 })) as { result: { items: { dropbox_id: string }[] } };
    expect(claim.result.items.map((i) => i.dropbox_id)).toEqual(["id:plain"]); // the one in the bin waits for its undo
    expect(lib.status()).toMatchObject({ queues: { locate: { leased: 1, ready: 0, failed: 0 } } });

    // Starting again changes nothing: the migration ran once.
    sql.exec("UPDATE photos SET locate_state = 'done' WHERE dropbox_id = 'id:plain'");
    new Library(state, workerEnv);
    await new Promise((r) => setTimeout(r, 20));
    expect(rows("SELECT locate_state FROM photos WHERE dropbox_id = 'id:plain'")).toEqual([{ locate_state: "done" }]);
  });
});


it("queues every photo already there for its embedding, and remakes the indexes that need the new column", async () => {
  const stub = workerEnv.LIBRARY.get(workerEnv.LIBRARY.idFromName("upgrade-embed"));
  await runInDurableObject(stub, async (_old: Library, state) => {
    const sql = state.storage.sql;
    await state.storage.deleteAlarm();
    sql.exec(`INSERT INTO photos (dropbox_id, path_lower, path_display, rev, size, server_modified, kind, thumb_state, meta_state)
      VALUES ('id:a', '/a', '/a', 'r', 10, '2020-01-02T03:04:05Z', 'photo', 'done', 'done')`);
    // The table as the version before the embedding columns made it.
    for (const index of ["photos_embed_todo", "photos_status", "photos_attention", "photos_sample"]) sql.exec(`DROP INDEX ${index}`);
    sql.exec("CREATE INDEX photos_status ON photos (thumb_state, meta_state, face_state, render_state, kind, trashed_at, deleted_at) WHERE deleted_at IS NULL");
    sql.exec("CREATE INDEX photos_attention ON photos (id) WHERE deleted_at IS NULL AND face_state = 'failed'");
    for (const c of ["embed_state", "embed_tries", "embed_after", "embed_error"]) sql.exec(`ALTER TABLE photos DROP COLUMN ${c}`);

    const lib = new Library(state, workerEnv);
    await new Promise((r) => setTimeout(r, 20));
    const rows = (q: string) => sql.exec(q).toArray() as Record<string, unknown>[];
    expect(rows("SELECT embed_state, embed_tries, embed_after, embed_error FROM photos")).toEqual([{ embed_state: "pending", embed_tries: 0, embed_after: 0, embed_error: null }]);
    for (const index of ["photos_status", "photos_attention", "photos_embed_todo"]) {
      expect(String(rows(`SELECT sql FROM sqlite_master WHERE name = '${index}'`)[0].sql)).toContain("embed_");
    }
    expect(lib.status()).toMatchObject({ embed: { pending: 1 }, queues: { embed: { ready: 1 } } });
  });
});

// The classifier of clutter's own schema, exactly as the version before smart tags (git 37186e0) created it.
const CLUTTER_SCHEMA = [
  `CREATE TABLE clutter_examples (
    id INTEGER PRIMARY KEY, mark TEXT NOT NULL CHECK (mark IN ('yes', 'no')), model TEXT NOT NULL, embedding BLOB NOT NULL,
    content_hash TEXT, kept_at TEXT NOT NULL)`,
  `CREATE TRIGGER clutter_example_keep BEFORE DELETE ON photos BEGIN
    INSERT INTO clutter_examples (mark, model, embedding, content_hash, kept_at)
      SELECT CASE t.tag WHEN 'clutter_yes' THEN 'yes' ELSE 'no' END, e.model, e.embedding, old.content_hash, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      FROM photo_embeddings e JOIN photo_tags t ON t.photo_id = e.photo_id
      WHERE e.photo_id = old.id AND t.tag IN ('clutter_yes', 'clutter_no') AND t.removed = 0;
  END`,
  `CREATE TABLE clutter_model (
    id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL, model TEXT NOT NULL, weights BLOB NOT NULL, bias REAL NOT NULL,
    yes INTEGER NOT NULL, no INTEGER NOT NULL, background INTEGER NOT NULL, trained_at INTEGER NOT NULL)`,
  "CREATE TABLE clutter_scores (photo_id INTEGER PRIMARY KEY, score REAL NOT NULL)",
  "CREATE INDEX clutter_scores_rank ON clutter_scores (score DESC, photo_id DESC)",
  "CREATE TRIGGER clutter_score_drop AFTER DELETE ON photo_embeddings BEGIN DELETE FROM clutter_scores WHERE photo_id = old.photo_id; END",
  `CREATE TRIGGER clutter_example_stale AFTER INSERT ON clutter_examples BEGIN
    INSERT OR REPLACE INTO sync_state (key, value) VALUES ('clutter_stale', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
  END`,
];

describe("the classifier of clutter's data", () => {
  // Makes a Library as the old version left one, then starts the new one on it.
  // The alarm's time, once there is one. The start arms it for now, so the runtime may be running it at this moment,
  // and while an alarm runs there is none: it arms the next one as it ends.
  async function armed(state: DurableObjectState): Promise<number | null> {
    for (let i = 0; i < 100; i++) {
      const at = await state.storage.getAlarm();
      if (at !== null) return at;
      await new Promise((r) => setTimeout(r, 20));
    }
    return null;
  }

  async function upgrade(name: string, make: (sql: SqlStorage) => void, check: (lib: Library, sql: SqlStorage, state: DurableObjectState) => Promise<void> | void): Promise<void> {
    const stub = workerEnv.LIBRARY.get(workerEnv.LIBRARY.idFromName(name));
    await runInDurableObject(stub, async (_old: Library, state) => {
      const sql = state.storage.sql;
      await state.storage.deleteAlarm();
      for (const t of ["smart_example_keep", "smart_example_stale", "smart_score_drop"]) sql.exec(`DROP TRIGGER ${t}`);
      for (const t of ["smart_tags", "smart_examples", "smart_models", "smart_scores", "smart_scan"]) sql.exec(`DROP TABLE ${t}`);
      make(sql);
      const lib = new Library(state, workerEnv);
      await new Promise((r) => setTimeout(r, 20));
      await check(lib, sql, state);
      await state.storage.deleteAlarm();
    });
  }
  const all = (sql: SqlStorage, q: string) => sql.exec(q).toArray() as Record<string, unknown>[];
  const addPhoto = (sql: SqlStorage, id: string) =>
    sql.exec("INSERT INTO photos (dropbox_id, path_lower, path_display, rev, content_hash, size, server_modified, kind, thumb_state, embed_state) VALUES (?, ?, ?, 'r', ?, 1, '2020-01-01T00:00:00Z', 'photo', 'done', 'done')", `id:${id}`, `/${id}`, `/${id}`, `h-${id}`);
  const vector = (axis: number) => {
    const v = new Float32Array(768);
    v[axis] = 1;
    return v.buffer as ArrayBuffer;
  };
  const marksAndEmbeddings = (sql: SqlStorage) => {
    for (const [id, tag] of [[1, "clutter_yes"], [2, "clutter_no"], [3, null]] as const) {
      addPhoto(sql, `p${id}`);
      sql.exec("INSERT INTO photo_embeddings (photo_id, model, embedding) VALUES (?, 'm', ?)", id, vector(id));
      if (tag) sql.exec("INSERT INTO photo_tags (photo_id, tag, source) VALUES (?, ?, 'user')", id, tag);
    }
    sql.exec("INSERT INTO photo_tags (photo_id, tag, source) VALUES (1, 'desk', 'user')");
    sql.exec("UPDATE photos SET tags = '[\"desk\"]' WHERE id = 1");
  };

  it("becomes the smart tag Clutter's: marks, an album naming them, kept examples, the model and the suggestions", async () => {
    await upgrade("upgrade-smart", (sql) => {
      for (const statement of CLUTTER_SCHEMA) sql.exec(statement);
      marksAndEmbeddings(sql);
      sql.exec("INSERT INTO clutter_examples (mark, model, embedding, content_hash, kept_at) VALUES ('yes', 'm', ?, 'h-gone', '2026-01-01T00:00:00.000Z')", vector(4));
      sql.exec("DELETE FROM sync_state");
      sql.exec("INSERT INTO clutter_model (id, version, model, weights, bias, yes, no, background, trained_at) VALUES (1, 4, 'm', ?, -1.5, 6, 1, 300, 1234)", vector(7));
      sql.exec("INSERT INTO clutter_scores (photo_id, score) VALUES (3, 0.75)");
      sql.exec("INSERT INTO albums (name, filter, created_at) VALUES ('Marked', 'excluded=1&tag=clutter_yes&tag=desk', 1)");
    }, async (lib, sql, state) => {
      const [{ id }] = all(sql, "SELECT id FROM smart_tags") as { id: number }[];
      expect(all(sql, "SELECT name, description, stale_at FROM smart_tags")).toEqual([
        { name: "Clutter", description: "Photos taken for a passing purpose: work in progress, receipts, labels.", stale_at: null },
      ]);
      expect(all(sql, "SELECT photo_id, tag, source, removed FROM photo_tags ORDER BY photo_id, tag")).toEqual([
        { photo_id: 1, tag: "desk", source: "user", removed: 0 },
        { photo_id: 1, tag: `smartyes_${id}`, source: "user", removed: 0 },
        { photo_id: 2, tag: `smartno_${id}`, source: "user", removed: 0 },
      ]);
      // The cache of visible tags never held the hidden ones.
      expect(all(sql, "SELECT tags FROM photos WHERE id = 1")).toEqual([{ tags: '["desk"]' }]);
      expect(all(sql, "SELECT filter FROM albums")).toEqual([{ filter: `excluded=1&tag=desk&tag=smartyes_${id}` }]);
      expect(all(sql, "SELECT smart_id, mark, model, length(embedding) AS bytes, content_hash, kept_at FROM smart_examples")).toEqual([
        { smart_id: id, mark: "yes", model: "m", bytes: 3072, content_hash: "h-gone", kept_at: "2026-01-01T00:00:00.000Z" },
      ]);
      expect(all(sql, "SELECT smart_id, version, model, bias, yes, no, background, trained_at, weights = (SELECT embedding FROM smart_examples) AS kept FROM smart_models")).toEqual([
        { smart_id: id, version: 4, model: "m", bias: -1.5, yes: 6, no: 1, background: 300, trained_at: 1234, kept: 0 },
      ]);
      expect(new Float32Array(sql.exec("SELECT weights FROM smart_models").one().weights as ArrayBuffer)[7]).toBe(1);
      expect(all(sql, "SELECT smart_id, photo_id, score FROM smart_scores")).toEqual([{ smart_id: id, photo_id: 3, score: 0.75 }]);
      // Served at once, before anything trains again.
      expect(lib.listPhotos({ smart: [{ id, view: "suggested" }], cursor: null, limit: 10 }).photos.map((p) => p.id)).toEqual([3]);
      expect(lib.smartTags().smart).toMatchObject([{ name: "Clutter", yes: 1, no: 1, kept: 1, suggested: 1, model: { yes: 6 } }]);
      expect(all(sql, "SELECT name FROM sqlite_master WHERE name LIKE 'clutter%'")).toEqual([]);
      expect(all(sql, "SELECT key FROM sync_state WHERE key LIKE 'clutter%'")).toEqual([]);
      // Starting again changes nothing.
      new Library(state, workerEnv);
      await new Promise((r) => setTimeout(r, 20));
      expect(all(sql, "SELECT (SELECT COUNT(*) FROM smart_tags) AS tags, (SELECT COUNT(*) FROM smart_examples) AS examples, (SELECT COUNT(*) FROM smart_scores) AS scores")).toEqual([{ tags: 1, examples: 1, scores: 1 }]);
      // And a marked photo purged now keeps its example for the new tables.
      sql.exec("DELETE FROM photos WHERE id = 1");
      expect(all(sql, "SELECT COUNT(*) AS n FROM smart_examples")).toEqual([{ n: 2 }]);
    });
  });

  it("keeps a training that was waiting, or a rescan cut short, due", async () => {
    await upgrade("upgrade-smart-stale", (sql) => {
      for (const statement of CLUTTER_SCHEMA) sql.exec(statement);
      sql.exec("INSERT INTO clutter_model (id, version, model, weights, bias, yes, no, background, trained_at) VALUES (1, 1, 'm', ?, 0, 5, 0, 300, 1)", vector(0));
      sql.exec("INSERT INTO sync_state (key, value) VALUES ('clutter_scan', '{\"after\":0,\"done\":0,\"total\":0,\"best\":[]}')");
    }, async (_lib, sql, state) => {
      expect(all(sql, "SELECT stale_at FROM smart_tags")).toEqual([{ stale_at: expect.any(Number) }]);
      expect(await armed(state)).not.toBeNull();
    });
  });

  it("trains from the marks made before there was a classifier", async () => {
    await upgrade("upgrade-smart-marks", marksAndEmbeddings, async (_lib, sql, state) => {
      expect(all(sql, "SELECT name, stale_at FROM smart_tags")).toEqual([{ name: "Clutter", stale_at: expect.any(Number) }]);
      expect(await armed(state)).not.toBeNull();
    });
  });

  it("is not there on a fresh database, which gets no smart tag", async () => {
    await upgrade("upgrade-smart-none", () => {}, (_lib, sql) => {
      expect(all(sql, "SELECT * FROM smart_tags")).toEqual([]);
    });
  });
});

