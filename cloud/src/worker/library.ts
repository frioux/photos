import { DurableObject } from "cloudflare:workers";
import type {
  Album, AlbumsResponse, Box, BulkRebuildResult, Change, MapCell, MapResponse, TrashedPhoto, TrashListResponse, MergeResult, MixedPerson, RebuildResult, FaceCorrectionResult, MergeSuggestion, SimilarPerson, FolderEntry, FoldersResponse, TvPhoto, TvPhotosResponse, TvSource, SearchExcludesResponse, FacesResponse, PeopleResponse, PersonFace, PersonPictures, PersonSummary, PhotoAlbumRef, PhotoDetail, PhotoRow, PhotosResponse,
  Rate, RpcResponse, RunnerReport, RunnerStatus, Status, TagsResponse, WakerStatus, WorkState, FaceBoxes,
  SmartMark,
  SmartTag,
  SmartTagsResponse,
  SmartView,
} from "../shared/types";
import { hiddenTag, NO_THUMBNAIL, smartNoTag, smartTagId, smartYesTag } from "../shared/types";
import {
  ApiFailure, authorizeUrl, CursorReset, DeleteRefused, decryptSecret, Dropbox, encryptSecret, exchangeCode, LinkRevoked, newVerifier, RateLimited,
  ResponseTooLarge, WriteScopeMissing,
} from "./dropbox";
import type { Entry, FileMetadata, Page, ThumbResult } from "./dropbox";
import { BUILD_ID, checkBuild } from "./build";
import { SOURCE_ID } from "./runner-source-id";
import { base64url, type Env, oneLine } from "./http";
import { completeOrder, DATE_COLUMN, DATE_SOURCES, dateFromName, DAY, derived, deriveDate, plausible } from "./capture";
import { type Chunk, type ExifDates, exifDates } from "./exif";
import { ALBUM_SCHEMA, albumTag, canonicalFilter, DESCRIPTION_MAX, filterConditions, NAME_MAX, simpleFilter, suppressTag } from "./albums";
import { moveClutter, Smart, SMART_SCHEMA, unmarked } from "./smart";
import { CAPTION_SCHEMA, Captions, ftsQuery, hiddenTagSql, refreshTags, TEXT_COLUMNS, thumbnailFailed } from "./captions";
import { Merging, PULL_DIFFERENT_DEFAULT, PULL_DIFFERENT_MAX } from "./merging";
import { FACE_SCHEMA, FaceStore, MAX_CORRECTION, MAX_REBUILD, PULL_DEFAULT, PULL_MAX, PULL_PEOPLE_DEFAULT, PULL_PEOPLE_MAX, MAX_ASSIGNMENTS, MAX_GROUPS, type Db, type PhotoCondition } from "./faces";
import { int, invalid, list, obj, RpcError, str, type Args } from "./rpc";
import { thumbVersion, Work, EMBED_SCHEMA, WORK_INDEXES } from "./work";

// A deleted row is kept this long, so a move that arrives as delete-then-add finds its row again.
const PURGE_AFTER = 7 * DAY;
// A photo a user deleted stays in the index, hidden and restorable, this long before the file is deleted from Dropbox.
export const TRASH_GRACE = 60 * 60_000;
// Photos deleted from Dropbox per alarm, one after the other, and the most ids one trash, restore or list request takes.
const DELETE_UNIT = 25;
export const TRASH_IDS_MAX = 200;
const TRASH_LIST_MAX = 500;
// A failed delete waits this long (doubling, to the cap) before it is tried again.
const DELETE_BACKOFF = 60_000;
const DELETE_BACKOFF_MAX = 60 * 60_000;
// What the scan of the photos of a user's own states reads: not removed from Dropbox, not in the bin.
const LINK_KEPT = 10 * 60_000;
const LINKS_KEPT = 200;
const SHOWN = "deleted_at IS NULL AND trashed_at IS NULL";
const OAUTH_TTL = 10 * 60_000;
const MAX_FAILURES = 5;
const MAX_PREFIXES = 100;

// Thumbnails: an alarm runs THUMB_LANES lanes side by side, each fetching THUMB_BATCH photos per
// get_thumbnail_batch call (two entries, lg and sm, per photo) and then writing them to R2.
//
// Memory, worst case, for the 128 MB isolate. A reply of R bytes (base64 JSON) is held as read chunks, the joined
// bytes, the decoded string, the parsed object's strings and the decoded JPEGs (0.75 R): its peak is about 3R
// and, with the garbage collector lagging, we plan for 4R. R is capped at THUMB_MAX_RESPONSE = 6 MB (a bigger
// reply is retried one photo at a time), so a lane peaks at 24 MB and three lanes at 72 MB, about 25 MB more for
// the isolate itself (code, SQLite, the other stages) is under 100 MB. Typically a 2048 px JPEG is 0.3 to 1.5 MB,
// so three photos are 1.2 to 6 MB of base64 (the 640 px ones add ~3%): usually 4 to 5 MB, 50 MB for three lanes.
// Connections (6 at once per Worker): a lane holds one connection at a time, either its Dropbox call or one R2
// write (the two writes of a lane are serial, never together), so thumbnails use at most THUMB_LANES = 3 and
// metadata META_LANES = 3, 6 in all; the sync listing and captions run before and after, never alongside.
// Lanes beat splitting sizes into their own calls: sm is ~3% of the bytes, so a 25-photo sm call would save
// memory nothing and cost atomicity (done needs both sizes), while a lane keeps both sizes of a photo together.
const THUMB_LANES = 3;
const THUMB_BATCH = 3;
const THUMB_MAX_RESPONSE = 6 * 1024 * 1024;
// Dropbox does not convert files over 20 MB, so they are not even asked about.
const THUMB_MAX_SOURCE = 20 * 1024 * 1024;
// Metadata: one get_metadata call per file; META_UNIT files per unit, META_LANES at a time (see the connections above).
const META_UNIT = 16;
const META_LANES = 3;
// Throughput, kept as per-minute buckets in sync_state: the last RATE_KEEP minutes are stored, the last RATE_WINDOW read.
const RATE_KEEP = 10;
const RATE_WINDOW = 5;
// Media info Dropbox is still computing is asked for again later, this many times (10 minutes apart, growing).
const META_TRIES = 5;
// A picture keeps its EXIF in its first bytes (a JPEG's first segments, a HEIC's meta box); this many are read of each.
const EXIF_BYTES = 128 * 1024;
// What a HEIC with its Exif item farther in may cost: two more ranged reads, none longer than this.
const EXIF_MORE_READS = 2;
const EXIF_MORE_BYTES = 1024 * 1024;
const META_WAIT = 10 * 60_000;
// R2 objects deleted per alarm (two keys per photo).
const TRASH_UNIT = 100;
const FAILED_LISTED = 50;
const FTS_UNIT = 5000;
const MAX_FOLDERS = 1000;
// The most tags one request changes, in each of add and remove; the longest tag (a hidden one may be longer than a typed one);
// the most an exact filter ANDs; and the most suggestions listed.
const TAGS_CHANGED_MAX = 20;
const TAG_MAX = 80;
const TAG_FILTER_MAX = 10;
const TAGS_LISTED = 50;
// A runner with no socket that has not reported for this long (s) is taken to be asleep; one with a socket is live
// while it has given a sign of life (a ping, or the socket's opening) within LIVE ms.
const FRESH = 30;
const LIVE = 45_000;
// While work waits for a runner that is not there, and a waker is connected, the want is looked at (and pushed again)
// this often: a wake packet can be lost, and a suspended machine leaves its socket open.
const WAKE_RECHECK = 60_000;
// A source id is the hex SHA-256 of the runner's source tarball; an update error is cut to this many characters.
const SOURCE_ID_FORMAT = /^[0-9a-f]{64}$/;
const UPDATE_ERROR_MAX = 300;
const sourceId = (v: unknown): string => (typeof v === "string" && SOURCE_ID_FORMAT.test(v) ? v : invalidArg("source"));
const PEOPLE_UNNAMED = 300;
const invalidArg = (name: string): never => {
  throw invalid(`${name}: wrong type`);
};

// Only media is kept; every other file is dropped at sync time. Video is indexed by date and path only.
const VIDEO = new Set(["mov", "mp4", "m4v", "avi"]);
const MEDIA = new Set([
  "jpg", "jpeg", "png", "heic", "heif", "tif", "tiff", "gif", "webp", "bmp",
  "dng", "cr2", "cr3", "nef", "arw", "raf", "orf", "rw2",
  ...VIDEO,
]);

type Row = Record<string, SqlStorageValue>;

// The extension of a path's file name, lower case, or "".
function extension(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1);
}

// "/Screenshots/" -> "/screenshots". Throws "invalid ..." for what cannot be a folder path.
function normalizePrefix(value: unknown): string {
  if (typeof value !== "string") throw new Error("invalid path prefix");
  const p = ("/" + value.trim().toLowerCase()).replace(/\/+/g, "/").replace(/\/$/, "");
  if (!p || p.length > 500) throw new Error("invalid path prefix");
  return p;
}

const under = (path: string, prefix: string) => path === prefix || path.startsWith(prefix + "/");

// The paths under a folder path `p` are `p/...`, which sort between "p/" and "p0".
const FOLDER_RANGE = "path_lower >= ? AND path_lower < ?";
const folderRange = (p: string) => [p + "/", p + "0"];

// The conditions that leave out the photos at or under each of `prefixes` (none for an empty list).
function outside(prefixes: string[]): { where: string[]; args: SqlStorageValue[] } {
  return {
    where: prefixes.map(() => `NOT (path_lower = ? OR (${FOLDER_RANGE}))`),
    args: prefixes.flatMap((p) => [p, ...folderRange(p)]),
  };
}

// The most squares a map response lists.
const MAP_CELLS = 500;

// A TV's source id for a folder is this and the folder's lower-case path; a page of its photos is this many.
const FOLDER_SOURCE = "folder:";
const ALBUM_SOURCE = "album:";
const TV_PAGE = 5000;

const SORT_AT = "COALESCE(taken_at, server_modified)";

// The filter every list of photos, faces and people takes (see photoFilter). Each is as it came in the request.
export interface PhotoFilter {
  // Folders, of which a photo in any one matches.
  prefixes?: string[] | null; from?: string | null; to?: string | null; people?: number[]; mode?: string | null;
  q?: string | null; in?: string | null; sort?: string | null; person?: number | null;
  // True shows the photos under the search excludes and those with no thumbnail, which every list leaves out otherwise.
  excluded?: boolean;
  // [west, south, east, north] in degrees: keeps the photos taken inside it. West greater than east is a box across the
  // 180th meridian. A photo with no position is never inside one.
  box?: Box | null;
  // Exact tags (see photo_tags): a photo must have every one, a hidden tag included; a tag removed from it does not count.
  tags?: string[] | null;
  // The photos of this album: its stored filter (see albums.ts) joins the others. An album that is not there keeps nothing.
  album?: number | null;
  // "asc" lists oldest first, by the sort key and then the id; anything else, newest first.
  order?: string | null;
  // Smart tags' photos (see smart.ts), a photo needing to be in every one: those marked yes or no, those the classifier
  // suggests and nobody has marked for it, or ("likely") those marked yes or suggested. A list of one smart tag's
  // suggestions alone is ordered by score, likeliest first, whatever `sort` and `order` say (`from` and `to` still bound
  // the sort's date); any other keeps the list's order, as does one in an album's filter. A smart tag that is not there
  // keeps nothing.
  smart?: { id: number; view: SmartView }[] | null;
}

// The smart tag whose scores order the list: that of the only `smart`, when its view is the suggestions.
const ranking = (smart: PhotoFilter["smart"]): number | null => (smart?.length === 1 && smart[0].view === "suggested" ? smart[0].id : null);

interface Bucket { minute: number; photos: number; calls: number; dropboxMs: number; puts: number; r2Ms: number }
type Stage = "sync" | "trash" | "delete" | "thumb" | "meta";

const thumbKeys = (dropboxId: string) => [`thumbs/${dropboxId}/lg.jpg`, `thumbs/${dropboxId}/sm.jpg`, `thumbs/${dropboxId}/preview.mp4`];

const toPhoto = (r: Row): PhotoRow => ({
  id: r.id as number,
  dropboxId: r.dropbox_id as string,
  thumbVersion: thumbVersion(r.content_hash, r.rev),
  path: r.path_display as string,
  kind: r.kind as "photo" | "video",
  size: r.size as number,
  sortAt: r.sort_at as string,
  takenAt: (r.taken_at as string | null) ?? null,
  takenSource: (r.taken_source as string | null) ?? null,
  width: (r.width as number | null) ?? null,
  height: (r.height as number | null) ?? null,
  duration: (r.duration as number | null) ?? null,
  preview: r.preview === 1,
  thumbState: r.thumb_state as WorkState,
  metaState: r.meta_state as WorkState,
  faceState: r.face_state as WorkState,
});

// The single instance: the photo index, the Dropbox link and the work that fills the index. It has one alarm. Each
// alarm does, in order: one Dropbox listing page when a sync is due, one bounded unit of thumbnails, one bounded
// unit of metadata (and R2 clean-up), then re-arms while anything is left. So a long crawl never starves
// thumbnails, and thumbnails never starve the sync.
export class Library extends DurableObject<Env> {
  private sql = this.ctx.storage.sql;
  private client: { sealed: string; dropbox: Dropbox } | null = null;
  private faces = new FaceStore(this.db());
  private work = new Work(this.db(), this.env.BUCKET, this.faces);
  private merging = new Merging(this.db(), this.faces);
  private smart = new Smart(this.db(), () => this.unlisted());
  private captions = new Captions(this.db(), this.env.BUCKET, () => this.env.ANTHROPIC_API_KEY);
  // Set when work the runner could do appeared; the end of the alarm (or the call) tells the runner's socket.
  private runnerWork = false;
  // Held GET /runner/wait requests, for a runner whose socket will not open. They keep the object awake and billed,
  // which is acceptable because it only happens while the socket is down.
  private waiters = new Set<(wake: boolean) => void>();
  // How long a wait is held, and how many photos one RequeueFaces batch rewrites (tests make them small).
  waitMs = 25_000;
  requeueUnit = 5000;

