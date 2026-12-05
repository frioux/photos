import { DurableObject } from "cloudflare:workers";
import type { FolderEntry, FoldersResponse, PhotoDetail, PhotoRow, PhotosResponse, Status, WorkState } from "../shared/types";
import {
  ApiFailure, authorizeUrl, CursorReset, decryptSecret, Dropbox, encryptSecret, exchangeCode, LinkRevoked, newVerifier, RateLimited,
  ResponseTooLarge,
} from "./dropbox";
import type { Entry, FileMetadata, Page, ThumbResult } from "./dropbox";
import { base64url, type Env } from "./http";

const DAY = 86_400_000;
// A deleted row is kept this long, so a move that arrives as delete-then-add finds its row again.
const PURGE_AFTER = 7 * DAY;
const OAUTH_TTL = 10 * 60_000;
const MAX_FAILURES = 5;
const MAX_PREFIXES = 100;

// Thumbnails: each alarm fetches THUMB_BATCH photos in one get_thumbnail_batch call, two entries (lg and sm) per
// photo. A 2048 px JPEG is usually 0.3 to 1.5 MB, 4/3 as much in base64, and the reply is held as bytes, as a
// string and as parsed JSON at once; four photos keep that well inside the 128 MB isolate even for large
// files, and the reply is capped at THUMB_MAX_RESPONSE (bigger replies are retried one photo at a time).
const THUMB_BATCH = 4;
const THUMB_MAX_RESPONSE = 16 * 1024 * 1024;
// Dropbox does not convert files over 20 MB, so they are not even asked about.
const THUMB_MAX_SOURCE = 20 * 1024 * 1024;
// Metadata: one get_metadata call per file; META_UNIT files per alarm, META_LANES at a time (Dropbox's
// advice, and under the 6 simultaneous connections a Worker may hold).
const META_UNIT = 16;
const META_LANES = 4;
// Media info Dropbox is still computing is asked for again later, this many times (10 minutes apart, growing).
const META_TRIES = 5;
const META_WAIT = 10 * 60_000;
// R2 objects deleted per alarm (two keys per photo).
const TRASH_UNIT = 100;
const FAILED_LISTED = 50;
const MAX_FOLDERS = 1000;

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

const SORT_AT = "COALESCE(taken_at, server_modified)";

// Names the content of a photo in thumbnail URLs and in the R2 object's metadata: it changes when the content does.
export const thumbVersion = (contentHash: unknown, rev: unknown): string => String(contentHash ?? rev).slice(0, 16);

type Stage = "sync" | "trash" | "thumb" | "meta";

const thumbKeys = (dropboxId: string) => [`thumbs/${dropboxId}/lg.jpg`, `thumbs/${dropboxId}/sm.jpg`];

// ---- capture time ----
// A stamp as "2019-07-04T12:34:56Z", or null when it is not a plausible capture time. Dropbox gives
// time_taken as an ISO timestamp with a Z; cameras store local time without a zone, so it is the wall-clock
// time of the shot, not necessarily true UTC. The same goes for times read from file names.
function plausible(t: number): string | null {
  if (!Number.isFinite(t) || t < Date.UTC(1990, 0, 1) || t > Date.now() + DAY) return null;
  return new Date(t).toISOString().replace(".000Z", "Z");
}

