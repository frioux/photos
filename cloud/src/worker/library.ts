import { DurableObject } from "cloudflare:workers";
import type { PhotoRow, PhotosResponse, Status, WorkState } from "../shared/types";
import { authorizeUrl, CursorReset, decryptSecret, Dropbox, encryptSecret, exchangeCode, LinkRevoked, newVerifier, RateLimited } from "./dropbox";
import type { Entry, Page } from "./dropbox";
import { base64url, type Env } from "./http";

const DAY = 86_400_000;
// A deleted row is kept this long, so a move that arrives as delete-then-add finds its row again.
const PURGE_AFTER = 7 * DAY;
const OAUTH_TTL = 10 * 60_000;
const MAX_FAILURES = 5;
const MAX_PREFIXES = 100;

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

const toPhoto = (r: Row): PhotoRow => ({
  id: r.id as number,
  dropboxId: r.dropbox_id as string,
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

// The single instance: the photo index, the Dropbox link and the sync that fills the index. The sync does one
// Dropbox page per alarm and re-arms the alarm until the listing is complete.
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
          seen_gen INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS photos_timeline ON photos (${SORT_AT} DESC, id DESC) WHERE deleted_at IS NULL;
        CREATE INDEX IF NOT EXISTS photos_path ON photos (path_lower);
        CREATE INDEX IF NOT EXISTS photos_hash ON photos (content_hash);
        CREATE INDEX IF NOT EXISTS photos_deleted ON photos (deleted_at) WHERE deleted_at IS NOT NULL;
        CREATE INDEX IF NOT EXISTS photos_states ON photos (thumb_state, meta_state, face_state) WHERE deleted_at IS NULL;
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
    let page: Page;
    try {
      const dropbox = await this.dropbox();
      if (!dropbox) return;
      this.setState("want_sync", null);
      const cursor = this.getState("cursor");
      let gen = Number(this.getState("listing_gen")) || null;
      if (!cursor && gen === null) {
        gen = (Number(this.getState("gen")) || 0) + 1;
        this.setState("gen", gen);
        this.setState("listing_gen", gen);
      }
      page = cursor ? await dropbox.listContinue(cursor) : await dropbox.listFolder();
      this.ctx.storage.transactionSync(() => this.applyPage(page, gen));
    } catch (e) {
      await this.syncFailed(e);
      return;
    }
    if (page.has_more || this.getState("want_sync")) await this.ctx.storage.setAlarm(Date.now());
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
    this.sql.exec("DELETE FROM photos WHERE deleted_at IS NOT NULL AND deleted_at < ?", new Date(Date.now() - PURGE_AFTER).toISOString());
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
    this.sql.exec(
      `INSERT INTO photos (dropbox_id, path_lower, path_display, rev, content_hash, size, server_modified, kind, seen_gen)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (dropbox_id) DO UPDATE SET
         ${["taken_at", "taken_source", "lat", "lon", "width", "height", "error"].map(keep).join(", ")},
         ${["thumb_state", "meta_state", "face_state"].map(redo).join(", ")},
         path_lower = excluded.path_lower, path_display = excluded.path_display, rev = excluded.rev,
         content_hash = excluded.content_hash, size = excluded.size, server_modified = excluded.server_modified,
         kind = excluded.kind, deleted_at = NULL, seen_gen = excluded.seen_gen`,
      e.id, e.path_lower, e.path_display ?? e.path_lower, e.rev, e.content_hash ?? null, e.size, e.server_modified,
      VIDEO.has(ext) ? "video" : "photo", gen ?? 0,
    );
  }

  // A deleted path is a file or a folder: tombstone the row at that path and everything under it.
  private tombstonePath(path: string, now: string): void {
    this.sql.exec(
      `UPDATE photos SET deleted_at = ? WHERE deleted_at IS NULL AND (path_lower = ? OR (${FOLDER_RANGE}))`,
      now, path, ...folderRange(path),
    );
  }

  private async syncFailed(e: unknown): Promise<void> {
    const message = e instanceof Error ? e.message : String(e);
    if (e instanceof RateLimited) {
      // Never sleep in the object: come back when Dropbox says.
      this.setState("last_error", message);
      await this.ctx.storage.setAlarm(Date.now() + e.seconds * 1000);
    } else if (e instanceof CursorReset) {
      // List from the start again; the new listing reconciles by id instead of wiping.
      this.setState("cursor", null);
      await this.ctx.storage.setAlarm(Date.now());
    } else if (e instanceof LinkRevoked) {
      this.setState("last_error", message);
    } else {
      console.error(e);
      this.setState("last_error", message);
      const failures = (Number(this.getState("failures")) || 0) + 1;
      this.setState("failures", failures);
      // Give up after a few tries; the next webhook or cron asks again.
      if (failures <= MAX_FAILURES) await this.ctx.storage.setAlarm(Date.now() + Math.min(30_000 * 2 ** (failures - 1), 15 * 60_000));
    }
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
        this.sql.exec(`DELETE FROM photos WHERE path_lower = ? OR (${FOLDER_RANGE})`, p, ...folderRange(p));
      }
      if (removed) this.setState("cursor", null);
    });
    if (removed) await this.requestSync();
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
    };
  }

  // The plain timeline: newest first by (taken_at, else server_modified), then id, in keyset pages.
  listPhotos(opts: { prefix: string | null; cursor: string | null; limit: number }): PhotosResponse {
    const where = ["deleted_at IS NULL"];
    const args: SqlStorageValue[] = [];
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
}