  private db(): Db {
    return {
      rows: (q, ...a) => this.rows(q, ...a),
      getState: (k) => this.getState(k),
      setState: (k, v) => this.setState(k, v),
      tx: (f) => this.ctx.storage.transactionSync(f),
      dateOrder: () => this.dateOrder(),
    };
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Keepalives from the runner are answered without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS exclude_prefixes (prefix TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS search_excludes (prefix TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS photos (
          id INTEGER PRIMARY KEY,
          dropbox_id TEXT NOT NULL UNIQUE,
          path_lower TEXT NOT NULL,
          path_display TEXT NOT NULL,
          rev TEXT NOT NULL,
          content_hash TEXT,
          size INTEGER NOT NULL,
          server_modified TEXT NOT NULL,
          client_modified TEXT,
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
          video_state TEXT NOT NULL DEFAULT 'pending',
          video_tries INTEGER NOT NULL DEFAULT 0,
          video_after INTEGER NOT NULL DEFAULT 0,
          video_error TEXT,
          locate_state TEXT NOT NULL DEFAULT 'done',
          locate_tries INTEGER NOT NULL DEFAULT 0,
          locate_after INTEGER NOT NULL DEFAULT 0,
          locate_error TEXT,
          duration REAL,
          preview INTEGER,
          face_tries INTEGER NOT NULL DEFAULT 0,
          face_after INTEGER NOT NULL DEFAULT 0,
          face_error TEXT,
          face_model TEXT,
          embed_state TEXT NOT NULL DEFAULT 'pending',
          embed_tries INTEGER NOT NULL DEFAULT 0,
          embed_after INTEGER NOT NULL DEFAULT 0,
          embed_error TEXT,
          caption_state TEXT NOT NULL DEFAULT 'pending',
          caption_tries INTEGER NOT NULL DEFAULT 0,
          caption_after INTEGER NOT NULL DEFAULT 0,
          caption_error TEXT,
          caption_model TEXT,
          caption TEXT,
          tags TEXT
        );
        -- Photos whose R2 thumbnails are to be deleted (purged, or under a new exclude prefix).
        CREATE TABLE IF NOT EXISTS r2_trash (dropbox_id TEXT PRIMARY KEY);
        CREATE INDEX IF NOT EXISTS photos_timeline ON photos (${SORT_AT} DESC, id DESC) WHERE deleted_at IS NULL;
        CREATE INDEX IF NOT EXISTS photos_path ON photos (path_lower);
        CREATE INDEX IF NOT EXISTS photos_deleted ON photos (deleted_at) WHERE deleted_at IS NOT NULL;
      `);
      // A table made before these columns existed gets them.
      const have = new Set(this.rows("SELECT name FROM pragma_table_info('photos')").map((r) => r.name));
      for (const [col, ddl] of [
        ["meta_error", "TEXT"], ["meta_tries", "INTEGER NOT NULL DEFAULT 0"], ["meta_after", "INTEGER NOT NULL DEFAULT 0"],
        // The runner's work (see work.ts): the state, tries, wait and error of each kind.
        ["render_state", "TEXT NOT NULL DEFAULT 'pending'"], ["render_tries", "INTEGER NOT NULL DEFAULT 0"],
        ["render_after", "INTEGER NOT NULL DEFAULT 0"], ["render_error", "TEXT"],
        // A video's poster, hover preview and metadata are the runner's too: the same four columns, the length in
        // seconds (unknown is NULL) and 1 when the preview clip is in R2. A row made before is 'pending': videos are queued.
        ["video_state", "TEXT NOT NULL DEFAULT 'pending'"], ["video_tries", "INTEGER NOT NULL DEFAULT 0"],
        ["video_after", "INTEGER NOT NULL DEFAULT 0"], ["video_error", "TEXT"], ["duration", "REAL"], ["preview", "INTEGER"],
        // Reading where an already indexed video was recorded (the `locate` kind): 'done' unless the migration below queued
        // it, because a video's own work reports its location.
        ["locate_state", "TEXT NOT NULL DEFAULT 'done'"], ["locate_tries", "INTEGER NOT NULL DEFAULT 0"],
        ["locate_after", "INTEGER NOT NULL DEFAULT 0"], ["locate_error", "TEXT"],
        ["face_tries", "INTEGER NOT NULL DEFAULT 0"], ["face_after", "INTEGER NOT NULL DEFAULT 0"], ["face_error", "TEXT"], ["face_model", "TEXT"],
        // The image embedding (the `embed` kind): every photo already there is queued by the default.
        ["embed_state", "TEXT NOT NULL DEFAULT 'pending'"], ["embed_tries", "INTEGER NOT NULL DEFAULT 0"],
        ["embed_after", "INTEGER NOT NULL DEFAULT 0"], ["embed_error", "TEXT"],
        // The captions (see captions.ts): the same four columns, the model, and what it said (the tags are the JSON cache of photo_tags).
        ["caption_state", "TEXT NOT NULL DEFAULT 'pending'"], ["caption_tries", "INTEGER NOT NULL DEFAULT 0"],
        ["caption_after", "INTEGER NOT NULL DEFAULT 0"], ["caption_error", "TEXT"], ["caption_model", "TEXT"], ["caption", "TEXT"], ["tags", "TEXT"],
        // The file's modified time on the uploading device: a better date than the upload time.
        ["client_modified", "TEXT"],
        // Every source of a date, kept apart (see capture.ts): taken_at and taken_source are derived from them.
        ["date_media_info", "TEXT"], ["date_exif_original", "TEXT"], ["date_exif_digitized", "TEXT"], ["date_exif_modified", "TEXT"],
        ["exif_offset", "TEXT"], ["date_gps", "TEXT"], ["date_filename", "TEXT"],
        // A photo a user deleted: when and by whom (a user id). The Dropbox file is deleted TRASH_GRACE later, with its
        // own tries, wait and last error (see deleteStep).
        ["trashed_at", "TEXT"], ["trashed_by", "TEXT"], ["trash_tries", "INTEGER NOT NULL DEFAULT 0"], ["trash_after", "INTEGER NOT NULL DEFAULT 0"], ["trash_error", "TEXT"],
      ]) {
        if (!have.has(col)) this.sql.exec(`ALTER TABLE photos ADD COLUMN ${col} ${ddl}`);
      }
      // Videos indexed before their location was read have it read once: those with their poster made and no position.
      if (!have.has("locate_state")) {
        this.sql.exec("UPDATE photos SET locate_state = 'pending' WHERE kind = 'video' AND video_state = 'done' AND lat IS NULL AND deleted_at IS NULL");
        if (this.rows("SELECT changes() AS n")[0].n) this.runnerWork = true;
      }
      // Rows made before client_modified, or every source of a date, was kept get their metadata again: it brings the
      // columns and a better date. What is known of the dates is put where it belongs meanwhile.
      const requeue = (!have.has("client_modified") || !have.has("date_media_info")) && this.rows("SELECT 1 FROM photos LIMIT 1").length > 0;
      if (requeue && !have.has("date_media_info")) {
        this.sql.exec(`UPDATE photos SET
          date_media_info = CASE WHEN taken_source = 'media_info' THEN taken_at END,
          date_filename = CASE WHEN taken_source = 'filename' THEN taken_at END,
          date_exif_original = CASE WHEN taken_source = 'exif' THEN taken_at END,
          taken_source = CASE WHEN taken_source = 'exif' THEN 'exif_original' ELSE taken_source END
          WHERE taken_source IN ('media_info', 'filename', 'exif')`);
      }
      if (requeue) this.sql.exec("UPDATE photos SET meta_state = 'pending', meta_after = 0, meta_tries = 0 WHERE deleted_at IS NULL");
      if (!have.has("meta_after")) {
        // The first start on a database made by the listing-only version: videos have no thumbnails to wait for,
        // and a crawl that was under way (its alarm kept it going without a flag) must continue.
        this.sql.exec("UPDATE photos SET thumb_state = 'unsupported' WHERE kind = 'video' AND thumb_state = 'pending'");
        if (this.getState("listing_gen") !== null) this.setState("want_sync", 1);
      }
      // Faces made before the model was kept per face report their photo's.
      const faceColumns = this.rows("SELECT name FROM pragma_table_info('faces')");
      if (faceColumns.length && !faceColumns.some((r) => r.name === "model")) this.sql.exec("ALTER TABLE faces ADD COLUMN model TEXT");
      // People made before covers could be chosen and the runner sent typical faces.
      const peopleColumns = new Set(this.rows("SELECT name FROM pragma_table_info('people')").map((r) => r.name));
      if (peopleColumns.size) {
        for (const [col, ddl] of [["cover_chosen", "INTEGER NOT NULL DEFAULT 0"], ["representatives", "TEXT"], ["core_faces", "TEXT"]]) {
          if (!peopleColumns.has(col)) this.sql.exec(`ALTER TABLE people ADD COLUMN ${col} ${ddl}`);
        }
      }
      // The indexes made before a column they now need are made again: the photos in need of attention include every
      // kind that can fail, and what status() counts from covers its queries (the embeddings, and before them trashed_at).
      for (const [name, column] of [["photos_attention", "embed_state"], ["photos_status", "embed_state"], ["photos_source", "trashed_at"]]) {
        const index = this.rows("SELECT sql FROM sqlite_master WHERE name = ?", name)[0];
        if (index && !String(index.sql).includes(column)) this.sql.exec(`DROP INDEX ${name}`);
      }
      const hadPeopleLog = this.rows("SELECT 1 FROM sqlite_master WHERE name = 'people_changes'").length > 0;
      const hadText = this.rows("SELECT 1 FROM sqlite_master WHERE name = 'photo_text'").length > 0;
      const hadTags = this.rows("SELECT 1 FROM sqlite_master WHERE name = 'photo_tags'").length > 0;
      const hadNoThumbnail = this.rows("SELECT 1 FROM sqlite_master WHERE name = 'photo_no_thumbnail_on'").length > 0;
      // What each alarm's queries read: the next photos wanting a thumbnail or metadata, the failures, folder counts.
      this.sql.exec(`
        CREATE INDEX IF NOT EXISTS photos_thumb_todo ON photos (id) WHERE thumb_state = 'pending' AND kind = 'photo' AND deleted_at IS NULL;
        CREATE INDEX IF NOT EXISTS photos_added ON photos (server_modified DESC, id DESC) WHERE deleted_at IS NULL;
        -- What status() counts the dates by.
        CREATE INDEX IF NOT EXISTS photos_source ON photos (taken_source, trashed_at, deleted_at) WHERE deleted_at IS NULL;
        CREATE INDEX IF NOT EXISTS photos_meta_todo ON photos (meta_after, id) WHERE meta_state = 'pending' AND deleted_at IS NULL;
        DROP INDEX IF EXISTS photos_failed;
        -- What status() groups by; trashed_at and deleted_at are in it only so the index covers the query (SHOWN reads both).
        CREATE INDEX IF NOT EXISTS photos_status ON photos (thumb_state, meta_state, face_state, render_state, embed_state, kind, trashed_at, deleted_at) WHERE deleted_at IS NULL;
        DROP INDEX IF EXISTS photos_states;
        DROP INDEX IF EXISTS photos_hash;
        CREATE INDEX IF NOT EXISTS photos_attention ON photos (id)
          WHERE deleted_at IS NULL AND (thumb_state = 'failed' OR meta_state = 'failed' OR render_state = 'failed' OR video_state = 'failed' OR locate_state = 'failed' OR face_state = 'failed' OR embed_state = 'failed' OR caption_state = 'failed');
        -- What a box on the map reads.
        CREATE INDEX IF NOT EXISTS photos_place ON photos (lat, lon) WHERE deleted_at IS NULL AND lat IS NOT NULL;
        CREATE INDEX IF NOT EXISTS photos_live_path ON photos (path_lower) WHERE deleted_at IS NULL;
        ${DATE_SOURCES.filter((n) => n !== "modified").map((n) => `CREATE INDEX IF NOT EXISTS photos_date_${n} ON photos (${DATE_COLUMN[n]} DESC, id DESC) WHERE deleted_at IS NULL AND ${DATE_COLUMN[n]} IS NOT NULL;`).join("\n")}
        ${WORK_INDEXES}
        -- What the bin (newest first) and the Dropbox delete read: the photos waiting to be deleted from Dropbox.
        CREATE INDEX IF NOT EXISTS photos_trashed ON photos (trashed_at DESC, id DESC) WHERE trashed_at IS NOT NULL AND deleted_at IS NULL;
        -- What a TV slideshow pages through: the photos it can show, by id.
        CREATE INDEX IF NOT EXISTS photos_slideshow ON photos (id) WHERE deleted_at IS NULL AND trashed_at IS NULL AND kind = 'photo' AND thumb_state = 'done';
        ${FACE_SCHEMA}
        ${CAPTION_SCHEMA}
        ${ALBUM_SCHEMA}
        ${EMBED_SCHEMA}
        ${SMART_SCHEMA}
        CREATE TABLE IF NOT EXISTS runner_report (id INTEGER PRIMARY KEY CHECK (id = 1), report TEXT NOT NULL, reported_at INTEGER NOT NULL);
      `);
      // The photos whose thumbnail failed before the triggers were there to tag them.
      if (!hadNoThumbnail) this.sql.exec(`INSERT OR IGNORE INTO photo_tags (photo_id, tag, source) SELECT id, ?, 'app' FROM photos WHERE ${thumbnailFailed()}`, NO_THUMBNAIL);
      // The log of automatic merges became the log of changes to people: its rows move over, with their ids.
      if (this.rows("SELECT 1 FROM sqlite_master WHERE name = 'auto_merges'").length) {
        this.sql.exec(`
          INSERT INTO change_log (id, kind, at, person_id, source_id, score, faces, face_ids, undone_at)
            SELECT id, 'auto_merge', at, into_id, from_id, score, faces, face_ids, undone_at FROM auto_merges ORDER BY id;
          DROP TABLE auto_merges;
        `);
      }
      // People who existed before their changes were logged all count as changed, so a first pull lists them.
      if (!hadPeopleLog) this.sql.exec("INSERT INTO people_changes (person_id, at) SELECT id, ? FROM people ORDER BY id", Date.now());
      // The text index of a Library made before it existed is filled in by the alarm, a bounded unit at a time.
      const top = this.rows("SELECT MAX(id) AS id FROM photos")[0].id as number | null;
      if (requeue && this.getState("refresh_token")) await this.wake(); // unlinked, nothing can run; linking arms the alarm
      // So is the tags table's, from the JSON each photo's tags were kept in: they are the model's.
      if (!hadText && top !== null) this.setState("fts_backfill", JSON.stringify({ at: 0, max: top }));
      if (!hadTags && top !== null) this.setState("tags_backfill", JSON.stringify({ at: 0, max: top }));
      if ((!hadText || !hadTags) && top !== null) await this.wake();
      // The classifier of clutter becomes a smart tag, all at once or not at all.
      if (this.ctx.storage.transactionSync(() => moveClutter(this.db()))) await this.wake();
    });
  }

  private rows(query: string, ...args: SqlStorageValue[]): Row[] {
    return this.sql.exec(query, ...args).toArray() as Row[];
  }

  private getState(key: string): string | null {
    const r = this.rows("SELECT value FROM sync_state WHERE key = ?", key)[0];
    return r ? (r.value as string) : null;
  }

  private setState(key: string, value: string | number | null): void {
    if (value === null) this.sql.exec("DELETE FROM sync_state WHERE key = ?", key);
    else this.sql.exec("INSERT OR REPLACE INTO sync_state (key, value) VALUES (?, ?)", key, String(value));
  }

  private get app() {
    const { DROPBOX_APP_KEY: key, DROPBOX_APP_SECRET: secret, TOKEN_KEY: tokenKey } = this.env;
    if (!key || !secret || !tokenKey) throw new Error("Dropbox is not configured: set DROPBOX_APP_KEY, DROPBOX_APP_SECRET and TOKEN_KEY");
    return { app: { key, secret }, tokenKey };
  }

  private get redirectUri() {
    return `${this.env.ORIGIN}/api/dropbox/callback`;
  }

  // ---- linking Dropbox (owner only; the worker checks) ----
  // Starts the OAuth code flow with PKCE and offline access; returns where to send the browser.
  async beginLink(): Promise<string> {
    const { app } = this.app;
    const state = base64url(crypto.getRandomValues(new Uint8Array(16)));
    const verifier = newVerifier();
    this.setState("oauth", JSON.stringify({ state, verifier, expiresAt: Date.now() + OAUTH_TTL }));
    return authorizeUrl(app, this.redirectUri, state, verifier);
  }

  async finishLink(code: string, state: string): Promise<void> {
    const { app, tokenKey } = this.app;
    const pending = JSON.parse(this.getState("oauth") ?? "null") as { state: string; verifier: string; expiresAt: number } | null;
    this.setState("oauth", null);
    if (!pending || pending.state !== state || pending.expiresAt < Date.now()) throw new Error("invalid or expired link attempt");
    const { refreshToken, accountId, scopes } = await exchangeCode(app, code, pending.verifier, this.redirectUri);
    this.setState("refresh_token", await encryptSecret(tokenKey, refreshToken));
    // What the user allowed, so the status can say before anyone deletes that write permission is missing.
    this.setState("scopes", scopes === null ? null : JSON.stringify(scopes));
    // Deletes that were waiting for a permission (or any wait) start again with the new link.
    this.sql.exec("UPDATE photos SET trash_tries = 0, trash_after = 0 WHERE trashed_at IS NOT NULL AND deleted_at IS NULL");
    this.setState("trash_error", null);
    // A different Dropbox account means a different listing: start over, reconciling by id.
    if (accountId && this.getState("account_id") !== accountId) {
      this.setState("cursor", null);
      this.setState("listing_gen", null); // the old account's rows carry the old generation: a new one reconciles them
    }
    if (accountId) this.setState("account_id", accountId);
    this.setState("last_error", null);
    await this.requestSync();
  }

  // ---- sync ----
  // Asks for a sync. A sync running absorbs the ask (it looks again when it finishes), and a rate-limit or
  // error back-off wait is not hurried; an alarm armed for anything else is pulled forward.
  async requestSync(): Promise<void> {
    if (!this.getState("refresh_token")) return;
    this.setState("want_sync", 1);
    this.setState("failures", null);
    this.setState("work_failures", null);
    this.releaseWork();
    await this.wake();
  }

  // Clears a stop (see `work_stopped`). The runner was handed nothing meanwhile and may be asleep, so it is told.
  private releaseWork(): void {
    if (!this.getState("work_stopped")) return;
    this.setState("work_stopped", null);
    this.nudgeRunner();
  }

  // Arms the alarm for now, pulling forward one armed for later (a metadata retry, the caption cap's midnight) so a
  // webhook or the cron is never stuck behind it. The one wait that is not hurried is a deliberate one: a Dropbox
  // rate limit or an error back-off, recorded by `alarm` as `wait_until`.
  private async wake(): Promise<void> {
    const armed = await this.ctx.storage.getAlarm();
    if (armed !== null && Number(this.getState("wait_until")) > Date.now()) return;
    await this.ctx.storage.setAlarm(Date.now());
  }

  private async dropbox(): Promise<Dropbox | null> {
    const sealed = this.getState("refresh_token");
    if (!sealed) return null;
    if (this.client?.sealed !== sealed) {
      const { app, tokenKey } = this.app;
      this.client = { sealed, dropbox: new Dropbox(app, await decryptSecret(tokenKey, sealed)) };
    }
    return this.client.dropbox;
  }

  // How long an alarm keeps taking thumbnail and metadata units before it re-arms (tests make it tiny).
  workBudgetMs = 20_000;

  async alarm(): Promise<void> {
    let delay = 0;
    // An alarm armed only to look at the wake (see `wakeCheckAt`) comes while a Dropbox wait is still on: leave the
    // Dropbox work alone.
    const lookOnly = this.getState("look_at") !== null;
    this.setState("look_at", null);
    if (lookOnly && Number(this.getState("wait_until")) > Date.now()) {
      this.pushWake();
      await this.arm(0);
      return;
    }
    this.setState("wait_until", null); // whatever was waited for is over
    try {
      const dropbox = await this.dropbox();
      let halt = false;
      let lastError: string | null = null;
      const stopped = (stage: Stage, e: unknown) => {
        const w = this.failed(stage, e);
        lastError = this.getState("last_error") ?? lastError;
        delay = Math.max(delay, w.ms);
        // A failing clean-up only backs the alarm off: it must not hold up indexing, which does not need R2 deletes.
        if (w.stop && stage !== "trash" && !(stage === "delete" && !(e instanceof RateLimited || e instanceof LinkRevoked))) halt = true;
      };
      const once = async (stage: Stage, run: () => Promise<unknown>) => {
        try {
          await run();
        } catch (e) {
          stopped(stage, e);
        }
      };
      if (dropbox && this.getState("want_sync")) await once("sync", () => this.syncStep(dropbox));
      if (!halt) await once("trash", () => this.trashStep());
      if (dropbox && !halt && !this.getState("work_stopped")) await once("delete", () => this.deleteStep(dropbox));
      if (dropbox && !halt && !this.getState("work_stopped")) {
        // Thumbnails (THUMB_LANES lanes) and metadata (its own lanes inside a unit) hit different Dropbox hosts, so
        // they run side by side, each unit after unit until the budget is spent, nothing is left or something fails.
        // Lanes of a stage share this alarm's claim set, so no two take the same photo. The claims live only as long
        // as the alarm: the truth is thumb_state, which stays 'pending' until both sizes are in R2, so a restart
        // just asks again. A rate limit or revoked link halts every lane at once; any other lane error stops the
        // stage's lanes and is reported once, so five rounds of failure still mean five rounds, not fifteen.
        const deadline = Date.now() + this.workBudgetMs;
        const claimed = new Set<number>();
        const loop = async (stage: "thumb" | "meta", lanes: number, unit: () => Promise<boolean>) => {
          let err: unknown = null;
          const lane = async () => {
            try {
              while (!halt && err === null && (await unit()) && Date.now() < deadline);
            } catch (e) {
              if (e instanceof RateLimited || e instanceof LinkRevoked) halt = true;
              if (err === null || (e instanceof RateLimited && !(err instanceof RateLimited))) err = e;
            }
          };
          await Promise.all(Array.from({ length: lanes }, lane));
          if (err !== null) stopped(stage, err);
        };
        await Promise.all([loop("thumb", THUMB_LANES, () => this.thumbStep(dropbox, claimed)), loop("meta", 1, () => this.metaStep(dropbox))]);
        // A step that succeeded beside one that failed must not wipe the failure from the status.
        if (lastError !== null) this.setState("last_error", lastError);
      }
    } catch (e) {
      console.error(e);
      // Building the client failed (a rotated TOKEN_KEY, a missing app key): the status must say so.
      this.setState("last_error", (e instanceof Error ? e.message : String(e)).slice(0, 300));
      delay = 60_000;
    }
    // The text index of old rows, and the captions: neither needs Dropbox, and neither is held up by its limits.
    try {
      this.ftsBackfill();
      this.tagsBackfill();
      if (this.work.requeueStep(this.requeueUnit)) this.runnerWork = true;
      await this.captions.step();
    } catch (e) {
      console.error(e);
      delay = Math.max(delay, 60_000);
    }
    try {
      this.smart.step();
    } catch (e) {
      console.error(e);
      delay = Math.max(delay, 60_000);
    }
    this.flushWake();
    this.pushWake();
    // An alarm handler that throws is retried a few times and then dropped: always finish by arming it.
    await this.arm(delay);
  }

  // Arms the alarm for the earlier of the next work and the next look at the wake. A wait that failures asked for
  // (Retry-After, back-off) is remembered so `wake` leaves it alone, and holds back the work but not the look.
  private async arm(delay: number): Promise<void> {
    const times: number[] = [];
    const wanted = [this.nextWorkAt(), this.captions.nextAt(), this.smart.nextAt()].filter((x): x is number => x !== null);
    if (wanted.length) {
      if (delay > 0) this.setState("wait_until", Date.now() + delay);
      times.push(Math.max(Math.min(...wanted), Date.now() + delay, Number(this.getState("wait_until")) || 0));
    }
    const look = this.wakeCheckAt();
    this.setState("look_at", look !== null && (times.length === 0 || look < times[0]) ? look : null);
    if (look !== null) times.push(look);
    if (times.length) await this.ctx.storage.setAlarm(Math.min(...times));
  }

  // When the alarm should next run: now while a sync, clean-up, thumbnail or metadata unit is waiting, later when
  // the only work is media info Dropbox asked to be re-requested; null when nothing is left.
  private nextWorkAt(): number | null {
    const work = this.indexWorkAt();
    const removal = this.deleteAt();
    return work === null ? removal : removal === null ? work : Math.min(work, removal);
  }

  private indexWorkAt(): number | null {
    const now = Date.now();
    if (this.getState("fts_backfill") || this.getState("tags_backfill") || this.getState("requeue_faces") || this.getState("want_sync") || this.rows("SELECT 1 FROM r2_trash LIMIT 1").length || this.rows("SELECT 1 FROM face_trash LIMIT 1").length) return now;
    if (!this.getState("refresh_token") || this.getState("work_stopped")) return null;
    if (this.rows("SELECT 1 FROM photos WHERE thumb_state = 'pending' AND kind = 'photo' AND deleted_at IS NULL LIMIT 1").length) return now;
    const meta = this.rows("SELECT meta_after FROM photos WHERE meta_state = 'pending' AND deleted_at IS NULL ORDER BY meta_after LIMIT 1")[0];
    return meta ? Math.max(now, meta.meta_after as number) : null;
  }

  // One Dropbox listing page. The sync stays wanted while there are more pages; a failure asks again (see `failed`),
  // and a notification that lands while the page is in flight leaves `want_sync` set.
  private async syncStep(dropbox: Dropbox): Promise<void> {
    this.setState("want_sync", null);
    const cursor = this.getState("cursor");
    let gen = Number(this.getState("listing_gen")) || null;
    if (!cursor && gen === null) {
      gen = (Number(this.getState("gen")) || 0) + 1;
      this.setState("gen", gen);
      this.setState("listing_gen", gen);
    }
    const page = cursor ? await dropbox.listContinue(cursor) : await dropbox.listFolder();
    this.ctx.storage.transactionSync(() => this.applyPage(page, gen));
  }

  // One page, atomically: its entries, the new cursor and, when it ends a full listing, the reconciliation.
  private applyPage(page: Page, gen: number | null): void {
    const now = new Date().toISOString();
    const excluded = this.rows("SELECT prefix FROM exclude_prefixes").map((r) => r.prefix as string);
    for (const e of page.entries) this.applyEntry(e, gen, excluded, now);
    this.setState("cursor", page.cursor);
    this.setState("failures", null);
    this.setState("last_error", null);
    // With the cursor, so a cut alarm cannot leave a crawl under way with nothing wanted. Never cleared here: a
    // notification that landed while the page was in flight has set it too.
    if (page.has_more) {
      this.setState("want_sync", 1);
      return;
    }
    if (gen !== null) {
      // The listing started from scratch: whatever it did not see is gone from Dropbox.
      this.sql.exec("UPDATE photos SET deleted_at = ? WHERE deleted_at IS NULL AND seen_gen < ?", now, gen);
      this.setState("listing_gen", null);
    }
    const purgeBefore = new Date(Date.now() - PURGE_AFTER).toISOString();
    this.faces.dropPhotos("deleted_at IS NOT NULL AND deleted_at < ?", Date.now(), purgeBefore);
    this.faces.purgeGone(Date.now());
    this.sql.exec("INSERT OR IGNORE INTO r2_trash SELECT dropbox_id FROM photos WHERE deleted_at IS NOT NULL AND deleted_at < ?", purgeBefore);
    this.sql.exec("DELETE FROM photos WHERE deleted_at IS NOT NULL AND deleted_at < ?", purgeBefore);
    this.setState("last_sync_at", Date.now());
  }

  private applyEntry(e: Entry, gen: number | null, excluded: string[], now: string): void {
    if (e[".tag"] === "deleted") {
      if (e.path_lower) this.tombstonePath(e.path_lower, now);
      return;
    }
    if (e[".tag"] !== "file" || !e.id || !e.path_lower) return;
    const ext = extension(e.path_lower);
    if (!MEDIA.has(ext) || excluded.some((p) => under(e.path_lower!, p))) {
      // It may be a known photo that was renamed to something else (or into an excluded folder).
      // A full listing has no such rows: whatever it does not see is tombstoned at its end.
      if (gen === null) this.sql.exec("UPDATE photos SET deleted_at = ? WHERE dropbox_id = ? AND deleted_at IS NULL", now, e.id);
      return;
    }
    if (typeof e.rev !== "string" || typeof e.size !== "number" || typeof e.server_modified !== "string") return;
    // New content (a changed content_hash) clears everything derived from the old content.
    const same = "COALESCE(photos.content_hash, photos.rev) IS COALESCE(excluded.content_hash, excluded.rev)";
    const keep = (col: string) => `${col} = CASE WHEN ${same} THEN photos.${col} ELSE NULL END`;
    const redo = (col: string) => `${col} = CASE WHEN ${same} THEN photos.${col} ELSE 'pending' END`;
    const zero = (col: string) => `${col} = CASE WHEN ${same} THEN photos.${col} ELSE 0 END`;
    // A photo in the bin stays there while the same file is at the same path; a new rev or a move means the file was
    // changed in Dropbox, and a file we deleted that is back is a new file: both return to the index.
    const sameFile = "photos.deleted_at IS NULL AND photos.rev = excluded.rev AND photos.path_lower = excluded.path_lower";
    const keepTrashed = `trashed_at = CASE WHEN ${sameFile} THEN photos.trashed_at END, trashed_by = CASE WHEN ${sameFile} THEN photos.trashed_by END,
         trash_tries = CASE WHEN ${sameFile} THEN photos.trash_tries ELSE 0 END, trash_after = CASE WHEN ${sameFile} THEN photos.trash_after ELSE 0 END,
         trash_error = CASE WHEN photos.rev = excluded.rev THEN photos.trash_error END,`;
    const video = VIDEO.has(ext);
    // New content clears what the model said of the old: a person's tags and removals stay (and the photo's tags column is theirs then).
    const changed = this.rows("SELECT id FROM photos WHERE dropbox_id = ? AND COALESCE(content_hash, rev) IS NOT COALESCE(?, ?)", e.id, e.content_hash ?? null, e.rev)[0];
    if (changed) {
      this.sql.exec("DELETE FROM photo_tags WHERE photo_id = ? AND source = 'model' AND removed = 0", changed.id as number);
      refreshTags(this.db(), [changed.id as number]);
      this.sql.exec("DELETE FROM photo_embeddings WHERE photo_id = ?", changed.id as number);
    }
    // New content clears the date (the faces are made again, but until then they say it is unknown).
    this.faces.touchPhotos("dropbox_id = ? AND taken_at IS NOT NULL AND COALESCE(content_hash, rev) IS NOT COALESCE(?, ?)", e.id, e.content_hash ?? null, e.rev);
    this.sql.exec(
      `INSERT INTO photos (dropbox_id, path_lower, path_display, rev, content_hash, size, server_modified, client_modified, kind, thumb_state, seen_gen, date_filename)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (dropbox_id) DO UPDATE SET
         ${["taken_at", "taken_source", "date_media_info", "date_exif_original", "date_exif_digitized", "date_exif_modified", "exif_offset", "date_gps", "lat", "lon", "width", "height", "duration", "preview", "error", "meta_error", "render_error", "video_error", "locate_error", "face_error", "embed_error", "caption_error", "caption_model", "caption"].map(keep).join(", ")},
         ${["meta_state", "face_state", "render_state", "video_state", "embed_state", "caption_state"].map(redo).join(", ")},
         locate_state = CASE WHEN ${same} THEN photos.locate_state ELSE 'done' END, -- the video's own work reports its location again
         ${["meta_tries", "meta_after", "render_tries", "render_after", "video_tries", "video_after", "locate_tries", "locate_after", "face_tries", "face_after", "embed_tries", "embed_after", "caption_tries", "caption_after"].map(zero).join(", ")},
         thumb_state = CASE WHEN ${same} THEN photos.thumb_state ELSE excluded.thumb_state END,
         path_lower = excluded.path_lower, path_display = excluded.path_display, rev = excluded.rev,
         content_hash = excluded.content_hash, size = excluded.size, server_modified = excluded.server_modified,
         ${keepTrashed}
         client_modified = excluded.client_modified, kind = excluded.kind, deleted_at = NULL, seen_gen = excluded.seen_gen,
         date_filename = excluded.date_filename`,
      e.id, e.path_lower, e.path_display ?? e.path_lower, e.rev, e.content_hash ?? null, e.size, e.server_modified, e.client_modified ?? null,
      video ? "video" : "photo", video ? "unsupported" : "pending", gen ?? 0, dateFromName(e.path_lower),
    );
    if (video) this.runnerWork = true; // its poster and preview are the runner's to make
    // A rename, or a new modified time, can change the date of a photo that has one (new content has none yet).
    const { at, source } = derived(this.dateOrder());
    const moved = `dropbox_id = ? AND taken_source IS NOT NULL AND (taken_at IS NOT ${at} OR taken_source IS NOT ${source})`;
    this.faces.touchPhotos(moved, e.id);
    this.sql.exec(`UPDATE photos SET taken_at = ${at}, taken_source = ${source} WHERE ${moved}`, e.id);
  }

  // A deleted path is a file or a folder: tombstone the row at that path and everything under it.
  private tombstonePath(path: string, now: string): void {
    this.sql.exec(
      `UPDATE photos SET deleted_at = ? WHERE deleted_at IS NULL AND (path_lower = ? OR (${FOLDER_RANGE}))`,
      now, path, ...folderRange(path),
    );
  }

  // What a failed step means for the alarm: how long everything waits, and whether the rest of this alarm is
  // skipped. Rate limits wait for Retry-After (never sleeping in the object); other errors back off, and a
  // stage that keeps failing gives up until the next sync request or retry.
  private failed(stage: Stage, e: unknown): { ms: number; stop: boolean } {
    const message = e instanceof Error ? e.message : String(e);
    if (e instanceof RateLimited) {
      if (stage === "sync") this.setState("want_sync", 1);
      this.setState("last_error", message);
      return { ms: e.seconds * 1000, stop: true };
    }
    if (e instanceof CursorReset && stage === "sync") {
      // List from the start again; the new listing reconciles by id instead of wiping. It is a new generation:
      // rows the abandoned listing saw must not count as seen by this one, or what was deleted since stays.
      this.setState("cursor", null);
      this.setState("listing_gen", null);
      this.setState("want_sync", 1);
      return { ms: 0, stop: false };
    }
    this.setState("last_error", message);
    if (e instanceof LinkRevoked) {
      this.setState("want_sync", null);
      this.setState("work_stopped", 1);
      return { ms: 0, stop: true };
    }
    console.error(e);
    const key = stage === "sync" ? "failures" : "work_failures";
    const failures = (Number(this.getState(key)) || 0) + 1;
    this.setState(key, failures);
    const backoff = Math.min(30_000 * 2 ** (failures - 1), 15 * 60_000);
    if (failures <= MAX_FAILURES) {
      if (stage === "sync") this.setState("want_sync", 1);
      return { ms: backoff, stop: true };
    }
    // Given up. A sync waits for the next webhook, cron or retry. A stage that keeps failing with nothing
    // succeeding in between blames the photos at the head of its queue (retryable from the status screen), so
    // one file Dropbox always chokes on cannot hold up the rest; the others carry on.
    if (stage === "sync") {
      this.setState("want_sync", null);
    } else if (stage === "trash" || stage === "delete") {
      // The rows stay queued; indexing goes on and the clean-up is retried after the back-off.
      this.setState("work_failures", null);
      return { ms: backoff, stop: true };
    } else {
      this.setState("work_failures", null);
      this.quarantine(stage, message);
      return { ms: backoff, stop: true };
    }
    return { ms: 0, stop: true };
  }

  private quarantine(stage: "thumb" | "meta", error: string): void {
    const text = error.slice(0, 300);
    if (stage === "thumb") {
      this.sql.exec(
        `UPDATE photos SET thumb_state = 'failed', error = ? WHERE id IN
           (SELECT id FROM photos WHERE thumb_state = 'pending' AND kind = 'photo' AND deleted_at IS NULL ORDER BY id LIMIT ?)`,
        text, THUMB_BATCH,
      );
    } else {
      this.sql.exec(
        `UPDATE photos SET meta_state = 'failed', meta_error = ? WHERE id IN
           (SELECT id FROM photos WHERE meta_state = 'pending' AND deleted_at IS NULL AND meta_after <= ? ORDER BY meta_after, id LIMIT ?)`,
        text, Date.now(), META_LANES,
      );
    }
  }

  // ---- throughput ----
  // Adds to this minute's bucket for a stage (the last RATE_KEEP minutes are kept, as JSON in sync_state).
  private tally(stage: "thumb" | "meta", add: Partial<Bucket>): void {
    const minute = Math.floor(Date.now() / 60_000);
    const kept = (JSON.parse(this.getState(`rate_${stage}`) ?? "[]") as Bucket[]).filter((b) => b.minute > minute - RATE_KEEP);
    let b = kept.find((x) => x.minute === minute);
    if (!b) kept.push((b = { minute, photos: 0, calls: 0, dropboxMs: 0, puts: 0, r2Ms: 0 }));
    for (const k of Object.keys(add) as (keyof Bucket)[]) b[k] += add[k]!;
    this.setState(`rate_${stage}`, JSON.stringify(kept));
  }

  // Photos a minute over the last RATE_WINDOW minutes (counted from the first minute with work in it), and the
  // average milliseconds of a Dropbox call and of an R2 write; null where nothing was measured.
  private rate(stage: "thumb" | "meta"): Rate {
    const minute = Math.floor(Date.now() / 60_000);
    const recent = (JSON.parse(this.getState(`rate_${stage}`) ?? "[]") as Bucket[]).filter((b) => b.minute > minute - RATE_WINDOW);
    if (!recent.length) return { perMinute: null, dropboxMs: null, r2Ms: null };
    const sum = (k: keyof Bucket) => recent.reduce((t, b) => t + b[k], 0);
    const span = minute - Math.min(...recent.map((b) => b.minute)) + 1;
    return {
      perMinute: Math.round(sum("photos") / span),
      dropboxMs: sum("calls") ? Math.round(sum("dropboxMs") / sum("calls")) : null,
      r2Ms: sum("puts") ? Math.round(sum("r2Ms") / sum("puts")) : null,
    };
  }

  // ---- thumbnails ----
  // Up to THUMB_BATCH pending photos nobody else in this alarm has claimed, in one Dropbox call: a 2048 px and a
  // 640 px JPEG each, written to R2. Reading and claiming happen with no await between, so lanes cannot overlap.
  private async thumbStep(dropbox: Dropbox, claimed: Set<number>): Promise<boolean> {
    const rows = this.rows(
      "SELECT id, dropbox_id, size, content_hash, rev FROM photos WHERE thumb_state = 'pending' AND kind = 'photo' AND deleted_at IS NULL ORDER BY id LIMIT ?",
      THUMB_BATCH * THUMB_LANES,
    ).filter((r) => !claimed.has(r.id as number)).slice(0, THUMB_BATCH);
    for (const r of rows) claimed.add(r.id as number);
    const todo: Row[] = [];
    for (const r of rows) {
      if ((r.size as number) > THUMB_MAX_SOURCE) await this.thumbOutcome(r, "unsupported", "larger than 20 MB, which Dropbox does not convert");
      else todo.push(r);
    }
    if (todo.length) {
      await this.thumbBatch(dropbox, todo);
      this.setState("last_error", null);
      this.setState("work_failures", null);
    }
    // Their outcomes are written, so they are no longer pending and the set holds only claims in flight.
    for (const r of rows) claimed.delete(r.id as number);
    return rows.length > 0;
  }

  // A batch that fails (other than by rate limit or a revoked link) is retried one photo at a time: the photos
  // that fail alone are marked failed, the others proceed. If none succeeds alone the trouble is Dropbox's or
  // the network's, and the error goes on to the backoff.
  private async thumbBatch(dropbox: Dropbox, rows: Row[]): Promise<void> {
    try {
      await this.thumbCall(dropbox, rows);
    } catch (e) {
      if (e instanceof RateLimited || e instanceof LinkRevoked || rows.length === 1) throw e;
      let worked = 0;
      const bad: [Row, unknown][] = [];
      for (const r of rows) {
        try {
          await this.thumbCall(dropbox, [r]);
          worked++;
        } catch (one) {
          if (one instanceof RateLimited || one instanceof LinkRevoked) throw one;
          bad.push([r, one]);
        }
      }
      if (!worked) throw bad[0][1];
      for (const [r, one] of bad) await this.thumbOutcome(r, "failed", (one instanceof Error ? one.message : String(one)).slice(0, 300));
    }
  }

  private async thumbCall(dropbox: Dropbox, rows: Row[]): Promise<void> {
    let results: ThumbResult[];
    const began = Date.now();
    try {
      results = await dropbox.thumbnails(
        rows.flatMap((r) => [{ id: r.dropbox_id as string, size: "w2048h1536" as const }, { id: r.dropbox_id as string, size: "w640h480" as const }]),
        THUMB_MAX_RESPONSE,
      );
    } catch (e) {
      // Too big even for one photo: not something a retry will fix.
      if (e instanceof ResponseTooLarge && rows.length === 1) return this.thumbOutcome(rows[0], "unsupported", "thumbnail too large to fetch");
      throw e;
    }
    this.tally("thumb", { calls: 1, dropboxMs: Date.now() - began });
    // The six writes of a batch go out together: one after another they took longer than the Dropbox call itself
    // (measured live: 251 ms a write against 953 ms a call). Past six connections the runtime queues the rest.
    await Promise.all(rows.map(async (r, i) => {
      const [lg, sm] = [results[2 * i], results[2 * i + 1]];
      if ("jpeg" in lg && "jpeg" in sm) {
        const [lgKey, smKey] = thumbKeys(r.dropbox_id as string);
        const put = { httpMetadata: { contentType: "image/jpeg" }, customMetadata: { version: thumbVersion(r.content_hash, r.rev) } };
        const wrote = Date.now();
        await Promise.all([this.env.BUCKET.put(lgKey, lg.jpeg, put), this.env.BUCKET.put(smKey, sm.jpeg, put)]);
        this.tally("thumb", { puts: 2, r2Ms: Date.now() - wrote, photos: 1 });
        await this.thumbOutcome(r, "done", null);
      } else {
        const bad = ("error" in lg ? lg : sm) as { error: string; unsupported: boolean };
        const unsupported = [lg, sm].some((x) => "error" in x && x.unsupported);
        await this.thumbOutcome(r, unsupported ? "unsupported" : "failed", bad.error);
      }
    }));
  }

  // Records the result for a photo, if its content is still the content that was fetched. Anything but `done`
  // also removes thumbnails left by an earlier version of the file.
  private async thumbOutcome(r: Row, state: WorkState, error: string | null): Promise<void> {
    if (state !== "done") await this.env.BUCKET.delete(thumbKeys(r.dropbox_id as string));
    this.sql.exec(
      "UPDATE photos SET thumb_state = ?, error = ? WHERE id = ? AND content_hash IS ? AND rev IS ? AND thumb_state = 'pending'",
      state, error, r.id as number, (r.content_hash as string | null) ?? null, (r.rev as string | null) ?? null,
    );
    // A thumbnail makes faces claimable, and a file Dropbox cannot convert is the runner's to render.
    if (state === "done" || state === "unsupported") this.runnerWork = true;
  }

  // ---- metadata: capture time, place and size ----
  private async metaStep(dropbox: Dropbox): Promise<boolean> {
    const now = Date.now();
    const queue = this.rows(
      "SELECT id, dropbox_id, path_lower, rev, server_modified, content_hash, client_modified, meta_tries, kind FROM photos WHERE meta_state = 'pending' AND deleted_at IS NULL AND meta_after <= ? ORDER BY meta_after, id LIMIT ?",
      now, META_UNIT,
    );
    if (!queue.length) return false;
    const unit = queue.length;
    // A file's own failure marks that file. When nothing at all succeeded the trouble is global and is rethrown.
    let stop: unknown = null;
    let worked = 0;
    const bad: [Row, unknown][] = [];
    const lane = async () => {
      for (let r = queue.shift(); r && !stop && (worked > 0 || bad.length < META_LANES); r = queue.shift()) {
        try {
          const began = Date.now();
          const md = await dropbox.metadata(r.dropbox_id as string);
          this.tally("meta", { calls: 1, dropboxMs: Date.now() - began, photos: 1 });
          let exif: ExifDates | null = null;
          if (this.wantsExif(r, md)) {
            // The file's own EXIF has more dates than Dropbox's media info. A failure here is the file's, as above.
            const readAt = Date.now();
            const read = await this.readExif(dropbox, r.dropbox_id as string);
            this.tally("meta", { calls: read.calls, dropboxMs: Date.now() - readAt });
            exif = read.dates;
          }
          this.metaOutcome(r, md, exif);
          worked++;
        } catch (e) {
          if (e instanceof RateLimited || e instanceof LinkRevoked) stop ??= e;
          else if (e instanceof ApiFailure && e.status === 409) (this.metaFailed(r, "not found in Dropbox"), worked++);
          else bad.push([r, e]);
        }
      }
    };
    await Promise.all(Array.from({ length: META_LANES }, lane));
    if (stop) throw stop;
    if (bad.length && !worked) throw bad[0][1];
    for (const [r, e] of bad) this.metaFailed(r, (e instanceof Error ? e.message : String(e)).slice(0, 300));
    this.setState("last_error", null);
    this.setState("work_failures", null);
    return unit > 0;
  }

  private metaFailed(r: Row, error: string): void {
    this.sql.exec(
      "UPDATE photos SET meta_state = 'failed', meta_error = ? WHERE id = ? AND content_hash IS ? AND rev IS ?",
      error, r.id as number, (r.content_hash as string | null) ?? null, (r.rev as string | null) ?? null,
    );
  }

  // Dropbox is still working out the media info, and will be asked again.
  private infoPending(r: Row, md: FileMetadata): boolean {
    return md.media_info?.[".tag"] === "pending" && (r.meta_tries as number) + 1 < META_TRIES;
  }

  // Every photo is worth a look at its first bytes (not a video, and not before Dropbox has its media info).
  private wantsExif(r: Row, md: FileMetadata): boolean {
    return r.kind === "photo" && !this.infoPending(r, md);
  }

  // The EXIF dates of a file: its first bytes, and when the reader wants more of it (a HEIC keeps its Exif item where
  // the encoder put it) up to EXIF_MORE_READS ranged reads of at most EXIF_MORE_BYTES. What cannot be read is no dates,
  // not a failure; Dropbox's errors are thrown as ever.
  private async readExif(dropbox: Dropbox, id: string): Promise<{ dates: ExifDates | null; calls: number }> {
    const head = await dropbox.head(id, EXIF_BYTES);
    const more: Chunk[] = [];
    for (let calls = 1; ; calls++) {
      const read = exifDates(head, more);
      if (!read || !("need" in read)) return { dates: read, calls };
      const [at, length] = read.need;
      // A head shorter than asked for is the whole file: what it lacks is not there.
      if (calls > EXIF_MORE_READS || length > EXIF_MORE_BYTES || (head.length < EXIF_BYTES && at >= head.length)) return { dates: null, calls };
      more.push({ at, bytes: await dropbox.range(id, at, length) });
    }
  }

  // Every source of a date is stored as it is found, then taken_at is the first of them in the owner's order (see capture.ts).
  private metaOutcome(r: Row, md: FileMetadata, exif: ExifDates | null): void {
    const info = md.media_info;
    const tries = (r.meta_tries as number) + 1;
    if (this.infoPending(r, md)) {
      // Dropbox is still working out the media info: ask again later.
      this.sql.exec(
        "UPDATE photos SET meta_tries = ?, meta_after = ? WHERE id = ? AND content_hash IS ? AND rev IS ?",
        tries, Date.now() + META_WAIT * tries, r.id as number, (r.content_hash as string | null) ?? null, (r.rev as string | null) ?? null,
      );
      return;
    }
    const media = info?.[".tag"] === "metadata" ? info.metadata : undefined;
    const fromInfo = media?.time_taken ? plausible(Date.parse(media.time_taken)) : null;
    const positive = (n: unknown) => (typeof n === "number" && Number.isInteger(n) && n > 0 ? n : null);
    const lat = media?.location?.latitude;
    const lon = media?.location?.longitude;
    // 0,0 is what a missing fix is often written as; unknown stays NULL.
    const place = typeof lat === "number" && typeof lon === "number" && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && (lat !== 0 || lon !== 0);
    // What the runner already reported (EXIF) stays unless this read has it; a missing value keeps what is there.
    const id = r.id as number;
    const hash = (r.content_hash as string | null) ?? null;
    // The file as it was read: a content change, a new rev or a rename during the call leaves the row pending.
    const rev = (r.rev as string | null) ?? null;
    const path = r.path_lower as string;
    this.sql.exec(
      `UPDATE photos SET meta_state = 'done', meta_error = NULL, client_modified = COALESCE(?, client_modified),
         date_media_info = ?, date_filename = ?, date_exif_original = COALESCE(?, date_exif_original),
         date_exif_digitized = COALESCE(?, date_exif_digitized), date_exif_modified = COALESCE(?, date_exif_modified),
         exif_offset = COALESCE(?, exif_offset), date_gps = COALESCE(?, date_gps),
         lat = COALESCE(?, lat), lon = COALESCE(?, lon),
         width = CASE WHEN kind = 'video' AND video_state = 'done' THEN width ELSE COALESCE(?, width) END,
         height = CASE WHEN kind = 'video' AND video_state = 'done' THEN height ELSE COALESCE(?, height) END
       WHERE id = ? AND content_hash IS ? AND rev IS ? AND path_lower = ?`,
      md.client_modified ?? null, fromInfo, dateFromName(r.path_lower as string), exif?.original ?? null, exif?.digitized ?? null, exif?.modified ?? null,
      exif?.offset ?? null, exif?.gps ?? null, place ? lat : null, place ? lon : null,
      positive(media?.dimensions?.width), positive(media?.dimensions?.height), id, hash, rev, path,
    );
    const { at, source } = derived(this.dateOrder());
    this.faces.touchPhotos(`id = ? AND content_hash IS ? AND rev IS ? AND path_lower = ? AND (taken_at IS NOT ${at} OR taken_source IS NOT ${source})`, id, hash, rev, path);
    this.sql.exec(`UPDATE photos SET ${deriveDate(this.dateOrder())} WHERE id = ? AND content_hash IS ? AND rev IS ? AND path_lower = ?`, id, hash, rev, path);
  }

  // ---- the text index and the tags table of rows that were there before them ----
  // A bounded unit of photos at a time, up to ~3 s per alarm: `copy` takes a range of photo ids, after to up to inclusive.
  // New and changed rows are kept by triggers (the text index) and by the writers (the tags).
  private backfill(key: string, copy: (after: number, upTo: number) => void): void {
    const state = JSON.parse(this.getState(key) ?? "null") as { at: number; max: number } | null;
    if (!state) return;
    const deadline = Date.now() + 3000;
    let at = state.at;
    while (Date.now() < deadline) {
      const last = this.rows("SELECT MAX(id) AS id FROM (SELECT id FROM photos WHERE id > ? AND id <= ? ORDER BY id LIMIT ?)", at, state.max, FTS_UNIT)[0].id as number | null;
      if (last === null) {
        this.setState(key, null);
        return;
      }
      copy(at, last);
      at = last;
      this.setState(key, JSON.stringify({ at, max: state.max }));
    }
  }

  private ftsBackfill(): void {
    this.backfill("fts_backfill", (after, upTo) =>
      this.sql.exec(
        `INSERT INTO photo_text (rowid, caption, tags, path)
         SELECT id, COALESCE(caption, ''), COALESCE(tags, ''), path_display FROM photos
         WHERE id > ? AND id <= ? AND NOT EXISTS (SELECT 1 FROM photo_text WHERE rowid = photos.id)`,
        after, upTo,
      ));
  }

  // What the photos' tags column held is what the model said. A row that is already there (a photo captioned or edited
  // since) is left as it is.
  private copyTags(where: string, ...args: SqlStorageValue[]): void {
    this.sql.exec(
      `INSERT OR IGNORE INTO photo_tags (photo_id, tag, source) SELECT photos.id, j.value, 'model' FROM photos, json_each(photos.tags) j WHERE photos.tags IS NOT NULL AND ${where}`,
      ...args,
    );
  }

  private tagsBackfill(): void {
    this.backfill("tags_backfill", (after, upTo) => this.copyTags("photos.id > ? AND photos.id <= ?", after, upTo));
  }

  // ---- tags ----
  // Adds `add` to and removes `remove` from the tags of photos (not the ones removed from Dropbox; one in the bin is
  // changed too), and returns the ids of the photos that were there. This is the one way a person's tag changes: a tag
  // added becomes the person's (also one the model made), a visible tag removed is remembered as removed so a new caption
  // does not bring it back (a photo without it is left alone), and a hidden tag removed is simply deleted. Any tag may be
  // given, a hidden one too: the public route cleans the names first (see cleanTag), which no hidden one survives.
  tagPhotos(ids: unknown, add: string[], remove: string[]): { ids: number[] } {
    const list = this.photoIds(ids);
    for (const tags of [add, remove]) {
      if (!Array.isArray(tags) || tags.length > TAGS_CHANGED_MAX || tags.some((t) => typeof t !== "string" || !t || t.length > TAG_MAX)) {
        throw new Error(`invalid tags: at most ${TAGS_CHANGED_MAX} of 1 to ${TAG_MAX} characters`);
      }
    }
    const done = this.ctx.storage.transactionSync(() => {
      // A photo whose tags are not yet in the table would lose them from its tags column below.
      if (this.getState("tags_backfill")) this.copyTags("photos.id IN (SELECT value FROM json_each(?))", list);
      const found = this.rows("SELECT id FROM photos WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL ORDER BY id", list).map((r) => r.id as number);
      const these = JSON.stringify(found);
      for (const tag of new Set(remove)) {
        if (hiddenTag(tag)) this.sql.exec("DELETE FROM photo_tags WHERE tag = ? AND photo_id IN (SELECT value FROM json_each(?))", tag, these);
        else this.sql.exec("UPDATE photo_tags SET removed = 1 WHERE tag = ? AND removed = 0 AND photo_id IN (SELECT value FROM json_each(?))", tag, these);
      }
      for (const tag of new Set(add)) {
        // (`WHERE true` is what lets the parser tell ON CONFLICT from a join.)
        this.sql.exec(
          `INSERT INTO photo_tags (photo_id, tag, source) SELECT value, ?, 'user' FROM json_each(?) WHERE true
           ON CONFLICT (photo_id, tag) DO UPDATE SET source = 'user', removed = 0`,
          tag, these,
        );
      }
      refreshTags(this.db(), found);
      return { ids: found };
    });
    // A mark set or taken off changes what its smart tag learns from.
    const marked = [...add, ...remove].map(smartTagId).filter((id) => id !== null);
    if (done.ids.length && marked.length && this.smart.touch(marked)) void this.arm(0);
    return done;
  }

  // The visible tags that start with `prefix` (already cleaned), each with how many shown photos have it, the most used
  // first. Nothing for an empty prefix: the list of every tag is not what a suggestion is for.
  tags(prefix: string): TagsResponse {
    if (typeof prefix !== "string" || prefix.length > TAG_MAX) throw new Error("invalid prefix");
    if (!prefix) return { tags: [] };
    const rows = this.rows(
      `SELECT t.tag, COUNT(*) AS n FROM photo_tags t JOIN photos ON photos.id = t.photo_id
       WHERE t.tag >= ? AND t.tag < ? AND t.removed = 0 AND NOT (${hiddenTagSql("t.tag")}) AND photos.deleted_at IS NULL AND photos.trashed_at IS NULL
       GROUP BY t.tag ORDER BY n DESC, t.tag LIMIT ?`,
      prefix, `${prefix}\u{10FFFF}`, TAGS_LISTED,
    );
    return { tags: rows.map((r) => ({ tag: r.tag as string, photos: r.n as number })) };
  }

  // ---- smart tags ----
  smartTags(): SmartTagsResponse {
    return { smart: this.smart.list() };
  }

  createSmartTag(name: unknown, description: unknown): SmartTag {
    return this.smart.create(name, description);
  }

  patchSmartTag(id: number, name: unknown, description: unknown): SmartTag {
    return this.smart.patch(id, name, description);
  }

  deleteSmartTag(id: number): boolean {
    return this.smart.delete(id);
  }

  // Marks photos for a smart tag as yes or no, or takes the mark off (ids as for tagPhotos).
  markSmart(id: number, ids: unknown, mark: SmartMark): { ids: number[] } {
    if (!this.smart.exists(id)) throw new Error("not found: smart tag");
    const add = mark === "yes" ? [smartYesTag(id)] : mark === "no" ? [smartNoTag(id)] : [];
    return this.tagPhotos(ids, add, [smartYesTag(id), smartNoTag(id)].filter((t) => !add.includes(t)));
  }

  // ---- albums ----
  // One album as the lists show it: the shown photos in it and its cover. A filter that cannot match anything is an empty album.
  private albumOf(r: Row): Album {
    const id = r.id as number;
    const f = this.photoFilter({ album: id });
    let photos = 0;
    let cover: Row | undefined;
    if (f) {
      photos = this.rows(`SELECT COUNT(*) AS n FROM photos WHERE ${f.photos.where}`, ...f.photos.args)[0].n as number;
      const chosen = r.cover_photo_id as number | null;
      const pick = (more: string, ...args: SqlStorageValue[]) =>
        this.rows(`SELECT id, dropbox_id, content_hash, rev FROM photos WHERE ${f.photos.where}${more} LIMIT 1`, ...f.photos.args, ...args)[0];
      // The oldest in the listing's order, so that it stays put while newer photos arrive.
      cover = (chosen === null ? undefined : pick(" AND photos.id = ?", chosen)) ?? pick(` ORDER BY ${f.key} ASC, photos.id ASC`);
    }
    return {
      id, name: r.name as string, description: (r.description as string | null) ?? null, filter: r.filter as string, simple: r.filter === simpleFilter(id), photos,
      coverPhotoId: cover ? (cover.id as number) : null,
      coverThumb: cover ? { dropboxId: cover.dropbox_id as string, thumbVersion: thumbVersion(cover.content_hash, cover.rev) } : null,
    };
  }

  albums(): AlbumsResponse {
    return { albums: this.rows("SELECT * FROM albums ORDER BY name COLLATE NOCASE, id").map((r) => this.albumOf(r)) };
  }

  album(id: number): Album | null {
    const r = this.rows("SELECT * FROM albums WHERE id = ?", id)[0];
    return r ? this.albumOf(r) : null;
  }

  private albumName(v: unknown): string {
    if (typeof v !== "string" || !oneLine(v) || oneLine(v).length > NAME_MAX) throw new Error(`invalid name: 1 to ${NAME_MAX} characters`);
    return oneLine(v);
  }

  private albumDescription(v: unknown): string | null {
    if (v === undefined || v === null) return null;
    if (typeof v !== "string" || v.trim().length > DESCRIPTION_MAX) throw new Error(`invalid description: at most ${DESCRIPTION_MAX} characters`);
    return v.trim() || null;
  }

  // A filter as it is stored: canonical, and one that could keep photos (see canonicalFilter and photoFilter, which also
  // refuses a bad date, box or person).
  private albumFilter(v: unknown): string {
    if (typeof v !== "string") throw new Error("invalid filter: expected query parameters");
    const filter = canonicalFilter(v);
    const conditions = filterConditions(new URLSearchParams(filter));
    if (conditions.smart?.some((s) => !this.smart.exists(s.id))) throw new Error("invalid filter: no such smart tag");
    if (!this.photoFilter(conditions)) throw new Error("invalid filter: no words to look for");
    return filter;
  }

  // Makes an album. With a `filter` it is a live one; without, a simple one with its own tag, put on `photoIds` (when given).
  createAlbum(userId: string, name: unknown, description: unknown, filter: unknown, photoIds: unknown): Album {
    const n = this.albumName(name);
    const d = this.albumDescription(description);
    const f = filter === undefined ? null : this.albumFilter(filter);
    const ids = Array.isArray(photoIds) && !photoIds.length ? undefined : photoIds;
    if (ids !== undefined) {
      if (f !== null) throw new Error("invalid photoIds: a filter album has no photos to add");
      this.photoIds(ids);
    }
    return this.ctx.storage.transactionSync(() => {
      const id = this.rows(
        "INSERT INTO albums (name, description, filter, created_at, created_by) VALUES (?, ?, ?, ?, ?) RETURNING id", n, d, f ?? "", Date.now(), userId,
      )[0].id as number;
      if (f === null) {
        this.sql.exec("UPDATE albums SET filter = ? WHERE id = ?", simpleFilter(id), id);
        if (ids !== undefined) this.tagPhotos(ids, [albumTag(id)], []);
      }
      return this.album(id)!;
    });
  }

  // Changes what is given: `name`, `description`, `filter` (a filter album's: a simple one's is its tag), and the chosen cover
  // (a photo that is in the album, or null for none). Anything left undefined stays.
  patchAlbum(id: number, patch: { name?: unknown; description?: unknown; filter?: unknown; coverPhotoId?: unknown }): Album {
    const r = this.rows("SELECT * FROM albums WHERE id = ?", id)[0];
    if (!r) throw new Error("not found: album");
    const simple = r.filter === simpleFilter(id);
    return this.ctx.storage.transactionSync(() => {
      if (patch.name !== undefined) this.sql.exec("UPDATE albums SET name = ? WHERE id = ?", this.albumName(patch.name), id);
      if (patch.description !== undefined) this.sql.exec("UPDATE albums SET description = ? WHERE id = ?", this.albumDescription(patch.description), id);
      if (patch.filter !== undefined) {
        if (simple) throw new Error("invalid filter: a simple album's photos are added and removed by hand");
        const filter = this.albumFilter(patch.filter);
        if (filter === simpleFilter(id)) throw new Error("invalid filter: it is the tag of a simple album");
        this.sql.exec("UPDATE albums SET filter = ? WHERE id = ?", filter, id);
      }
      if (patch.coverPhotoId !== undefined) {
        const cover = patch.coverPhotoId;
        if (cover !== null) {
          const f = typeof cover === "number" && Number.isInteger(cover) && cover > 0 ? this.photoFilter({ album: id }) : null;
          if (!f || !this.rows(`SELECT 1 FROM photos WHERE ${f.photos.where} AND photos.id = ?`, ...f.photos.args, cover as number).length) {
            throw new Error("invalid coverPhotoId: a photo in the album");
          }
        }
        this.sql.exec("UPDATE albums SET cover_photo_id = ? WHERE id = ?", cover as number | null, id);
      }
      return this.album(id)!;
    });
  }

  // Deletes an album and the tags that added photos to it and hid them from it. The photos themselves are never touched.
  deleteAlbum(id: number): boolean {
    if (!this.rows("SELECT 1 FROM albums WHERE id = ?", id).length) return false;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM photo_tags WHERE tag IN (?, ?)", albumTag(id), suppressTag(id));
      this.sql.exec("DELETE FROM albums WHERE id = ?", id);
    });
    return true;
  }

  // Puts photos in an album and takes some out (ids as for tagPhotos), and returns the ids that were changed. Adding is the
  // tag `album_<id>` and no longer the hiding one `suppress_<id>`; taking out removes the tag, and from an album with a filter it
  // also hides the photo, since the filter may keep matching it (a simple album has nothing else that could bring it back).
  // `drop` only removes the tag, without hiding: it is the Undo of an add (the photo was in the album by its filter already).
  albumPhotos(id: number, add: unknown, remove: unknown, drop: unknown = undefined): { added: number[]; removed: number[] } {
    const r = this.rows("SELECT filter FROM albums WHERE id = ?", id)[0];
    if (!r) throw new Error("not found: album");
    if (add === undefined && remove === undefined && drop === undefined) throw new Error("invalid ids: nothing to add or remove");
    const simple = r.filter === simpleFilter(id);
    return this.ctx.storage.transactionSync(() => ({
      added: add === undefined ? [] : this.tagPhotos(add, [albumTag(id)], [suppressTag(id)]).ids,
      removed: [
        ...(remove === undefined ? [] : this.tagPhotos(remove, simple ? [] : [suppressTag(id)], [albumTag(id)]).ids),
        ...(drop === undefined ? [] : this.tagPhotos(drop, [], [albumTag(id)]).ids),
      ],
    }));
  }

  // ---- captions ----
  // The cap on photos sent to be captioned per UTC day (0 pauses the stage).
  async setCaptionCap(perDay: unknown): Promise<number> {
    const n = this.captions.setCap(perDay);
    await this.wake();
    return n;
  }

  // ---- the Dropbox delete ----
  // The photos a user deleted are deleted from Dropbox TRASH_GRACE after, one at a time. Until the call is sent a
  // restore wins; the row is read again after every wait for Dropbox, and once more, with nothing between it and the
  // request, by the client (see Dropbox.deleteFile).
  private async deleteStep(dropbox: Dropbox): Promise<void> {
    const deadline = Date.now() + this.workBudgetMs;
    for (let n = 0; n < DELETE_UNIT && Date.now() < deadline; n++) if (!(await this.deleteOne(dropbox))) return;
  }

  // The row as it must still be to be deleted: in the bin since `trashedAt`, past the grace, not gone from Dropbox.
  private deletable(id: number, trashedAt: string): Row | undefined {
    return this.rows(
      "SELECT id, dropbox_id, path_lower, rev, trashed_at, trash_tries FROM photos WHERE id = ? AND trashed_at = ? AND trashed_at <= ? AND deleted_at IS NULL",
      id, trashedAt, new Date(Date.now() - TRASH_GRACE).toISOString(),
    )[0];
  }

  // Back in the index, with the reason noted on the row.
  private untrash(id: number, why: string): void {
    this.sql.exec(
      "UPDATE photos SET trashed_at = NULL, trashed_by = NULL, trash_tries = 0, trash_after = 0, trash_error = ? WHERE id = ? AND trashed_at IS NOT NULL",
      why.slice(0, 300), id,
    );
  }

  // Deletes the next due photo from Dropbox. False when there is nothing more to do now (none due, or a failure
  // that waits for later).
  private async deleteOne(dropbox: Dropbox): Promise<boolean> {
    const now = Date.now();
    const next = this.rows(
      "SELECT id, trashed_at FROM photos WHERE trashed_at IS NOT NULL AND deleted_at IS NULL AND trashed_at <= ? AND trash_after <= ? ORDER BY CASE WHEN trash_tries > 0 THEN 1 ELSE 0 END, trash_tries, trashed_at, id LIMIT 1",
      new Date(now - TRASH_GRACE).toISOString(), now,
    )[0];
    if (!next) return false;
    const id = next.id as number;
    const trashedAt = next.trashed_at as string;
    const r = this.deletable(id, trashedAt);
    if (!r) return true;
    try {
      // By id, which survives a move: a 409 then means the file is gone, not that it was renamed.
      let md: FileMetadata | null = null;
      try {
        md = await dropbox.metadata(r.dropbox_id as string);
      } catch (e) {
        if (!(e instanceof ApiFailure && e.status === 409 && e.message.includes("not_found"))) throw e;
      }
      const cur = this.deletable(id, trashedAt); // a restore, or the sync, may have come while Dropbox answered
      if (!cur) return true;
      if (md === null) {
        this.tombstone(id, trashedAt);
        return true;
      }
      if (md[".tag"] !== "file" || !md.path_lower || md.id !== cur.dropbox_id || md.rev !== cur.rev) {
        this.untrash(id, "the file changed in Dropbox, so it was kept");
        return true;
      }
      const rev = cur.rev as string;
      const outcome = await dropbox.deleteFile(md.path_lower, rev, () => this.deletable(id, trashedAt)?.rev === rev);
      if (outcome === "deleted" || outcome === "not_found") this.tombstone(id, trashedAt);
      return true;
    } catch (e) {
      if (e instanceof DeleteRefused) {
        this.untrash(id, e.message);
        return true;
      }
      const message = e instanceof Error ? e.message : String(e);
      if (e instanceof LinkRevoked) throw e;
      this.setState("trash_error", e instanceof RateLimited ? null : message.slice(0, 300));
      const tries = (r.trash_tries as number) + 1;
      const wait = e instanceof RateLimited ? e.seconds * 1000 : Math.min(DELETE_BACKOFF * 2 ** (tries - 1), DELETE_BACKOFF_MAX);
      const global = e instanceof RateLimited || e instanceof WriteScopeMissing;
      // A rate limit or a missing write scope is about every delete: all of them wait, and the stage ends for now. Any
      // other failure is about this file: it waits alone and the next photo is tried.
      this.sql.exec(
        `UPDATE photos SET trash_after = MAX(trash_after, ?) WHERE trashed_at IS NOT NULL AND deleted_at IS NULL${global ? "" : " AND id = ?"}`,
        ...(global ? [Date.now() + wait] : [Date.now() + wait, id]),
      );
      this.sql.exec("UPDATE photos SET trash_tries = ?, trash_error = ? WHERE id = ?", tries, message.slice(0, 300), id);
      if (e instanceof RateLimited) throw e;
      if (!(e instanceof WriteScopeMissing)) console.error(e);
      return !global;
    }
  }

  // The photo is gone from Dropbox. A restore that landed while the call was in flight leaves nothing to write: a row
  // that is back in the index must not also be marked deleted, so it keeps a note and the next sync reconciles it.
  private tombstone(id: number, trashedAt: string): void {
    const done = this.rows(
      "UPDATE photos SET deleted_at = ?, trash_error = NULL WHERE id = ? AND trashed_at = ? AND deleted_at IS NULL RETURNING id",
      new Date().toISOString(), id, trashedAt,
    );
    if (done.length) this.setState("trash_error", null);
    else this.sql.exec("UPDATE photos SET trash_error = ? WHERE id = ? AND deleted_at IS NULL", "was being deleted from Dropbox when it was restored", id);
  }

  // When the next delete is due: the earliest photo past its grace and not waiting, else the end of the earliest wait.
  private deleteAt(): number | null {
    if (!this.getState("refresh_token") || this.getState("work_stopped")) return null;
    const now = Date.now();
    const ready = this.rows("SELECT trashed_at FROM photos WHERE trashed_at IS NOT NULL AND deleted_at IS NULL AND trash_after <= ? ORDER BY trashed_at LIMIT 1", now)[0];
    const waiting = this.rows("SELECT MIN(trash_after) AS at FROM photos WHERE trashed_at IS NOT NULL AND deleted_at IS NULL AND trash_after > ?", now)[0].at as number | null;
    const times = [...(ready ? [Date.parse(ready.trashed_at as string) + TRASH_GRACE] : []), ...(waiting === null ? [] : [waiting])];
    return times.length ? Math.max(now, Math.min(...times)) : null;
  }

  // ---- the bin: what users deleted and can still bring back ----
  private photoIds(value: unknown): string {
    if (!Array.isArray(value) || !value.length || value.length > TRASH_IDS_MAX || value.some((i) => !Number.isInteger(i) || i < 1)) {
      throw new Error(`invalid ids: 1 to ${TRASH_IDS_MAX} photo ids`);
    }
    return JSON.stringify([...new Set(value as number[])]);
  }

  // Hides photos from every list until the grace is over, then the alarm deletes them from Dropbox. Returns the ids
  // that were put in the bin (a photo already there, or gone from Dropbox, is left alone), which is what Undo restores.
  async trash(ids: unknown, userId: string): Promise<{ ids: number[] }> {
    const list = this.photoIds(ids);
    const done = this.rows(
      `UPDATE photos SET trashed_at = ?, trashed_by = ?, trash_tries = 0, trash_after = 0, trash_error = NULL
       WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL AND trashed_at IS NULL RETURNING id`,
      new Date().toISOString(), userId, list,
    ).map((r) => r.id as number);
    if (done.length) await this.arm(0);
    return { ids: done.sort((a, b) => a - b) };
  }

  // Brings photos back from the bin, with everything derived from them as it was. Returns the ids that came back.
  async restore(ids: unknown): Promise<{ ids: number[] }> {
    const list = this.photoIds(ids);
    const done = this.rows(
      `UPDATE photos SET trashed_at = NULL, trashed_by = NULL, trash_tries = 0, trash_after = 0, trash_error = NULL
       WHERE id IN (SELECT value FROM json_each(?)) AND trashed_at IS NOT NULL AND deleted_at IS NULL RETURNING id`,
      list,
    ).map((r) => r.id as number);
    // One whose folder was excluded while it waited in the bin comes back and leaves the index, as the exclusion says.
    const excluded = this.excludePrefixes();
    if (done.length && excluded.length) {
      const range = `path_lower = ? OR (${FOLDER_RANGE})`;
      this.dropIndexed(`id IN (SELECT value FROM json_each(?)) AND (${excluded.map(() => `(${range})`).join(" OR ")})`, JSON.stringify(done), ...excluded.flatMap((p) => [p, ...folderRange(p)]));
    }
    if (done.length) {
      this.nudgeRunner(); // what the runner skipped while they were in the bin is claimable again
      await this.arm(0);
    }
    return { ids: done.sort((a, b) => a - b) };
  }

  // The photos waiting in the bin, newest first, in keyset pages (cursor "<trashed_at>~<id>").
  trashList(cursor: string | null, limit: number): TrashListResponse {
    if (!Number.isInteger(limit) || limit < 1 || limit > TRASH_LIST_MAX) throw new Error(`invalid limit: 1 to ${TRASH_LIST_MAX}`);
    const args: SqlStorageValue[] = [];
    let after = "";
    if (cursor) {
      const m = /^(.+)~(\d+)$/.exec(cursor);
      if (!m) throw new Error("invalid cursor");
      after = " AND (trashed_at < ? OR (trashed_at = ? AND id < ?))";
      args.push(m[1], m[1], Number(m[2]));
    }
    const rows = this.rows(
      `SELECT *, ${SORT_AT} AS sort_at FROM photos WHERE trashed_at IS NOT NULL AND deleted_at IS NULL${after} ORDER BY trashed_at DESC, id DESC LIMIT ?`,
      ...args, limit + 1,
    );
    const photos = rows.slice(0, limit).map((r): TrashedPhoto => ({
      ...toPhoto(r), trashedAt: r.trashed_at as string, trashedBy: (r.trashed_by as string | null) ?? null, trashedByName: null,
      deleteAt: Date.parse(r.trashed_at as string) + TRASH_GRACE, error: (r.trash_error as string | null) ?? null,
    }));
    const last = photos[photos.length - 1];
    return {
      photos, nextCursor: rows.length > limit && last ? `${last.trashedAt}~${last.id}` : null,
      total: this.pendingTrash(), canDelete: this.canDelete(), error: this.trashError(),
    };
  }

  private pendingTrash(): number {
    return this.rows("SELECT COUNT(*) AS n FROM photos WHERE trashed_at IS NOT NULL AND deleted_at IS NULL")[0].n as number;
  }

  // Whether the link may delete, from the permissions Dropbox reported when it was made; null when it did not say.
  private canDelete(): boolean | null {
    const scopes = this.getState("scopes");
    return scopes === null ? null : (JSON.parse(scopes) as string[]).includes("files.content.write");
  }

  // Why the last delete failed, while any photo is still waiting.
  private trashError(): string | null {
    const error = this.getState("trash_error");
    return error && this.pendingTrash() > 0 ? error : null;
  }

  // ---- R2 clean-up ----
  private async trashStep(): Promise<void> {
    const crops = this.rows("SELECT face_id FROM face_trash LIMIT ?", TRASH_UNIT).map((r) => r.face_id as number);
    if (crops.length) {
      await this.env.BUCKET.delete(crops.map((id) => `faces/${id}.jpg`));
      this.sql.exec("DELETE FROM face_trash WHERE face_id IN (SELECT value FROM json_each(?))", JSON.stringify(crops));
    }
    const ids = this.rows("SELECT dropbox_id FROM r2_trash LIMIT ?", TRASH_UNIT / 2).map((r) => r.dropbox_id as string);
    if (!ids.length) return;
    const marks = ids.map(() => "?").join(",");
    // A file that came back (same id) has its thumbnails again, or soon will.
    const back = new Set(this.rows(`SELECT dropbox_id FROM photos WHERE dropbox_id IN (${marks})`, ...ids).map((r) => r.dropbox_id as string));
    const gone = ids.filter((id) => !back.has(id));
    if (gone.length) await this.env.BUCKET.delete(gone.flatMap(thumbKeys));
    this.sql.exec(`DELETE FROM r2_trash WHERE dropbox_id IN (${marks})`, ...ids);
  }

  // ---- the order of the date sources ----
  private order: string[] | null = null;

  dateOrder(): string[] {
    return (this.order ??= completeOrder(JSON.parse(this.getState("date_order") ?? "[]")));
  }

  // The owner's order. Every dated photo takes its date from the first source in it that it has: no Dropbox call, one statement.
  setDateOrder(value: unknown): string[] {
    const order = completeOrder(value);
    this.ctx.storage.transactionSync(() => {
      this.setState("date_order", JSON.stringify(order));
      const { at, source } = derived(order);
      // Only the rows whose date changes are written: most keep theirs. Their faces are told of it first, in one statement.
      const moved = `taken_source IS NOT NULL AND (taken_at IS NOT ${at} OR taken_source IS NOT ${source})`;
      this.faces.touchPhotos(moved);
      this.sql.exec(`UPDATE photos SET taken_at = ${at}, taken_source = ${source} WHERE ${moved}`);
    });
    this.order = order;
    return order;
  }

  // ---- search excludes: photos that stay indexed but are left out of lists and searches unless asked for ----
  private searchExcludePrefixes(): string[] {
    return this.rows("SELECT prefix FROM search_excludes ORDER BY prefix").map((r) => r.prefix as string);
  }

  // The conditions that leave out what no list shows unless asked: the photos under the search excludes, and those with no
  // thumbnail unless `tags` (what the list is asked for) has that very tag.
  private unlisted(tags?: string[] | null): { where: string[]; args: SqlStorageValue[] } {
    const out = outside(this.searchExcludePrefixes());
    if (tags?.includes(NO_THUMBNAIL)) return out;
    return {
      where: [...out.where, "photos.id NOT IN (SELECT photo_id FROM photo_tags WHERE tag = ? AND removed = 0)"],
      args: [...out.args, NO_THUMBNAIL],
    };
  }

  searchExcludes(): SearchExcludesResponse {
    const prefixes = this.searchExcludePrefixes();
    const count = (where: string, args: SqlStorageValue[]) =>
      this.rows(`SELECT COUNT(*) AS n FROM photos WHERE ${SHOWN} AND (${where})`, ...args)[0].n as number;
    const range = `path_lower = ? OR (${FOLDER_RANGE})`;
    const args = (p: string): SqlStorageValue[] => [p, ...folderRange(p)];
    return {
      excludes: prefixes.map((path) => ({ path, photos: count(range, args(path)) })),
      photos: prefixes.length ? count(prefixes.map(() => `(${range})`).join(" OR "), prefixes.flatMap(args)) : 0,
    };
  }

  // Replaces the list. Nothing else changes: the photos stay indexed and only the lists leave them out.
  setSearchExcludes(values: unknown[]): SearchExcludesResponse {
    if (values.length > MAX_PREFIXES) throw new Error("invalid: too many prefixes");
    const next = [...new Set(values.map(normalizePrefix))].sort();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM search_excludes");
      for (const p of next) this.sql.exec("INSERT INTO search_excludes (prefix) VALUES (?)", p);
    });
    // What the classifiers suggest leaves these out, so they look again.
    if (this.smart.touch()) void this.arm(0);
    return this.searchExcludes();
  }

  // ---- exclusions ----
  excludePrefixes(): string[] {
    return this.rows("SELECT prefix FROM exclude_prefixes ORDER BY prefix").map((r) => r.prefix as string);
  }

  // Replaces the list. Photos under a new prefix leave the index at once; removing a prefix means the
  // photos under it have to be found again, so the listing starts over (reconciling by id).
  async setExcludePrefixes(values: unknown[]): Promise<string[]> {
    if (values.length > MAX_PREFIXES) throw new Error("invalid: too many prefixes");
    const next = [...new Set(values.map(normalizePrefix))].sort();
    const before = this.excludePrefixes();
    const removed = before.some((p) => !next.includes(p));
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM exclude_prefixes");
      for (const p of next) this.sql.exec("INSERT INTO exclude_prefixes (prefix) VALUES (?)", p);
      // The photos in the bin stay: they leave through the normal path (deleted from Dropbox after the grace).
      for (const p of next.filter((p) => !before.includes(p))) this.dropIndexed(`trashed_at IS NULL AND (path_lower = ? OR (${FOLDER_RANGE}))`, p, ...folderRange(p));
      if (removed) {
        // A new generation too, as after a cursor reset (see `failed`).
        this.setState("cursor", null);
        this.setState("listing_gen", null);
      }
    });
    if (removed) await this.requestSync();
    else await this.wake(); // the thumbnails of what left are deleted by the alarm
    return next;
  }

  // Removes the photos a `WHERE` picks from the index: their faces, thumbnails and rows.
  private dropIndexed(where: string, ...args: SqlStorageValue[]): void {
    this.faces.dropPhotos(where, Date.now(), ...args);
    this.sql.exec(`INSERT OR IGNORE INTO r2_trash SELECT dropbox_id FROM photos WHERE ${where}`, ...args);
    this.sql.exec(`DELETE FROM photos WHERE ${where}`, ...args);
  }

  // ---- the runner (RUNNER.md) ----
  private methods: Record<string, (a: Args) => unknown> = {
    Claim: (a) => {
      this.runnerWork = false; // what a wake pending for a runner without a socket meant, it is now asking about
      return { ...this.work.claim(a), ...this.hints() };
    },
    Release: (a) => this.work.release(a),
    Extend: (a) => this.work.extend(a),
    Finish: async (a) => {
      const r = await this.work.finish(a);
      if (a.kind === "embed" && this.smart.embedded(int(a.photo_id, "photo_id"))) await this.arm(0);
      if (a.kind === "render") {
        this.runnerWork = true; // faces can be claimed now
        if (this.captions.enabled()) await this.wake(); // and a caption can be asked for
      }
      return r;
    },
    Fail: (a) => this.work.fail(a),
    StoreFaces: (a) => this.work.storeFaces(a),
    // The first batch is requeued now and the rest by the alarm; `requeued` counts the first batch.
    RequeueFaces: async (a) => {
      const n = this.work.requeueFaces(str(a.model, "model", 100), this.requeueUnit);
      if (n) this.runnerWork = true;
      if (this.getState("requeue_faces")) await this.wake();
      return { requeued: n };
    },
    OriginalLink: async (a) => {
      const r = await this.originalLink(int(a.photo_id, "photo_id"), true);
      if ("error" in r) throw new RpcError(r.status === 404 ? "not_found" : "unavailable", r.error);
      return { url: r.link };
    },
    PullFaces: (a) => {
      const since = a.since === undefined || a.since === null ? "" : typeof a.since === "string" ? a.since : invalidArg("since");
      const limit = a.limit === undefined ? PULL_DEFAULT : int(a.limit, "limit", 1, PULL_MAX);
      return this.faces.pull(since, limit, a.embeddings !== false);
    },
    PullPeople: (a) => {
      const since = a.since === undefined || a.since === null ? "" : typeof a.since === "string" ? a.since : invalidArg("since");
      const limit = a.limit === undefined ? PULL_PEOPLE_DEFAULT : int(a.limit, "limit", 1, PULL_PEOPLE_MAX);
      return this.faces.pullPeople(since, limit);
    },
    Assign: (a) => this.faces.assign(list(a.assignments, "assignments", MAX_ASSIGNMENTS)),
    Clusters: (a) => this.faces.clusters(list(a.groups, "groups", MAX_GROUPS) as unknown[][]),
    Report: (a) => this.report(a),
    Representatives: (a) => this.faces.setRepresentatives(a),
    SimilarityReplace: (a) => this.merging.replaceSimilarity(a),
    PullDifferent: (a) => {
      const since = a.since === undefined || a.since === null ? "" : typeof a.since === "string" ? a.since : invalidArg("since");
      const limit = a.limit === undefined ? PULL_DIFFERENT_DEFAULT : int(a.limit, "limit", 1, PULL_DIFFERENT_MAX);
      return this.merging.pullDifferent(since, limit);
    },
    ProposeMerges: (a) => this.merging.propose(a, Date.now()),
  };

  // What the runner is told with the answers it already asks for: whether a `reassign` claim would succeed now, and
  // whether automatic merging is on.
  // `source` is the runner source this Worker carries (GET /runner/source), the one a self-updating runner is built from.
  private hints(): { reassign_ready: boolean; auto_merge: boolean; source: string } {
    return { reassign_ready: this.work.reassignReady(), auto_merge: this.merging.enabled(), source: SOURCE_ID };
  }

  // One runner call, from /runner/rpc or the socket: `{result}` or `{error: {code, message}}`.
  async runnerCall(method: unknown, args: unknown): Promise<RpcResponse> {
    try {
      const f = typeof method === "string" && Object.hasOwn(this.methods, method) ? this.methods[method] : null;
      if (!f) throw new RpcError("invalid", `unknown method ${String(method)}`);
      return { result: await f(obj(args ?? {}, "args")) };
    } catch (e) {
      if (e instanceof RpcError) return { error: { code: e.code, message: e.message } };
      const message = e instanceof Error ? e.message : String(e);
      if (message.startsWith("invalid")) return { error: { code: "invalid", message } };
      if (message.startsWith("not found")) return { error: { code: "not_found", message } };
      console.error(e);
      return { error: { code: /constraint/i.test(message) ? "conflict" : "internal", message: "internal error" } };
    } finally {
      this.flushWake();
    }
  }

  private report(a: Args): { reassign_ready: boolean; auto_merge: boolean; source: string } {
    const kinds = list(a.kinds, "kinds", 10).map((k) => str(k, "kinds[]", 20));
    const numbers = (v: unknown, name: string) => Object.fromEntries(Object.entries(obj(v ?? {}, name)).slice(0, 10).map(([k, n]) => [k, typeof n === "number" && Number.isFinite(n) ? n : 0]));
    const models = Object.fromEntries(Object.entries(obj(a.models ?? {}, "models")).slice(0, 10).map(([k, m]) => [k, str(m, `models.${k}`, 100)]));
    const report: RunnerReport = {
      kinds, models, working: numbers(a.working, "working"), rate: numbers(a.rate, "rate"),
      status: a.status === undefined ? "" : typeof a.status === "string" ? a.status.slice(0, 200) : invalidArg("status"),
    };
    // The source it was built from (unknown, never 0 or "", for a build that has none) and whether it updates itself.
    const source = a.source === undefined || a.source === null ? null : sourceId(a.source);
    const failed = a.update_failed === undefined || a.update_failed === null ? null : obj(a.update_failed, "update_failed");
    const failure = failed && { source: sourceId(failed.source), error: str(failed.error, "update_failed.error", 100_000).slice(0, UPDATE_ERROR_MAX), at: Date.now() };
    this.sql.exec(
      "INSERT INTO runner_report (id, report, reported_at) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET report = excluded.report, reported_at = excluded.reported_at",
      JSON.stringify(report), Date.now(),
    );
    this.setState("runner_source", source);
    this.setState("runner_self_update", source !== null && a.self_update === true ? 1 : null);
    if (failure) this.setState("runner_update_failed", JSON.stringify(failure));
    return this.hints();
  }

  // The runner's socket (GET /runner/ws) or the Pi's (GET /wake), authenticated by the Worker, which says which in
  // X-Socket. The tag tells them apart for good: the Pi's socket is never a runner and never answers a call.
  async fetch(request: Request): Promise<Response> {
    const kind = request.headers.get("X-Socket");
    if ((kind !== "runner" && kind !== "waker") || request.headers.get("Upgrade") !== "websocket") {
      return new Response("expected a WebSocket", { status: 426 });
    }
    const { 0: client, 1: server } = new WebSocketPair();
    // A runner back from suspension leaves a dead socket behind; so does a Pi that lost power.
    for (const old of this.ctx.getWebSockets(kind)) old.close(1000, "replaced");
    this.ctx.acceptWebSocket(server, [kind]);
    server.serializeAttachment({ at: Date.now() });
    if (kind === "waker") {
      this.pushWake(); // the current answer, when it is a yes
      this.scheduleWakeCheck();
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  // `{id, method, args}` from the runner, answered `{id, result}` or `{id, error}`.
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (this.ctx.getTags(ws).includes("waker")) return; // the Pi says nothing but `ping`, which is answered without us
    let id: unknown;
    let reply: RpcResponse;
    try {
      const frame = JSON.parse(typeof message === "string" ? message : new TextDecoder().decode(message));
      id = frame?.id;
      if (!frame || typeof frame.method !== "string" || typeof id !== "number") throw new Error();
      if (frame.args != null && (typeof frame.args !== "object" || Array.isArray(frame.args))) throw new Error();
      reply = await this.runnerCall(frame.method, frame.args);
    } catch {
      reply = { error: { code: "invalid", message: "expected {id, method, args}" } };
    }
    try {
      ws.send(JSON.stringify({ ...(typeof id === "number" && { id }), ...reply }));
    } catch {
      // The runner went away before the answer; it asks again when it is back.
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const runner = this.ctx.getTags(ws).includes("runner");
    try {
      ws.close(1000, "closing");
    } catch {
      // Already closed.
    }
    if (runner) {
      // The runner is gone, and the Pi may need to bring its machine back.
      this.pushWake();
      this.scheduleWakeCheck();
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws);
  }

  // When a socket last gave a sign of life: its opening or its latest ping. A suspended machine does not close its
  // socket, so how long ago this was, not whether the socket exists, says whether the other end is there.
  private heardAt(ws: WebSocket): number {
    return Math.max(ws.deserializeAttachment()?.at ?? 0, this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0);
  }

  private lastSocket(): number | null {
    let best: number | null = null;
    for (const ws of this.ctx.getWebSockets("runner")) {
      if (ws.readyState !== 1) continue;
      const at = this.heardAt(ws);
      if (best === null || at > best) best = at;
    }
    return best;
  }

  // Whether the runner is there: a socket heard from within LIVE (three of its 15 s pings), a held /runner/wait, or a
  // report within FRESH seconds.
  private online(reportedAt: number): boolean {
    const socket = this.lastSocket();
    return this.waiters.size > 0 || (socket !== null && Date.now() - socket <= LIVE) || (reportedAt > 0 && Date.now() - reportedAt <= FRESH * 1000);
  }

  private runnerStatus(): RunnerStatus {
    const r = this.rows("SELECT report, reported_at FROM runner_report")[0];
    const reportedAt = r ? (r.reported_at as number) : 0;
    const seen = Math.max(this.lastSocket() ?? 0, reportedAt);
    return {
      online: this.online(reportedAt),
      seenAt: seen || null,
      report: r ? (JSON.parse(r.report as string) as RunnerReport) : null,
      source: this.getState("runner_source"),
      wantedSource: SOURCE_ID,
      selfUpdate: this.getState("runner_self_update") !== null,
      updateFailed: this.updateFailure(),
    };
  }

  private updateFailure(): { source: string; error: string; at: number } | null {
    const f = this.getState("runner_update_failed");
    return f === null ? null : JSON.parse(f);
  }

  // Whether the runner that last reported builds itself from the Worker's source (RUNNER.md, "Updating itself") and
  // is on another one, that has not failed there already: a new deploy has a new id and so tries again. A runner that
  // never reported an id is not out of date.
  private outOfDate(): boolean {
    const own = this.getState("runner_source");
    return own !== null && own !== SOURCE_ID && this.getState("runner_self_update") !== null && this.updateFailure()?.source !== SOURCE_ID;
  }

  // Tells a connected runner which source is wanted now (a Claim or Report also carries it). The runner compares: what
  // it last reported is not asked, since an idle one may have reported nothing to this build.
  private pushSource(): void {
    for (const ws of this.ctx.getWebSockets("runner")) {
      try {
        ws.send(JSON.stringify({ source: SOURCE_ID }));
      } catch {
        // Closing.
      }
    }
  }

  // Tells the runner's socket there may be work. Pings never wake the object; this is the only way work reaches the runner
  // without it asking.
  private nudgeRunner(): void {
    this.runnerWork = true;
    this.flushWake();
    this.pushWake();
    this.scheduleWakeCheck();
  }

  // Whether the Pi should wake the runner's machine: the runner is not there and there is work it could claim now
  // (what `Work.claim` would hand out; work that is only due later does not count until it is).
  private wakeWanted(): { wake: boolean; reason: string } {
    const reported = this.rows("SELECT reported_at FROM runner_report")[0];
    if (this.online(reported ? (reported.reported_at as number) : 0)) return { wake: false, reason: "the runner is online" };
    const work = this.work.readyWork();
    if (work) return { wake: true, reason: work };
    return this.outOfDate() ? { wake: true, reason: "the runner is out of date" } : { wake: false, reason: "nothing for the runner to do" };
  }

  // The Pi's sockets that are really there (heard from within LIVE; its own pings are every 15 s).
  private wakers(): WebSocket[] {
    return this.ctx.getWebSockets("waker").filter((ws) => ws.readyState === 1 && Date.now() - this.heardAt(ws) <= LIVE);
  }

  // Tells the Pi's socket to wake the machine when `wakeWanted` says yes. It may say it again: the Pi sends a packet at
  // most once a minute. Nothing is read when no Pi is connected.
  private pushWake(): void {
    const wakers = this.wakers();
    if (wakers.length === 0) return;
    try {
      const w = this.wakeWanted();
      if (!w.wake) return;
      for (const ws of wakers) ws.send(JSON.stringify(w));
    } catch (e) {
      console.error("push wake", e);
    }
  }

  // When the alarm must look at the wake again: while a Pi is connected and work could be claimed, in a minute (the
  // runner may have vanished without closing its socket, or the packet been lost); while work is only due later, then.
  // Null when no Pi is connected or nothing is waiting, so an idle library has no alarm of this kind.
  private wakeCheckAt(): number | null {
    if (this.wakers().length === 0) return null;
    return this.work.readyWork() || this.outOfDate() ? Date.now() + WAKE_RECHECK : this.work.nextDueAt();
  }

  // Outside the alarm: makes sure an alarm is armed for the look, never later than one that is.
  private scheduleWakeCheck(): void {
    const at = this.wakeCheckAt();
    if (at === null) return;
    void this.ctx.storage.getAlarm().then(async (armed) => {
      if (armed !== null && armed <= at) return;
      this.setState("look_at", at);
      await this.ctx.storage.setAlarm(at);
    }).catch((e) => console.error("arm wake check", e));
  }

  private wakerStatus(): WakerStatus {
    const w = this.wakeWanted();
    return { connected: this.wakers().length > 0, wanted: w.wake, reason: w.reason };
  }

  // GET /wake without an upgrade: the answer once.
  wakeAnswer(): { wake: boolean; reason: string } {
    return this.wakeWanted();
  }

  // The wake stays pending until someone hears it: a socket, a held wait, or (by Claim) the runner asking.
  private flushWake(): void {
    if (!this.runnerWork) return;
    let heard = false;
    for (const ws of this.ctx.getWebSockets("runner")) {
      try {
        ws.send('{"wake":true}');
        heard = true;
      } catch {
        // Closing.
      }
    }
    for (const wake of [...this.waiters]) {
      wake(true);
      heard = true;
    }
    if (heard) this.runnerWork = false;
  }

  // GET /runner/wait: answers at once if work is pending, else when some arrives or after `waitMs`.
  waitForWork(): Promise<{ wake: boolean }> {
    if (this.runnerWork) return Promise.resolve({ wake: true });
    return new Promise((resolve) => {
      const done = (wake: boolean) => {
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve({ wake });
      };
      const timer = setTimeout(() => done(false), this.waitMs);
      this.waiters.add(done);
    });
  }

  // For the Worker's upload routes: the version a rendered thumbnail must carry, and whether a face wants a crop.
  renderTarget(dropboxId: string): string | null {
    return this.work.renderTarget(dropboxId);
  }

  faceLive(id: number): boolean {
    return this.work.faceLive(id);
  }

  // ---- people ----
  // With a filter, only the people with a face on the photos it keeps, counted on those photos.
  // Unless `showExcluded`, the photos under the search excludes do not count, so that too makes it a filtered list.
  listPeople(includeHidden: boolean, filter: PhotoFilter | null, showExcluded: boolean): PeopleResponse {
    if (!filter && !showExcluded && this.searchExcludePrefixes().length) filter = {};
    const f = filter && this.photoFilter({ ...filter, excluded: showExcluded });
    if (filter && !f) return { people: [], truncated: false };
    return this.faces.people(includeHidden, PEOPLE_UNNAMED, f?.photos ?? null);
  }

  person(id: number): PersonSummary | null {
    return this.faces.person(id);
  }

  patchPerson(id: number, name: unknown, hidden: unknown, coverFaceId: unknown): PersonSummary {
    const person = this.faces.patchPerson(id, name, hidden, coverFaceId, Date.now());
    this.nudgeRunner();
    return person;
  }

  personPictures(id: number): PersonPictures | null {
    return this.faces.pictures(id);
  }

  mergePeople(target: number, from: number[], userId: string): MergeResult {
    const merged = this.faces.merge(target, from, Date.now(), { userId });
    this.nudgeRunner();
    return merged;
  }

  mixedPeople(): MixedPerson[] {
    return this.faces.mixedPeople();
  }

  rebuildPerson(id: number, userId: string): RebuildResult {
    const r = this.faces.rebuild(id, Date.now(), userId);
    this.nudgeRunner();
    return r;
  }

  rebuildPeople(ids: unknown, userId: string): BulkRebuildResult {
    if (!Array.isArray(ids) || !ids.length || ids.length > MAX_REBUILD || ids.some((i) => !Number.isInteger(i) || i < 1)) throw new Error(`invalid ids: 1 to ${MAX_REBUILD} person ids`);
    const r = this.faces.rebuildMany(ids as number[], Date.now(), userId);
    this.nudgeRunner();
    return r;
  }

  // ---- similar people, merge suggestions, automatic merges (editors) ----
  similarPeople(id: number, limit: number): SimilarPerson[] {
    return this.merging.similar(id, limit);
  }

  mergeSuggestions(cursor: string | null, limit: number): { suggestions: MergeSuggestion[]; nextCursor: string | null } {
    return this.merging.suggestions(cursor, limit);
  }

  markDifferent(id: number, other: unknown, userId: string): void {
    if (!Number.isInteger(other) || (other as number) < 1) throw new Error("invalid other: a person id");
    this.merging.markDifferent(id, other as number, userId, Date.now());
  }

  changes(): { enabled: boolean; changes: Change[] } {
    return { enabled: this.merging.enabled(), changes: this.merging.recentChanges() };
  }

  setAutoMerge(enabled: unknown): boolean {
    return this.merging.setEnabled(enabled);
  }

  undoChange(id: number, userId: string): PersonSummary {
    const person = this.merging.undo(id, userId, Date.now());
    this.nudgeRunner();
    return person;
  }

  correctFaces(body: Record<string, unknown>): FaceCorrectionResult {
    const faceIds = Array.isArray(body.ids) ? body.ids : [];
    if (!faceIds.length || faceIds.length > MAX_CORRECTION || faceIds.some((i) => !Number.isInteger(i) || i < 1)) throw new Error(`invalid ids: 1 to ${MAX_CORRECTION} face ids`);
    const modes = ["personId", "newPerson", "reject"].filter((k) => body[k] !== undefined);
    if (modes.length !== 1) throw new Error("invalid: give exactly one of personId, newPerson, reject");
    const change: { personId?: number; newPerson?: string; reject?: boolean } = {};
    if (body.personId !== undefined) {
      if (!Number.isInteger(body.personId) || (body.personId as number) < 1) throw new Error("invalid personId");
      change.personId = body.personId as number;
    } else if (body.newPerson !== undefined) {
      const name = typeof body.newPerson === "string" ? oneLine(body.newPerson) : "";
      if (!name || name.length > 100) throw new Error("invalid newPerson: a name of 1 to 100 characters");
      change.newPerson = name;
    } else if (body.reject === true) change.reject = true;
    else throw new Error("invalid reject");
    const r = this.faces.correct(faceIds as number[], change, Date.now());
    if (r.changed) this.nudgeRunner();
    return { changed: r.changed, person: r.personId === null ? null : this.faces.person(r.personId) };
  }

  // The Worker says which build it is. A newer one than this object runs resets the object (see build.ts); the
  // alarm, which is in storage, is retried by the new instance.
  // An object that is not replaced is already new: it arms the look at the wake and tells a runner out of date.
  checkBuild(caller: string): void {
    checkBuild(caller, (reason) => this.ctx.abort(reason));
    this.pushSource();
    this.scheduleWakeCheck();
  }

  // ---- reading ----
  status(): Status {
    const counts = { thumbs: {}, meta: {}, faces: {}, embed: {} } as Record<string, Partial<Record<WorkState, number>>>;
    let photos = 0;
    let renderFailed = 0;
    for (const r of this.rows(
      `SELECT thumb_state, meta_state, face_state, render_state, embed_state, kind, COUNT(*) AS n FROM photos WHERE ${SHOWN} GROUP BY 1, 2, 3, 4, 5, 6`,
    )) {
      const n = r.n as number;
      photos += n;
      if (r.render_state === "failed") renderFailed += n;
      for (const [key, col] of [["thumbs", "thumb_state"], ["meta", "meta_state"], ["faces", "face_state"], ["embed", "embed_state"]] as const) {
        if ((key === "faces" || key === "embed") && r.kind !== "photo") continue; // videos have no faces or embedding to wait for
        const s = r[col] as WorkState;
        counts[key][s] = (counts[key][s] ?? 0) + n;
      }
    }
    const dates: Record<string, number> = {};
    for (const r of this.rows(`SELECT taken_source, COUNT(*) AS n FROM photos WHERE ${SHOWN} GROUP BY 1`)) dates[(r.taken_source as string | null) ?? "unknown"] = r.n as number;
    const last = this.getState("last_sync_at");
    return {
      build: BUILD_ID,
      linked: this.getState("refresh_token") !== null,
      crawling: this.getState("listing_gen") !== null,
      photos,
      deleted: this.rows("SELECT COUNT(*) AS n FROM photos WHERE deleted_at IS NOT NULL")[0].n as number,
      trash: { pending: this.pendingTrash(), canDelete: this.canDelete(), error: this.trashError() },
      thumbs: counts.thumbs,
      noThumbnail: this.rows(`SELECT COUNT(*) AS n FROM photo_tags t JOIN photos ON photos.id = t.photo_id WHERE t.tag = ? AND t.removed = 0 AND ${SHOWN}`, NO_THUMBNAIL)[0].n as number,
      smart: this.smart.list(),
      embed: counts.embed,
      meta: counts.meta,
      dates,
      dateOrder: this.dateOrder(),
      faces: counts.faces,
      lastSyncAt: last === null ? null : Number(last),
      lastError: this.getState("last_error"),
      runner: this.runnerStatus(),
      waker: this.wakerStatus(),
      queues: this.work.depths({
        render: renderFailed, faces: counts.faces.failed ?? 0, embed: counts.embed.failed ?? 0,
        video: this.rows(`SELECT COUNT(*) AS n FROM photos WHERE ${SHOWN} AND video_state = 'failed'`)[0].n as number,
        locate: this.rows(`SELECT COUNT(*) AS n FROM photos WHERE ${SHOWN} AND locate_state = 'failed'`)[0].n as number,
      }),
      people: this.faces.stats(),
      captions: this.captions.status(),
      rates: { thumbs: this.rate("thumb"), meta: this.rate("meta") },
      failed: this.rows(
        `SELECT id, path_display, thumb_state, meta_state, render_state, video_state, locate_state, face_state, embed_state, caption_state, error, meta_error, render_error, video_error, locate_error, face_error, embed_error, caption_error FROM photos
         WHERE deleted_at IS NULL AND trashed_at IS NULL AND (thumb_state = 'failed' OR meta_state = 'failed' OR render_state = 'failed' OR video_state = 'failed' OR locate_state = 'failed' OR face_state = 'failed' OR embed_state = 'failed' OR caption_state = 'failed')
         ORDER BY id LIMIT ?`,
        FAILED_LISTED,
      ).flatMap((r) => [
        ...(r.thumb_state === "failed" ? [{ id: r.id as number, path: r.path_display as string, stage: "thumbnail" as const, error: (r.error as string | null) ?? "failed" }] : []),
        ...(r.meta_state === "failed" ? [{ id: r.id as number, path: r.path_display as string, stage: "metadata" as const, error: (r.meta_error as string | null) ?? "failed" }] : []),
        ...(r.render_state === "failed" ? [{ id: r.id as number, path: r.path_display as string, stage: "render" as const, error: (r.render_error as string | null) ?? "failed" }] : []),
        ...(r.video_state === "failed" ? [{ id: r.id as number, path: r.path_display as string, stage: "video" as const, error: (r.video_error as string | null) ?? "failed" }] : []),
        ...(r.locate_state === "failed" ? [{ id: r.id as number, path: r.path_display as string, stage: "locate" as const, error: (r.locate_error as string | null) ?? "failed" }] : []),
        ...(r.face_state === "failed" ? [{ id: r.id as number, path: r.path_display as string, stage: "faces" as const, error: (r.face_error as string | null) ?? "failed" }] : []),
        ...(r.embed_state === "failed" ? [{ id: r.id as number, path: r.path_display as string, stage: "embed" as const, error: (r.embed_error as string | null) ?? "failed" }] : []),
        ...(r.caption_state === "failed" ? [{ id: r.id as number, path: r.path_display as string, stage: "captions" as const, error: (r.caption_error as string | null) ?? "failed" }] : []),
      ]).slice(0, FAILED_LISTED),
    };
  }

  // Failed thumbnails and metadata go back to pending, and the work starts again. Returns how many photos.
  async retryFailed(): Promise<number> {
    this.sql.exec(
      `UPDATE photos SET
         thumb_state = CASE WHEN thumb_state = 'failed' THEN 'pending' ELSE thumb_state END,
         error = CASE WHEN thumb_state = 'failed' THEN NULL ELSE error END,
         meta_error = CASE WHEN meta_state = 'failed' THEN NULL ELSE meta_error END,
         meta_tries = CASE WHEN meta_state = 'failed' THEN 0 ELSE meta_tries END,
         meta_after = CASE WHEN meta_state = 'failed' THEN 0 ELSE meta_after END,
         meta_state = CASE WHEN meta_state = 'failed' THEN 'pending' ELSE meta_state END,
         render_error = CASE WHEN render_state = 'failed' THEN NULL ELSE render_error END,
         render_tries = CASE WHEN render_state = 'failed' THEN 0 ELSE render_tries END,
         render_after = CASE WHEN render_state = 'failed' THEN 0 ELSE render_after END,
         render_state = CASE WHEN render_state = 'failed' THEN 'pending' ELSE render_state END,
         video_error = CASE WHEN video_state = 'failed' THEN NULL ELSE video_error END,
         video_tries = CASE WHEN video_state = 'failed' THEN 0 ELSE video_tries END,
         video_after = CASE WHEN video_state = 'failed' THEN 0 ELSE video_after END,
         video_state = CASE WHEN video_state = 'failed' THEN 'pending' ELSE video_state END,
         locate_error = CASE WHEN locate_state = 'failed' THEN NULL ELSE locate_error END,
         locate_tries = CASE WHEN locate_state = 'failed' THEN 0 ELSE locate_tries END,
         locate_after = CASE WHEN locate_state = 'failed' THEN 0 ELSE locate_after END,
         locate_state = CASE WHEN locate_state = 'failed' THEN 'pending' ELSE locate_state END,
         face_error = CASE WHEN face_state = 'failed' THEN NULL ELSE face_error END,
         face_tries = CASE WHEN face_state = 'failed' THEN 0 ELSE face_tries END,
         face_after = CASE WHEN face_state = 'failed' THEN 0 ELSE face_after END,
         face_state = CASE WHEN face_state = 'failed' THEN 'pending' ELSE face_state END,
         embed_error = CASE WHEN embed_state = 'failed' THEN NULL ELSE embed_error END,
         embed_tries = CASE WHEN embed_state = 'failed' THEN 0 ELSE embed_tries END,
         embed_after = CASE WHEN embed_state = 'failed' THEN 0 ELSE embed_after END,
         embed_state = CASE WHEN embed_state = 'failed' THEN 'pending' ELSE embed_state END,
         caption_error = CASE WHEN caption_state = 'failed' THEN NULL ELSE caption_error END,
         caption_tries = CASE WHEN caption_state = 'failed' THEN 0 ELSE caption_tries END,
         caption_after = CASE WHEN caption_state = 'failed' THEN 0 ELSE caption_after END,
         caption_state = CASE WHEN caption_state = 'failed' THEN 'pending' ELSE caption_state END
       WHERE deleted_at IS NULL AND (thumb_state = 'failed' OR meta_state = 'failed' OR render_state = 'failed' OR video_state = 'failed' OR locate_state = 'failed' OR face_state = 'failed' OR embed_state = 'failed' OR caption_state = 'failed')`,
    );
    const changed = this.rows("SELECT changes() AS n")[0].n as number;
    if (changed) this.nudgeRunner();
    this.setState("work_failures", null);
    this.releaseWork();
    this.setState("caption_next_at", null);
    if (this.getState("refresh_token") || this.captions.enabled()) await this.wake();
    return changed;
  }

  // What every list of photos keeps: the conditions on `photos` (written for a query that may also join `faces`) with
  // their arguments, and the sort key, from one filter. Null when the text asked for has no word to look for, so
  // nothing can match. `from` (inclusive) and `to` (exclusive) bound what the sort is on; each is a date or a UTC time
  // as ISO 8601. `sort` is "taken" (the default: taken_at, else server_modified), "added" (server_modified, when it
  // came to Dropbox) or one source of the date (see DATE_SOURCES), listing only the photos that have it.
  // `people` (person ids) keeps the photos with every one of them in it (`mode` "all") or any (`mode` "any").
  // `person` keeps the photos with that person in them, whatever `people` and `mode` say.
  // `q` keeps the photos whose caption, tags, folders or file name hold all its words (the last one may be a prefix);
  // `in` limits that to one of them. `tags` keeps the photos that have every one of those exact tags.
  // `album` keeps the album's photos: those its stored filter matches (its dates bound the best date, whatever `sort` is) or
  // that were added by hand (tag `album_<id>`), without those hidden by hand (`suppress_<id>`), and then the other conditions.
  // The photos under the search excludes and those with no thumbnail are left out of what the filter matches unless it, or
  // the request, asks for them; one added by hand is shown whatever it is. `order` is "asc" for oldest first, and `asc` in the answer says so.
  private photoFilter(opts: PhotoFilter): { photos: PhotoCondition; key: string; asc: boolean } | null {
    if (opts.album !== undefined && opts.album !== null) {
      if (!Number.isInteger(opts.album) || opts.album < 1) throw new Error("invalid album");
      const a = this.rows("SELECT filter FROM albums WHERE id = ?", opts.album)[0];
      if (!a) return null;
      const rest = this.photoFilter({ ...opts, album: null, excluded: true });
      if (!rest) return null;
      const tagged = "photos.id IN (SELECT photo_id FROM photo_tags WHERE tag = ? AND removed = 0)";
      const simple = a.filter === simpleFilter(opts.album);
      // A simple album is its hand-added photos. Any other is what its filter matches (under the search excludes unless it,
      // or the request, asks for them) or what was added by hand (wherever it is), less what was hidden by hand.
      let any = tagged;
      const args: SqlStorageValue[] = [...rest.photos.args, albumTag(opts.album)];
      if (!simple) {
        const stored = filterConditions(new URLSearchParams(a.filter as string));
        const inner = this.photoFilter({ ...stored, excluded: true });
        if (inner) {
          const out = opts.excluded || stored.excluded ? { where: [], args: [] } : this.unlisted([...(opts.tags ?? []), ...(stored.tags ?? [])]);
          any = `(${tagged} OR (${[inner.photos.where, ...out.where].join(" AND ")}))`;
          args.push(...inner.photos.args, ...out.args);
        }
      }
      let where = `${rest.photos.where} AND ${any}`;
      if (!simple) {
        where += ` AND NOT ${tagged}`;
        args.push(suppressTag(opts.album));
      }
      return { ...rest, photos: { where, args } };
    }
    if (opts.order && opts.order !== "asc" && opts.order !== "desc") throw new Error("invalid order");
    const sort = opts.sort || "taken";
    // The column comes from a fixed table, never from the request.
    const source = sort !== "modified" && Object.hasOwn(DATE_COLUMN, sort) ? DATE_COLUMN[sort] : null;
    if (sort !== "taken" && sort !== "added" && !source) throw new Error("invalid sort");
    const key = sort === "taken" ? SORT_AT : (source ?? "server_modified");
    const where = ["photos.deleted_at IS NULL", "photos.trashed_at IS NULL"];
    if (source) where.push(`${source} IS NOT NULL`);
    const args: SqlStorageValue[] = [];
    if (opts.in && !(TEXT_COLUMNS as readonly string[]).includes(opts.in)) throw new Error("invalid in");
    if (opts.q) {
      const match = ftsQuery(opts.q, opts.in || undefined);
      if (match === null) return null;
      where.push("photos.id IN (SELECT rowid FROM photo_text WHERE photo_text MATCH ?)");
      args.push(match);
    }
    if (opts.people?.length) {
      const mode = opts.mode ?? "all";
      if (mode !== "all" && mode !== "any") throw new Error("invalid mode");
      const people = [...new Set(opts.people)];
      if (people.length > 10 || people.some((p) => !Number.isInteger(p) || p < 1)) throw new Error("invalid people");
      const c = FaceStore.searchCondition(people, mode);
      where.push(c.sql);
      args.push(...c.args);
    }
    if (opts.person !== undefined && opts.person !== null) {
      if (!Number.isInteger(opts.person) || opts.person < 1) throw new Error("invalid person");
      where.push("photos.id IN (SELECT photo_id FROM faces WHERE gone = 0 AND person_id = ?)");
      args.push(opts.person);
    }
    for (const [name, op, value] of [["from", ">=", opts.from], ["to", "<", opts.to]] as const) {
      if (!value) continue;
      if (!/^\d{4}-\d\d-\d\d(T\d\d:\d\d(:\d\d)?Z?)?$/.test(value)) throw new Error(`invalid ${name}`);
      where.push(`${key} ${op} ?`);
      args.push(value);
    }
    if (opts.smart && opts.smart.length > TAG_FILTER_MAX) throw new Error("invalid smart");
    for (const { id, view } of opts.smart ?? []) {
      if (!Number.isInteger(id) || id < 1) throw new Error("invalid smart");
      if (!this.smart.exists(id)) return null;
      if (view === "suggested") {
        where.push("photos.id IN (SELECT photo_id FROM smart_scores WHERE smart_id = ?)", unmarked(id));
        args.push(id);
      } else if (view === "likely") {
        // The yes marks and the scores are each read once, from their indexes, into one set. A score may be older than
        // a "no", so those are taken out.
        where.push(
          "photos.id IN (SELECT photo_id FROM photo_tags WHERE tag = ? AND removed = 0 UNION ALL SELECT photo_id FROM smart_scores WHERE smart_id = ?)",
          "photos.id NOT IN (SELECT photo_id FROM photo_tags WHERE tag = ? AND removed = 0)",
        );
        args.push(smartYesTag(id), id, smartNoTag(id));
      } else {
        where.push("photos.id IN (SELECT photo_id FROM photo_tags WHERE tag = ? AND removed = 0)");
        args.push(view === "yes" ? smartYesTag(id) : smartNoTag(id));
      }
    }
    if (opts.tags?.length) {
      const tags = [...new Set(opts.tags)];
      if (tags.length > TAG_FILTER_MAX || tags.some((t) => typeof t !== "string" || !t || t.length > TAG_MAX)) throw new Error("invalid tags");
      for (const t of tags) {
        where.push("photos.id IN (SELECT photo_id FROM photo_tags WHERE tag = ? AND removed = 0)");
        args.push(t);
      }
    }
    if (opts.box) {
      const [west, south, east, north] = opts.box;
      if (opts.box.length !== 4 || !opts.box.every(Number.isFinite) || south < -90 || north > 90 || south > north || [west, east].some((v) => v < -180 || v > 180)) throw new Error("invalid box");
      // `lat IS NOT NULL` is what lets SQLite use photos_place.
      where.push("photos.lat IS NOT NULL AND photos.lat BETWEEN ? AND ?", west <= east ? "photos.lon BETWEEN ? AND ?" : "(photos.lon >= ? OR photos.lon <= ?)");
      args.push(south, north, west, east);
    }
    if (opts.prefixes?.length) {
      const paths = opts.prefixes.map(normalizePrefix);
      where.push(`(${paths.map(() => `(path_lower = ? OR (${FOLDER_RANGE}))`).join(" OR ")})`);
      for (const p of paths) args.push(p, ...folderRange(p));
    }
    if (!opts.excluded) {
      const out = this.unlisted(opts.tags);
      where.push(...out.where);
      args.push(...out.args);
    }
    return { photos: { where: where.join(" AND "), args }, key, asc: opts.order === "asc" };
  }

  // The plain timeline: newest first (or oldest, see `order`) by the sort key, then id, in keyset pages. A smart tag's
  // suggestions are by score instead, the highest first, and their cursor holds the score.
  listPhotos(opts: PhotoFilter & { cursor: string | null; limit: number }): PhotosResponse {
    const f = this.photoFilter(opts);
    if (!f) return { photos: [], nextCursor: null };
    const { key, asc } = f;
    // Past the cursor: later in the order, which is smaller going down and larger going up. Either way it reads the
    // photos_* index of the key backwards or forwards.
    const suggested = ranking(opts.smart);
    const by = suggested === null ? key : "s.score";
    const from = suggested === null ? "photos" : "smart_scores s CROSS JOIN photos ON photos.id = s.photo_id";
    // The id of the row read, so that the index of the order serves the tie too.
    const tie = suggested === null ? "photos.id" : "s.photo_id";
    const [after, dir] = asc && suggested === null ? [">", "ASC"] : ["<", "DESC"];
    let where = f.photos.where;
    const args = [...f.photos.args];
    if (suggested !== null) {
      where += " AND s.smart_id = ?";
      args.push(suggested);
    }
    if (opts.cursor) {
      const m = /^(.+)~(\d+)$/.exec(opts.cursor);
      if (!m) throw new Error("invalid cursor");
      where += ` AND (${by} ${after} ? OR (${by} = ? AND ${tie} ${after} ?))`;
      const value = suggested === null ? m[1] : Number(m[1]);
      args.push(value, value, Number(m[2]));
    }
    const rows = this.rows(
      `SELECT photos.*, ${key} AS sort_at, ${by} AS ranked FROM ${from} WHERE ${where} ORDER BY ${by} ${dir}, ${tie} ${dir} LIMIT ?`,
      ...args, opts.limit + 1,
    );
    const photos = rows.slice(0, opts.limit).map(toPhoto);
    const last = rows[photos.length - 1];
    this.markSuggested(photos, [...(opts.smart ?? []), ...this.albumSmart(opts.album)]);
    return { photos, nextCursor: rows.length > opts.limit && last ? `${last.ranked}~${last.id}` : null };
  }

  // The smart tags' views in an album's stored filter.
  private albumSmart(album: number | null | undefined): NonNullable<PhotoFilter["smart"]> {
    const stored = album == null ? undefined : (this.rows("SELECT filter FROM albums WHERE id = ?", album)[0]?.filter as string | undefined);
    return stored === undefined ? [] : (filterConditions(new URLSearchParams(stored)).smart ?? []);
  }

  // Says of each photo of a page for which of the smart tags, filtered to their suggestions (with or without the yes
  // answers), it is a suggestion: scored for it and not answered either way. (A photo added to an album by hand may be
  // neither a suggestion nor a yes, and is not said to be one.)
  private markSuggested(photos: PhotoRow[], smart: NonNullable<PhotoFilter["smart"]>): void {
    const asked = [...new Set(smart.filter((s) => s.view === "likely" || s.view === "suggested").map((s) => s.id))];
    if (!asked.length || !photos.length) return;
    const ids = JSON.stringify(photos.map((p) => p.id));
    const key = (smartId: number, photo: number) => `${smartId} ${photo}`;
    const scored = new Set(
      this.rows("SELECT smart_id, photo_id FROM smart_scores WHERE photo_id IN (SELECT value FROM json_each(?))", ids)
        .map((r) => key(r.smart_id as number, r.photo_id as number)),
    );
    // (`+tag` reads each photo's own tags, rather than every photo marked under those.)
    const marked = new Set(
      this.rows(
        "SELECT photo_id, tag FROM photo_tags WHERE photo_id IN (SELECT value FROM json_each(?)) AND removed = 0 AND +tag IN (SELECT value FROM json_each(?))",
        ids, JSON.stringify(asked.flatMap((id) => [smartYesTag(id), smartNoTag(id)])),
      ).map((r) => key(smartTagId(r.tag as string)!, r.photo_id as number)),
    );
    for (const p of photos) {
      const only = asked.filter((id) => scored.has(key(id, p.id)) && !marked.has(key(id, p.id)));
      if (only.length) p.suggestedFor = only;
    }
  }

  // The photos the filter keeps that have a position, in the grid of a zoom level (squares of 360 / 2^(zoom+2) degrees,
  // about four across a 256px tile): per square how many, their mean position and the newest as its picture. The fullest
  // MAP_CELLS squares are listed. Latitude and longitude are shifted to be positive so that truncating is flooring.
  map(opts: PhotoFilter, zoom: number): MapResponse {
    if (!Number.isInteger(zoom) || zoom < 0 || zoom > 22) throw new Error("invalid zoom");
    const f = this.photoFilter(opts);
    if (!f) return { cells: [], total: 0, truncated: false, bounds: null };
    const where = `${f.photos.where} AND photos.lat IS NOT NULL AND photos.lon IS NOT NULL`;
    const size = 360 / 2 ** (zoom + 2);
    const rows = this.rows(
      `SELECT * FROM (
         SELECT photos.id, dropbox_id, content_hash, rev,
           ROW_NUMBER() OVER w AS rank, COUNT(*) OVER g AS n, AVG(lat) OVER g AS lat, AVG(lon) OVER g AS lon
         FROM photos WHERE ${where}
         WINDOW g AS (PARTITION BY CAST((lat + 90) / ? AS INTEGER), CAST((lon + 180) / ? AS INTEGER)),
                w AS (PARTITION BY CAST((lat + 90) / ? AS INTEGER), CAST((lon + 180) / ? AS INTEGER) ORDER BY ${f.key} DESC, photos.id DESC)
       ) WHERE rank = 1 ORDER BY n DESC, id LIMIT ?`,
      ...f.photos.args, size, size, size, size, MAP_CELLS + 1,
    );
    const t = this.rows(`SELECT COUNT(*) AS n, MIN(lat) AS s, MIN(lon) AS w, MAX(lat) AS no, MAX(lon) AS e FROM photos WHERE ${where}`, ...f.photos.args)[0];
    const total = t.n as number;
    return {
      cells: rows.slice(0, MAP_CELLS).map((r): MapCell => ({
        lat: r.lat as number, lon: r.lon as number, count: r.n as number, photoId: r.id as number,
        dropboxId: r.dropbox_id as string, thumbVersion: thumbVersion(r.content_hash, r.rev),
      })),
      total, truncated: rows.length > MAP_CELLS,
      bounds: opts.box || !total ? null : [t.w as number, t.s as number, t.e as number, t.no as number],
    };
  }

  // The faces on the photos the filter keeps, in the photos' order (as listPhotos gives it), then by face id (up either way): only
  // `person`'s faces when given, else only those of `people` (any of them), else every face. The cursor is
  // "<sort key>~<photo>~<face>". Each photo of the page comes once.
  faceBoxes(photoIds: number[]): FaceBoxes {
    return this.faces.boxes(photoIds);
  }

  listFaces(opts: PhotoFilter & { cursor: string | null; limit: number }): FacesResponse {
    const f = this.photoFilter(opts);
    if (!f) return { faces: [], photos: [], nextCursor: null };
    const { key, asc } = f;
    const [after, dir] = asc ? [">", "ASC"] : ["<", "DESC"];
    let where = `${f.photos.where} AND f.gone = 0`;
    const args = [...f.photos.args];
    if (opts.person !== undefined && opts.person !== null) {
      where += " AND f.person_id = ?";
      args.push(opts.person);
    } else if (opts.people?.length) {
      where += " AND f.person_id IN (SELECT value FROM json_each(?))";
      args.push(JSON.stringify(opts.people));
    }
    if (opts.cursor) {
      const m = /^(.+)~(\d+)~(\d+)$/.exec(opts.cursor);
      if (!m) throw new Error("invalid cursor");
      where += ` AND (${key} ${after} ? OR (${key} = ? AND (photos.id ${after} ? OR (photos.id = ? AND f.id > ?))))`;
      args.push(m[1], m[1], Number(m[2]), Number(m[2]), Number(m[3]));
    }
    const rows = this.rows(
      `SELECT photos.*, ${key} AS sort_at, f.id AS face_id, f.person_id AS face_person, f.assigned_by AS face_by, f.assign_score AS face_score
       FROM photos CROSS JOIN faces f ON f.photo_id = photos.id WHERE ${where} ORDER BY ${key} ${dir}, photos.id ${dir}, f.id LIMIT ?`,
      ...args, opts.limit + 1,
    );
    const page = rows.slice(0, opts.limit);
    const last = page[page.length - 1];
    const photos = new Map<number, PhotoRow>();
    for (const r of page) if (!photos.has(r.id as number)) photos.set(r.id as number, toPhoto(r));
    return {
      faces: page.map((r): PersonFace => ({
        id: r.face_id as number, photoId: r.id as number, personId: (r.face_person as number | null) ?? null,
        assignedBy: (r.face_by as PersonFace["assignedBy"]) ?? null, score: (r.face_score as number | null) ?? null,
      })),
      photos: [...photos.values()],
      nextCursor: rows.length > opts.limit && last ? `${last.sort_at}~${last.id}~${last.face_id}` : null,
    };
  }

  // Whether `folders(path, false)` lists any folder, without counting them.
  private hasFolders(path: string): boolean {
    const out = this.unlisted();
    const [lo, hi] = folderRange(path);
    const where = [SHOWN, "path_lower >= ?", "path_lower < ?", `instr(substr(path_lower, ${[...path].length + 2}), '/') > 0`, ...out.where];
    return this.rows(`SELECT 1 FROM photos WHERE ${where.join(" AND ")} LIMIT 1`, lo, hi, ...out.args).length > 0;
  }

  // What a TV can pick: at the top the albums ("album:<id>", by name) and "all", then the folders under `parent`
  // ("folder:<path>"; none for the top) as sources, each saying whether it has folders of its own. Throws "invalid parent" for an id that is not a folder holding photos.
  tvSources(parent: string | null): TvSource[] {
    let base = "";
    if (parent !== null) {
      if (!parent.startsWith(FOLDER_SOURCE)) throw new Error("invalid parent");
      base = normalizePrefix(parent.slice(FOLDER_SOURCE.length));
    }
    const listing = this.folders(base || null, false);
    if (parent !== null && !listing.photos) throw new Error("invalid parent");
    const folders = listing.folders.map((f): TvSource => ({
      id: FOLDER_SOURCE + f.path, name: f.name, children: this.hasFolders(f.path),
    }));
    if (parent !== null) return folders;
    const albums = this.rows("SELECT id, name FROM albums ORDER BY name COLLATE NOCASE, id").map((a): TvSource => ({
      id: ALBUM_SOURCE + a.id, name: a.name as string, children: false,
    }));
    return [...albums, { id: "all", name: "All photos", children: false }, ...folders];
  }

  // The photos a slideshow can show of a source ("all", "folder:<path>" for its whole subtree, or "album:<id>"): the
  // timeline's visibility (not removed, not in the bin, not under a search exclude, but for what an album itself keeps,
  // see photoFilter) and only photos whose thumbnail is made. By id, after `cursor`. An album that is gone has none.
  tvPhotos(source: string, cursor: string | null): TvPhotosResponse {
    const album = source.startsWith(ALBUM_SOURCE) ? source.slice(ALBUM_SOURCE.length) : null;
    if (album !== null && !/^[1-9]\d{0,15}$/.test(album)) throw new Error("invalid source");
    if (album === null && source !== "all" && !source.startsWith(FOLDER_SOURCE)) throw new Error("invalid source");
    const folder = album !== null || source === "all" ? null : source.slice(FOLDER_SOURCE.length);
    const where = [SHOWN, "kind = 'photo'", "thumb_state = 'done'"];
    const args: SqlStorageValue[] = [];
    if (cursor !== null) {
      if (!/^[1-9]\d{0,15}$/.test(cursor)) throw new Error("invalid cursor");
      where.push("id > ?");
      args.push(Number(cursor));
    }
    if (folder !== null) {
      const path = normalizePrefix(folder);
      where.push(`(path_lower = ? OR (${FOLDER_RANGE}))`);
      args.push(path, ...folderRange(path));
    }
    if (album !== null) {
      const f = this.photoFilter({ album: Number(album) });
      if (!f) return { photos: [], nextCursor: null };
      where.push(f.photos.where);
      args.push(...f.photos.args);
    } else {
      const out = outside(this.searchExcludePrefixes());
      where.push(...out.where);
      args.push(...out.args);
    }
    // SQLite would pick photos_status for the whole library and sort; the id index is what walks it in order and stops at the page.
    const rows = this.rows(
      `SELECT id, dropbox_id, content_hash, rev, taken_at FROM photos ${folder === null && album === null ? "INDEXED BY photos_slideshow" : ""} WHERE ${where.join(" AND ")} ORDER BY id LIMIT ?`,
      ...args, TV_PAGE + 1,
    );
    const photos = rows.slice(0, TV_PAGE).map((r): TvPhoto => ({
      id: String(r.id),
      thumb: `/thumb/${r.dropbox_id as string}/${thumbVersion(r.content_hash, r.rev)}/lg`,
      takenAt: (r.taken_at as string | null) ?? null,
    }));
    return { photos, nextCursor: rows.length > TV_PAGE ? photos[photos.length - 1].id : null };
  }

  // One photo with everything known about it. With `album`, `inAlbum` says whether that album shows it (its own screen's list may not have it loaded).
  photo(id: number, album: number | null = null): PhotoDetail | null {
    const r = this.rows(`SELECT *, ${SORT_AT} AS sort_at FROM photos WHERE id = ? AND ${SHOWN}`, id)[0];
    if (!r) return null;
    return {
      ...toPhoto(r),
      lat: (r.lat as number | null) ?? null,
      lon: (r.lon as number | null) ?? null,
      serverModified: r.server_modified as string,
      clientModified: (r.client_modified as string | null) ?? null,
      dates: { sources: Object.fromEntries(DATE_SOURCES.map((n) => [n, (r[DATE_COLUMN[n]] as string | null) ?? null])), exifOffset: (r.exif_offset as string | null) ?? null },
      thumbError: (r.error as string | null) ?? null,
      metaError: (r.meta_error as string | null) ?? null,
      caption: (r.caption as string | null) ?? null,
      tags: r.tags ? (JSON.parse(r.tags as string) as string[]) : [],
      albums: this.albumRefs("album_", id),
      hiddenFrom: this.albumRefs("suppress_", id),
      smart: this.smart.ofPhoto(id),
      inAlbum: this.inAlbum(id, album),
      faces: this.faces.photoFaces(id),
    };
  }

  // The albums whose hidden tag (`album_` or `suppress_` and the id) the photo has, by name.
  private albumRefs(prefix: string, photo: number): PhotoAlbumRef[] {
    return this.rows(
      "SELECT a.id, a.name FROM photo_tags t JOIN albums a ON t.tag = ? || a.id WHERE t.photo_id = ? AND t.removed = 0 ORDER BY a.name COLLATE NOCASE, a.id", prefix, photo,
    ).map((a) => ({ id: a.id as number, name: a.name as string }));
  }

  // Whether the album lists the photo; null when no album is asked about or there is none.
  private inAlbum(photo: number, album: number | null): boolean | null {
    const f = album === null ? null : this.photoFilter({ album });
    return f ? this.rows(`SELECT 1 FROM photos WHERE ${f.photos.where} AND photos.id = ?`, ...f.photos.args, photo).length > 0 : null;
  }

  // A fresh Dropbox link for the original, for the worker to redirect to.
  // A player asks for every range of a video in its own request: a video's link (of its current content) is kept for
  // LINK_KEPT, so that does not call Dropbox each time. A photo's is made per click.
  private links = new Map<string, { link: string; until: number }>();

  // The runner may also ask for a photo in the bin: work it claimed before the delete is still honoured, and an Undo must not find it failed.
  async originalLink(id: number, forRunner = false): Promise<{ link: string } | { status: 404 | 503; error: string }> {
    const r = this.rows(`SELECT dropbox_id, rev, kind FROM photos WHERE id = ? AND ${forRunner ? "deleted_at IS NULL" : SHOWN}`, id)[0];
    const dropbox = r ? await this.dropbox() : null;
    if (!r || !dropbox) return { status: 404, error: "photo not found" };
    const key = `${id}:${String(r.rev)}`;
    const kept = r.kind === "video" ? this.links.get(key) : undefined;
    if (kept && kept.until > Date.now()) return { link: kept.link };
    try {
      const link = await dropbox.temporaryLink(r.dropbox_id as string);
      const now = Date.now();
      for (const [k, v] of this.links) if (v.until <= now) this.links.delete(k);
      if (this.links.size >= LINKS_KEPT) this.links.delete(this.links.keys().next().value as string);
      if (r.kind === "video") this.links.set(key, { link, until: now + LINK_KEPT });
      return { link };
    } catch (e) {
      if (e instanceof RateLimited) return { status: 503, error: e.message };
      if (e instanceof ApiFailure && e.status === 409) return { status: 404, error: "the file is no longer in Dropbox" };
      console.error(e);
      return { status: 503, error: "Dropbox could not be reached" };
    }
  }

  // The folders directly under `prefix` ("" is the root) with the photos under each. Instead of grouping every
  // path, it hops through the live-path index: find the first path in the range, take its next folder name,
  // count that folder's range (index only), then jump past it. The work is one seek per folder plus the walk
  // over the folders' own entries, never a table scan.
  // Unless `showExcluded`, photos at or under a search exclude or with no thumbnail are left out of every count, a folder under one is
  // jumped past without counting, and a folder with nothing left is omitted.
  folders(prefix: string | null, showExcluded: boolean): FoldersResponse {
    const base = prefix ? normalizePrefix(prefix) : "";
    const depth = base ? base.split("/").length - 1 : 0;
    const end = base + "0";
    const prefixes = showExcluded ? [] : this.searchExcludePrefixes();
    const out = showExcluded ? { where: [], args: [] } : this.unlisted();
    const count = (lo: string, hi: string) =>
      this.rows(
        [`SELECT COUNT(*) AS n FROM photos WHERE ${SHOWN} AND path_lower >= ? AND path_lower < ?`, ...out.where].join(" AND "),
        lo, hi, ...out.args,
      )[0].n as number;
    const folders: FolderEntry[] = [];
    let truncated = false;
    let from = base + "/";
    // Only paths with a "/" after the folder's own are in a subfolder: photos directly in this folder are skipped
    // inside the one statement. SQLite's substr counts from 1 and in code points, not UTF-16 units.
    const rest = [...base].length + 2;
    for (;;) {
      const r = this.rows(
        `SELECT path_lower, path_display FROM photos WHERE deleted_at IS NULL AND path_lower >= ? AND path_lower < ?
           AND instr(substr(path_lower, ${rest}), '/') > 0 ORDER BY path_lower LIMIT 1`,
        from, end,
      )[0];
      if (!r) break;
      if (folders.length >= MAX_FOLDERS) {
        truncated = true;
        break;
      }
      const lower = r.path_lower as string;
      const child = lower.slice(0, lower.indexOf("/", base.length + 1));
      const [lo, hi] = folderRange(child);
      from = hi;
      if (prefixes.some((p) => under(child, p))) continue;
      const n = count(lo, hi);
      if (n) folders.push({ name: (r.path_display as string).split("/")[depth + 1], path: child, photos: n });
    }
    const photos = count(...(folderRange(base) as [string, string]));
    return truncated ? { prefix: base, photos, folders, truncated } : { prefix: base, photos, folders };
  }
}