function fromParts(y: number, mo: number, d: number, h: number, mi: number, sec: number): string | null {
  const t = Date.UTC(y, mo - 1, d, h, mi, sec);
  const check = new Date(t);
  if (h > 23 || mi > 59 || sec > 59 || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return null;
  return plausible(t);
}

// "2019-07-04 12.34.56.jpg" (Dropbox Camera Uploads), "Screenshot 2019-07-04 at 1.34.56 PM.png", "IMG_20190704_123456.jpg",
// "PXL_20190704_123456789.jpg", "20190704_123456.jpg". A date alone is taken as midnight.
const NAME_DATES: RegExp[] = [
  /(?<!\d)((?:19|20)\d\d)-(\d\d)-(\d\d)(?:[ _T]+(?:at[ _]+)?(\d{1,2})[.:-](\d\d)[.:-](\d\d)(?:\s*([AP])M)?)?(?!\d)/i,
  /(?<!\d)((?:19|20)\d\d)(\d\d)(\d\d)[_-]?(\d\d)(\d\d)(\d\d)\d{0,3}(?!\d)/,
];

function dateFromName(path: string): string | null {
  const name = path.slice(path.lastIndexOf("/") + 1);
  for (const re of NAME_DATES) {
    const m = re.exec(name);
    if (!m) continue;
    let hour = Number(m[4] ?? 0);
    const meridiem = m[7]?.toUpperCase();
    if (meridiem) hour = (hour % 12) + (meridiem === "P" ? 12 : 0);
    const stamp = fromParts(Number(m[1]), Number(m[2]), Number(m[3]), hour, Number(m[5] ?? 0), Number(m[6] ?? 0));
    if (stamp) return stamp;
  }
  return null;
}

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

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS exclude_prefixes (prefix TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS photos (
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
        -- Photos whose R2 thumbnails are to be deleted (purged, or under a new exclude prefix).
        CREATE TABLE IF NOT EXISTS r2_trash (dropbox_id TEXT PRIMARY KEY);
        CREATE INDEX IF NOT EXISTS photos_timeline ON photos (${SORT_AT} DESC, id DESC) WHERE deleted_at IS NULL;
        CREATE INDEX IF NOT EXISTS photos_path ON photos (path_lower);
        CREATE INDEX IF NOT EXISTS photos_hash ON photos (content_hash);
        CREATE INDEX IF NOT EXISTS photos_deleted ON photos (deleted_at) WHERE deleted_at IS NOT NULL;
        CREATE INDEX IF NOT EXISTS photos_states ON photos (thumb_state, meta_state, face_state) WHERE deleted_at IS NULL;
      `);
      // A table made before these columns existed gets them.
      const have = new Set(this.rows("SELECT name FROM pragma_table_info('photos')").map((r) => r.name));
      for (const [col, ddl] of [["meta_error", "TEXT"], ["meta_tries", "INTEGER NOT NULL DEFAULT 0"], ["meta_after", "INTEGER NOT NULL DEFAULT 0"]]) {
        if (!have.has(col)) this.sql.exec(`ALTER TABLE photos ADD COLUMN ${col} ${ddl}`);
      }
      if (!have.has("meta_after")) {
        // The first start on a database made by the listing-only version: videos have no thumbnails to wait for,
        // and a crawl that was under way (its alarm kept it going without a flag) must continue.
        this.sql.exec("UPDATE photos SET thumb_state = 'unsupported' WHERE kind = 'video' AND thumb_state = 'pending'");
        if (this.getState("listing_gen") !== null) this.setState("want_sync", 1);
      }
      // What each alarm's queries read: the next photos wanting a thumbnail or metadata, the failures, folder counts.
      this.sql.exec(`
        CREATE INDEX IF NOT EXISTS photos_thumb_todo ON photos (id) WHERE thumb_state = 'pending' AND kind = 'photo' AND deleted_at IS NULL;
        CREATE INDEX IF NOT EXISTS photos_meta_todo ON photos (meta_after, id) WHERE meta_state = 'pending' AND deleted_at IS NULL;
        CREATE INDEX IF NOT EXISTS photos_failed ON photos (id) WHERE deleted_at IS NULL AND (thumb_state = 'failed' OR meta_state = 'failed');
        CREATE INDEX IF NOT EXISTS photos_live_path ON photos (path_lower) WHERE deleted_at IS NULL;
      `);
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
    const { refreshToken, accountId } = await exchangeCode(app, code, pending.verifier, this.redirectUri);
    this.setState("refresh_token", await encryptSecret(tokenKey, refreshToken));
    // A different Dropbox account means a different listing: start over, reconciling by id.
    if (accountId && this.getState("account_id") !== accountId) this.setState("cursor", null);
    if (accountId) this.setState("account_id", accountId);
    this.setState("last_error", null);
    await this.requestSync();
  }

  // ---- sync ----
  // Asks for a sync. A sync already pending (an alarm is armed, even for a rate-limit wait) or running absorbs
  // the ask: the running one looks again when it finishes.
  async requestSync(): Promise<void> {
    if (!this.getState("refresh_token")) return;
    this.setState("want_sync", 1);
    this.setState("failures", null);
    this.setState("work_failures", null);
    this.setState("work_stopped", null);
    await this.wake();
  }

  // Arms the alarm for now unless one is already armed (a wait for later is not hurried).
  private async wake(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now());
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

  async alarm(): Promise<void> {
    let delay = 0;
    try {
      const dropbox = await this.dropbox();
      const steps: [stage: Stage, run: () => Promise<void>][] = [];
      if (dropbox && this.getState("want_sync")) steps.push(["sync", () => this.syncStep(dropbox)]);
      steps.push(["trash", () => this.trashStep()]);
      if (dropbox && !this.getState("work_stopped")) {
        steps.push(["thumb", () => this.thumbStep(dropbox)], ["meta", () => this.metaStep(dropbox)]);
      }
      for (const [stage, run] of steps) {
        try {
          await run();
        } catch (e) {
          const w = this.failed(stage, e);
          delay = Math.max(delay, w.ms);
          if (w.stop) break;
        }
      }
    } catch (e) {
      console.error(e);
      delay = 60_000;
    }
    // An alarm handler that throws is retried a few times and then dropped: always finish by arming it.
    const next = this.nextWorkAt();
    if (next !== null) await this.ctx.storage.setAlarm(Math.max(next, Date.now() + delay));
  }

  // When the alarm should next run: now while a sync, clean-up, thumbnail or metadata unit is waiting, later when
  // the only work is media info Dropbox asked to be re-requested; null when nothing is left.
  private nextWorkAt(): number | null {
    const now = Date.now();
    if (this.getState("want_sync") || this.rows("SELECT 1 FROM r2_trash LIMIT 1").length) return now;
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
    if (page.has_more) this.setState("want_sync", 1);
  }

  // One page, atomically: its entries, the new cursor and, when it ends a full listing, the reconciliation.
  private applyPage(page: Page, gen: number | null): void {
    const now = new Date().toISOString();
    const excluded = this.rows("SELECT prefix FROM exclude_prefixes").map((r) => r.prefix as string);
    for (const e of page.entries) this.applyEntry(e, gen, excluded, now);
    this.setState("cursor", page.cursor);
    this.setState("failures", null);
    this.setState("last_error", null);
    if (page.has_more) return;
    if (gen !== null) {
      // The listing started from scratch: whatever it did not see is gone from Dropbox.
      this.sql.exec("UPDATE photos SET deleted_at = ? WHERE deleted_at IS NULL AND seen_gen < ?", now, gen);
      this.setState("listing_gen", null);
    }
    const purgeBefore = new Date(Date.now() - PURGE_AFTER).toISOString();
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
    const same = "photos.content_hash IS excluded.content_hash";
    const keep = (col: string) => `${col} = CASE WHEN ${same} THEN photos.${col} ELSE NULL END`;
    const redo = (col: string) => `${col} = CASE WHEN ${same} THEN photos.${col} ELSE 'pending' END`;
    const zero = (col: string) => `${col} = CASE WHEN ${same} THEN photos.${col} ELSE 0 END`;
    const video = VIDEO.has(ext);
    this.sql.exec(
      `INSERT INTO photos (dropbox_id, path_lower, path_display, rev, content_hash, size, server_modified, kind, thumb_state, seen_gen)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (dropbox_id) DO UPDATE SET
         ${["taken_at", "taken_source", "lat", "lon", "width", "height", "error", "meta_error"].map(keep).join(", ")},
         ${["meta_state", "face_state"].map(redo).join(", ")}, ${["meta_tries", "meta_after"].map(zero).join(", ")},
         thumb_state = CASE WHEN ${same} THEN photos.thumb_state ELSE excluded.thumb_state END,
         path_lower = excluded.path_lower, path_display = excluded.path_display, rev = excluded.rev,
         content_hash = excluded.content_hash, size = excluded.size, server_modified = excluded.server_modified,
         kind = excluded.kind, deleted_at = NULL, seen_gen = excluded.seen_gen`,
      e.id, e.path_lower, e.path_display ?? e.path_lower, e.rev, e.content_hash ?? null, e.size, e.server_modified,
      video ? "video" : "photo", video ? "unsupported" : "pending", gen ?? 0,
    );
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
      // List from the start again; the new listing reconciles by id instead of wiping.
      this.setState("cursor", null);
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
    } else if (stage === "trash") {
      this.setState("work_stopped", 1);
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

  // ---- thumbnails ----
  // Up to THUMB_BATCH pending photos in one Dropbox call: a 2048 px and a 640 px JPEG each, written to R2.
  private async thumbStep(dropbox: Dropbox): Promise<void> {
    const rows = this.rows(
      "SELECT id, dropbox_id, size, content_hash, rev FROM photos WHERE thumb_state = 'pending' AND kind = 'photo' AND deleted_at IS NULL ORDER BY id LIMIT ?",
      THUMB_BATCH,
    );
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
    for (const [i, r] of rows.entries()) {
      const [lg, sm] = [results[2 * i], results[2 * i + 1]];
      if ("jpeg" in lg && "jpeg" in sm) {
        const [lgKey, smKey] = thumbKeys(r.dropbox_id as string);
        const put = { httpMetadata: { contentType: "image/jpeg" }, customMetadata: { version: thumbVersion(r.content_hash, r.rev) } };
        await this.env.BUCKET.put(lgKey, lg.jpeg, put);
        await this.env.BUCKET.put(smKey, sm.jpeg, put);
        await this.thumbOutcome(r, "done", null);
      } else {
        const bad = ("error" in lg ? lg : sm) as { error: string; unsupported: boolean };
        const unsupported = [lg, sm].some((x) => "error" in x && x.unsupported);
        await this.thumbOutcome(r, unsupported ? "unsupported" : "failed", bad.error);
      }
    }
  }

  // Records the result for a photo, if its content is still the content that was fetched. Anything but `done`
  // also removes thumbnails left by an earlier version of the file.
  private async thumbOutcome(r: Row, state: WorkState, error: string | null): Promise<void> {
    if (state !== "done") await this.env.BUCKET.delete(thumbKeys(r.dropbox_id as string));
    this.sql.exec(
      "UPDATE photos SET thumb_state = ?, error = ? WHERE id = ? AND content_hash IS ? AND thumb_state = 'pending'",
      state, error, r.id as number, (r.content_hash as string | null) ?? null,
    );
  }

  // ---- metadata: capture time, place and size ----
  private async metaStep(dropbox: Dropbox): Promise<void> {
    const now = Date.now();
    const queue = this.rows(
      "SELECT id, dropbox_id, path_lower, server_modified, content_hash, meta_tries FROM photos WHERE meta_state = 'pending' AND deleted_at IS NULL AND meta_after <= ? ORDER BY meta_after, id LIMIT ?",
      now, META_UNIT,
    );
    if (!queue.length) return;
    // A file's own failure marks that file. When nothing at all succeeded the trouble is global and is rethrown.
    let stop: unknown = null;
    let worked = 0;
    const bad: [Row, unknown][] = [];
    const lane = async () => {
      for (let r = queue.shift(); r && !stop && (worked > 0 || bad.length < META_LANES); r = queue.shift()) {
        try {
          this.metaOutcome(r, await dropbox.metadata(r.dropbox_id as string));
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
  }

  private metaFailed(r: Row, error: string): void {
    this.sql.exec("UPDATE photos SET meta_state = 'failed', meta_error = ? WHERE id = ? AND content_hash IS ?", error, r.id as number, (r.content_hash as string | null) ?? null);
  }

  // taken_at from the first source that has one: Dropbox's media info, a date in the file name, then the upload time.
  private metaOutcome(r: Row, md: FileMetadata): void {
    const info = md.media_info;
    const tries = (r.meta_tries as number) + 1;
    if (info?.[".tag"] === "pending" && tries < META_TRIES) {
      // Dropbox is still working out the media info: ask again later.
      this.sql.exec("UPDATE photos SET meta_tries = ?, meta_after = ? WHERE id = ?", tries, Date.now() + META_WAIT * tries, r.id as number);
      return;
    }
    const media = info?.[".tag"] === "metadata" ? info.metadata : undefined;
    const fromInfo = media?.time_taken ? plausible(Date.parse(media.time_taken)) : null;
    const fromName = fromInfo ? null : dateFromName(r.path_lower as string);
    const [takenAt, source] = fromInfo
      ? [fromInfo, "media_info"]
      : fromName
        ? [fromName, "filename"]
        : [plausible(Date.parse(r.server_modified as string)), "modified"];
    const positive = (n: unknown) => (typeof n === "number" && Number.isInteger(n) && n > 0 ? n : null);
    const lat = media?.location?.latitude;
    const lon = media?.location?.longitude;
    // 0,0 is what a missing fix is often written as; unknown stays NULL.
    const place = typeof lat === "number" && typeof lon === "number" && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && (lat !== 0 || lon !== 0);
    this.sql.exec(
      `UPDATE photos SET meta_state = 'done', meta_error = NULL, taken_at = ?, taken_source = ?, lat = ?, lon = ?, width = ?, height = ?
       WHERE id = ? AND content_hash IS ?`,
      takenAt, takenAt ? source : null, place ? lat : null, place ? lon : null,
      positive(media?.dimensions?.width), positive(media?.dimensions?.height),
      r.id as number, (r.content_hash as string | null) ?? null,
    );
  }

  // ---- R2 clean-up ----
  private async trashStep(): Promise<void> {
    const ids = this.rows("SELECT dropbox_id FROM r2_trash LIMIT ?", TRASH_UNIT / 2).map((r) => r.dropbox_id as string);
    if (!ids.length) return;
    const marks = ids.map(() => "?").join(",");
    // A file that came back (same id) has its thumbnails again, or soon will.
    const back = new Set(this.rows(`SELECT dropbox_id FROM photos WHERE dropbox_id IN (${marks})`, ...ids).map((r) => r.dropbox_id as string));
    const gone = ids.filter((id) => !back.has(id));
    if (gone.length) await this.env.BUCKET.delete(gone.flatMap(thumbKeys));
    this.sql.exec(`DELETE FROM r2_trash WHERE dropbox_id IN (${marks})`, ...ids);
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
      for (const p of next.filter((p) => !before.includes(p))) {
        this.sql.exec(`INSERT OR IGNORE INTO r2_trash SELECT dropbox_id FROM photos WHERE path_lower = ? OR (${FOLDER_RANGE})`, p, ...folderRange(p));
        this.sql.exec(`DELETE FROM photos WHERE path_lower = ? OR (${FOLDER_RANGE})`, p, ...folderRange(p));
      }
      if (removed) this.setState("cursor", null);
    });
    if (removed) await this.requestSync();
    else await this.wake(); // the thumbnails of what left are deleted by the alarm
    return next;
  }

  // ---- reading ----
  status(): Status {
    const counts = { thumbs: {}, meta: {}, faces: {} } as Record<string, Partial<Record<WorkState, number>>>;
    let photos = 0;
    for (const r of this.rows(
      "SELECT thumb_state, meta_state, face_state, COUNT(*) AS n FROM photos WHERE deleted_at IS NULL GROUP BY 1, 2, 3",
    )) {
      const n = r.n as number;
      photos += n;
      for (const [key, col] of [["thumbs", "thumb_state"], ["meta", "meta_state"], ["faces", "face_state"]] as const) {
        const s = r[col] as WorkState;
        counts[key][s] = (counts[key][s] ?? 0) + n;
      }
    }
    const last = this.getState("last_sync_at");
    return {
      linked: this.getState("refresh_token") !== null,
      crawling: this.getState("listing_gen") !== null,
      photos,
      deleted: this.rows("SELECT COUNT(*) AS n FROM photos WHERE deleted_at IS NOT NULL")[0].n as number,
      thumbs: counts.thumbs,
      meta: counts.meta,
      faces: counts.faces,
      lastSyncAt: last === null ? null : Number(last),
      lastError: this.getState("last_error"),
      failed: this.rows(
        `SELECT id, path_display, thumb_state, meta_state, error, meta_error FROM photos
         WHERE deleted_at IS NULL AND (thumb_state = 'failed' OR meta_state = 'failed') ORDER BY id LIMIT ?`,
        FAILED_LISTED,
      ).flatMap((r) => [
        ...(r.thumb_state === "failed" ? [{ id: r.id as number, path: r.path_display as string, stage: "thumbnail" as const, error: (r.error as string | null) ?? "failed" }] : []),
        ...(r.meta_state === "failed" ? [{ id: r.id as number, path: r.path_display as string, stage: "metadata" as const, error: (r.meta_error as string | null) ?? "failed" }] : []),
      ]).slice(0, FAILED_LISTED),
    };
  }

  // Failed thumbnails and metadata go back to pending, and the work starts again. Returns how many photos.
  async retryFailed(): Promise<number> {
    const changed = this.rows(
      `UPDATE photos SET
         thumb_state = CASE WHEN thumb_state = 'failed' THEN 'pending' ELSE thumb_state END,
         error = CASE WHEN thumb_state = 'failed' THEN NULL ELSE error END,
         meta_error = CASE WHEN meta_state = 'failed' THEN NULL ELSE meta_error END,
         meta_tries = CASE WHEN meta_state = 'failed' THEN 0 ELSE meta_tries END,
         meta_after = CASE WHEN meta_state = 'failed' THEN 0 ELSE meta_after END,
         meta_state = CASE WHEN meta_state = 'failed' THEN 'pending' ELSE meta_state END
       WHERE deleted_at IS NULL AND (thumb_state = 'failed' OR meta_state = 'failed') RETURNING id`,
    ).length;
    this.setState("work_failures", null);
    this.setState("work_stopped", null);
    if (this.getState("refresh_token")) await this.ctx.storage.setAlarm(Date.now());
    return changed;
  }

  // The plain timeline: newest first by (taken_at, else server_modified), then id, in keyset pages.
  // `from` (inclusive) and `to` (exclusive) bound the sort date; each is a date or a UTC time as ISO 8601.
  listPhotos(opts: { prefix: string | null; from?: string | null; to?: string | null; cursor: string | null; limit: number }): PhotosResponse {
    const where = ["deleted_at IS NULL"];
    const args: SqlStorageValue[] = [];
    for (const [name, op, value] of [["from", ">=", opts.from], ["to", "<", opts.to]] as const) {
      if (!value) continue;
      if (!/^\d{4}-\d\d-\d\d(T\d\d:\d\d(:\d\d)?Z?)?$/.test(value)) throw new Error(`invalid ${name}`);
      where.push(`${SORT_AT} ${op} ?`);
      args.push(value);
    }
    if (opts.prefix) {
      const p = normalizePrefix(opts.prefix);
      where.push(`(path_lower = ? OR (${FOLDER_RANGE}))`);
      args.push(p, ...folderRange(p));
    }
    if (opts.cursor) {
      const m = /^(.+)~(\d+)$/.exec(opts.cursor);
      if (!m) throw new Error("invalid cursor");
      where.push(`(${SORT_AT} < ? OR (${SORT_AT} = ? AND id < ?))`);
      args.push(m[1], m[1], Number(m[2]));
    }
    const rows = this.rows(
      `SELECT *, ${SORT_AT} AS sort_at FROM photos WHERE ${where.join(" AND ")} ORDER BY ${SORT_AT} DESC, id DESC LIMIT ?`,
      ...args, opts.limit + 1,
    );
    const photos = rows.slice(0, opts.limit).map(toPhoto);
    const last = photos[photos.length - 1];
    return { photos, nextCursor: rows.length > opts.limit && last ? `${last.sortAt}~${last.id}` : null };
  }

  // One photo with everything known about it.
  photo(id: number): PhotoDetail | null {
    const r = this.rows(`SELECT *, ${SORT_AT} AS sort_at FROM photos WHERE id = ? AND deleted_at IS NULL`, id)[0];
    if (!r) return null;
    return {
      ...toPhoto(r),
      lat: (r.lat as number | null) ?? null,
      lon: (r.lon as number | null) ?? null,
      serverModified: r.server_modified as string,
      thumbError: (r.error as string | null) ?? null,
      metaError: (r.meta_error as string | null) ?? null,
    };
  }

  // A fresh Dropbox link for the original, for the worker to redirect to.
  async originalLink(id: number): Promise<{ link: string } | { status: 404 | 503; error: string }> {
    const r = this.rows("SELECT dropbox_id FROM photos WHERE id = ? AND deleted_at IS NULL", id)[0];
    const dropbox = r ? await this.dropbox() : null;
    if (!r || !dropbox) return { status: 404, error: "photo not found" };
    try {
      return { link: await dropbox.temporaryLink(r.dropbox_id as string) };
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
  folders(prefix: string | null): FoldersResponse {
    const base = prefix ? normalizePrefix(prefix) : "";
    const depth = base ? base.split("/").length - 1 : 0;
    const end = base + "0";
    const folders: FolderEntry[] = [];
    let from = base + "/";
    while (folders.length < MAX_FOLDERS) {
      const r = this.rows(
        "SELECT path_lower, path_display FROM photos WHERE deleted_at IS NULL AND path_lower >= ? AND path_lower < ? ORDER BY path_lower LIMIT 1",
        from, end,
      )[0];
      if (!r) break;
      const lower = r.path_lower as string;
      const slash = lower.indexOf("/", base.length + 1);
      if (slash < 0) {
        from = lower + "\0"; // a photo directly in this folder
        continue;
      }
      const child = lower.slice(0, slash);
      const [lo, hi] = folderRange(child);
      const n = this.rows("SELECT COUNT(*) AS n FROM photos WHERE deleted_at IS NULL AND path_lower >= ? AND path_lower < ?", lo, hi)[0].n as number;
      folders.push({ name: (r.path_display as string).split("/")[depth + 1], path: child, photos: n });
      from = hi;
    }
    return { prefix: base, folders };
  }
}
