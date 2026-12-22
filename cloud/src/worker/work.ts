import type { QueueDepth, WorkKind } from "../shared/types";
import { CLUTTER_NO, CLUTTER_YES } from "../shared/types";
import { derived, deriveDate, wallClock } from "./capture";
import { decodeEmbedding, FaceStore, parseNewFaces, type Db } from "./faces";
import { int, invalid, list, num, obj, RpcError, str, type Args } from "./rpc";

// Names the content of a photo in thumbnail URLs and in the R2 object's metadata: it changes when the content does.
export const thumbVersion = (contentHash: unknown, rev: unknown): string => String(contentHash ?? rev).slice(0, 16);

export const MAX_TRIES = 5;
export const LEASE_DEFAULT = 10 * 60_000;
export const LEASE_MIN = 60_000;
export const LEASE_MAX = 60 * 60_000;
export const MAX_CLAIM = 100;
const REASSIGN_WAIT_MAX = 60 * 60_000;
// A SigLIP 2 image embedding.
const IMAGE_DIM = 768;

// 1, 5, 25 and 125 minutes after the first four failures.
export const waitAfter = (tries: number): number => 60_000 * 5 ** (tries - 1);

// Per-photo work. A kind owns four columns of `photos`: `<state>` (pending | done | failed), `<prefix>_tries` (claims
// in this round), `<prefix>_after` (not claimable before this time, ms: a lease while the runner holds the photo, a
// wait after a failure) and `<prefix>_error`. The photo is in the queue when `where` holds and the state is pending.
// Another kind is one more entry here and the same four columns. Captions are the Worker's own (captions.ts).
interface Kind {
  state: string;
  tries: string;
  after: string;
  error: string;
  where: string;
}

export const KINDS: Record<"render" | "faces" | "video" | "locate" | "embed", Kind> = {
  render: { state: "render_state", tries: "render_tries", after: "render_after", error: "render_error", where: "thumb_state = 'unsupported' AND kind = 'photo'" },
  // A video's poster (it becomes its thumbnails), preview clip and metadata. The runner asks for it only when it has ffmpeg.
  video: { state: "video_state", tries: "video_tries", after: "video_after", error: "video_error", where: "kind = 'video'" },
  // Reads where a video already indexed was recorded, from its tags: no poster, clip or upload. Rows are never queued
  // for it but by the migration that added the column, since a video's own work reports its location.
  locate: { state: "locate_state", tries: "locate_tries", after: "locate_after", error: "locate_error", where: "kind = 'video' AND video_state = 'done'" },
  faces: { state: "face_state", tries: "face_tries", after: "face_after", error: "face_error", where: "thumb_state = 'done' AND kind = 'photo'" },
  // The image embedding, what a classifier of clutter will learn from and be asked about.
  embed: { state: "embed_state", tries: "embed_tries", after: "embed_after", error: "embed_error", where: "thumb_state = 'done' AND kind = 'photo'" },
};

// The embeddings, and those kept from marked photos whose rows are gone: a person usually deletes clutter, and the
// examples must outlive it. The keeping trigger runs BEFORE the delete, so it reads the mark and the embedding ahead of
// every AFTER DELETE trigger that clears them.
export const EMBED_SCHEMA = `
  CREATE TABLE IF NOT EXISTS photo_embeddings (photo_id INTEGER PRIMARY KEY, model TEXT NOT NULL, embedding BLOB NOT NULL);
  CREATE TABLE IF NOT EXISTS clutter_examples (
    id INTEGER PRIMARY KEY,
    mark TEXT NOT NULL CHECK (mark IN ('yes', 'no')),
    model TEXT NOT NULL,
    embedding BLOB NOT NULL,
    content_hash TEXT,
    kept_at TEXT NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS clutter_example_keep BEFORE DELETE ON photos BEGIN
    INSERT INTO clutter_examples (mark, model, embedding, content_hash, kept_at)
      SELECT CASE t.tag WHEN '${CLUTTER_YES}' THEN 'yes' ELSE 'no' END, e.model, e.embedding, old.content_hash, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      FROM photo_embeddings e JOIN photo_tags t ON t.photo_id = e.photo_id
      WHERE e.photo_id = old.id AND t.tag IN ('${CLUTTER_YES}', '${CLUTTER_NO}') AND t.removed = 0;
  END;
  CREATE TRIGGER IF NOT EXISTS photo_embeddings_delete AFTER DELETE ON photos BEGIN
    DELETE FROM photo_embeddings WHERE photo_id = old.id;
  END;
`;

// What waits for the runner: the photos a user has put in the bin are not handed out. A result for one that was claimed
// before it went there is still taken (see `wanted`), so the work is not lost.
const pending = (k: Kind) => `${k.state} = 'pending' AND ${k.where}`;
const wanted = (k: Kind) => `${pending(k)} AND deleted_at IS NULL`;
const queued = (k: Kind) => `${wanted(k)} AND trashed_at IS NULL`;

// What each queue scan reads, built from the same text as the queries so SQLite can use it.
export const WORK_INDEXES = Object.entries(KINDS)
  .map(([name, k]) => `CREATE INDEX IF NOT EXISTS photos_${name}_todo ON photos (${k.after}, id) WHERE ${queued(k)};`)
  .join("\n");

// The marked photos that wait for their embedding (`extra` is more conditions on `photos`), also those in the bin and
// those deleted and not yet purged: a person marks clutter and deletes it in one go, and the example is only kept if the
// embedding is there by the purge. The thumbnails stay until then. CROSS JOIN makes the marks the outer loop, so this
// reads as many rows as there are marks, not the queue.
const markedEmbeds = (extra: string) =>
  `FROM photo_tags t CROSS JOIN photos ON photos.id = t.photo_id
   WHERE t.tag IN ('${CLUTTER_YES}', '${CLUTTER_NO}') AND t.removed = 0 AND ${pending(KINDS.embed)} AND ${extra}`;

const isKind = (v: string): v is keyof typeof KINDS => v in KINDS;

// The position a result reports, when it does: both of lat and lon, in range. 0,0 is what a camera with no fix writes,
// so it is unknown (null), as everywhere.
const position = (a: Args): [number, number] | null => {
  if (a.lat == null && a.lon == null) return null;
  const lat = num(a.lat, "lat", -90, 90);
  const lon = num(a.lon, "lon", -180, 180);
  return lat !== 0 || lon !== 0 ? [lat, lon] : null;
};

const exifTime = (v: unknown, name: string): string => {
  const s = str(v, name, 40);
  if (!/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(\.\d+)?Z?$/.test(s)) throw invalid(`${name}: expected a time like 2019-07-04T12:34:56`);
  const stamp = wallClock(s);
  if (!stamp) throw invalid(`${name}: not a plausible capture time`);
  return stamp;
};

type Row = Record<string, SqlStorageValue>;

export class Work {
  constructor(
    private db: Db,
    private bucket: R2Bucket,
    private faces: FaceStore,
    private now: () => number = Date.now,
  ) {}

  // ---- claiming ----

  // Leases up to `limit` items of the given kinds, in the order named. `next_at` is when, with nobody doing anything,
  // something more becomes claimable (a lease runs out, a wait ends); null when nothing is waiting for time.
  claim(a: Args): { items: unknown[]; next_at: number | null } {
    if (!Array.isArray(a.kinds) || !a.kinds.length) throw invalid("kinds: expected a non-empty array of render, video, locate, faces, embed, reassign");
    const kinds = [...new Set(a.kinds.map((k) => str(k, "kinds[]", 20)))];
    for (const k of kinds) if (k !== "reassign" && !isKind(k)) throw invalid(`kinds: unknown kind ${k}`);
    const limit = a.limit === undefined ? 1 : int(a.limit, "limit", 1, MAX_CLAIM);
    const lease = a.lease_s === undefined ? LEASE_DEFAULT : int(a.lease_s, "lease_s", LEASE_MIN / 1000, LEASE_MAX / 1000) * 1000;
    // Dropbox is stopped (revoked link): a render or faces item would die in `OriginalLink` and count as a failed try.
    if (this.db.getState("work_stopped")) return { items: [], next_at: null };
    const t = this.now();
    const items: unknown[] = [];
    let next: number | null = null;
    const soonest = (at: number | null) => {
      if (at !== null && (next === null || at < next)) next = at;
    };
    for (const kind of kinds) {
      if (kind === "reassign") {
        if (items.length < limit) {
          const item = this.claimReassign(t, lease);
          if (item) items.push(item);
        }
        soonest(this.reassignAt(t));
        continue;
      }
      if (!isKind(kind)) continue;
      const k = KINDS[kind];
      const columns = `id, dropbox_id, path_display, size, content_hash, rev, width, height, ${k.tries} AS tries`;
      while (items.length < limit) {
        // Photos a person marked as clutter or not are embedded first: they are the examples.
        let rows = kind === "embed" ? this.db.rows(`SELECT ${columns} ${markedEmbeds(`${k.after} <= ?`)} ORDER BY ${k.after}, id LIMIT ?`, t, limit - items.length) : [];
        if (!rows.length) rows = this.db.rows(`SELECT ${columns} FROM photos WHERE ${queued(k)} AND ${k.after} <= ? ORDER BY ${k.after}, id LIMIT ?`, t, limit - items.length);
        if (!rows.length) break;
        for (const r of rows) {
          const tries = r.tries as number;
          if (tries >= MAX_TRIES) {
            // Leased again and again and never finished: the runner crashes on it.
            this.db.rows(`UPDATE photos SET ${k.state} = 'failed', ${k.error} = ? WHERE id = ?`, `leased ${tries} times without a result`, r.id as number);
            continue;
          }
          this.db.rows(`UPDATE photos SET ${k.tries} = ?, ${k.after} = ?, ${k.error} = NULL WHERE id = ?`, tries + 1, t + lease, r.id as number);
          const base = { kind, photo_id: r.id, dropbox_id: r.dropbox_id, version: thumbVersion(r.content_hash, r.rev), attempt: tries + 1, lease_until: t + lease };
          items.push(kind === "render" || kind === "video" || kind === "locate" ? { ...base, path: r.path_display, size: r.size } : { ...base, width: r.width ?? null, height: r.height ?? null });
        }
      }
      soonest(this.laterAt(k, t));
    }
    return { items, next_at: next };
  }

  // The earliest time after `t` at which a queued photo of this kind becomes claimable; null if none waits for time.
  private laterAt(k: Kind, t: number): number | null {
    const at = (from: string) => this.db.rows(`SELECT MIN(${k.after}) AS at ${from}`, t)[0].at as number | null;
    const times = [at(`FROM photos WHERE ${queued(k)} AND ${k.after} > ?`), k === KINDS.embed ? at(markedEmbeds(`${k.after} > ?`)) : null].filter((v) => v !== null);
    return times.length ? Math.min(...times) : null;
  }

  // What a `claim` of every kind would get right now, in a few words; null when it would get nothing.
  readyWork(): string | null {
    if (this.db.getState("work_stopped")) return null;
    const t = this.now();
    for (const [name, k] of this.wakingKinds()) {
      const ready = (from: string) => this.db.rows(`SELECT 1 ${from} LIMIT 1`, t).length > 0;
      if (ready(`FROM photos WHERE ${queued(k)} AND ${k.after} <= ?`) || (k === KINDS.embed && ready(markedEmbeds(`${k.after} <= ?`)))) return name === "render" ? "photos wait to be rendered" : name === "video" ? "videos wait for their poster" : name === "locate" ? "videos wait for their location" : name === "embed" ? "photos wait for their embedding" : "photos wait for their faces";
    }
    return this.reassignReady() ? "a face reassign pass is due" : null;
  }

  // When, with nobody doing anything, something more becomes claimable (what `claim` calls next_at); null for never.
  nextDueAt(): number | null {
    if (this.db.getState("work_stopped")) return null;
    const t = this.now();
    let next = this.reassignAt(t);
    for (const [, k] of this.wakingKinds()) {
      const at = this.laterAt(k, t);
      if (at !== null && (next === null || at < next)) next = at;
    }
    return next;
  }

  // The kinds whose work is a reason to wake the machine. A runner that could not load the embedding model does not
  // claim `embed`, and would be woken for it forever: that kind counts only once the runner has said it does it.
  private wakingKinds(): [string, Kind][] {
    const report = this.db.rows("SELECT report FROM runner_report")[0];
    const embeds = !!report && !!(JSON.parse(report.report as string) as { kinds?: string[] }).kinds?.includes("embed");
    return Object.entries(KINDS).filter(([name]) => name !== "embed" || embeds);
  }

  private claimReassign(t: number, lease: number): unknown | null {
    const seq = Number(this.db.getState("reassign_seq")) || 0;
    if (seq <= (Number(this.db.getState("reassign_done")) || 0) || Math.max((Number(this.db.getState("reassign_after")) || 0), (Number(this.db.getState("reassign_lease")) || 0)) > t) return null;
    const tries = (Number(this.db.getState("reassign_tries")) || 0) + 1;
    this.db.setState("reassign_tries", tries);
    this.db.setState("reassign_lease", t + lease);
    this.db.setState("reassign_claimed", seq);
    this.db.setState("reassign_error", null);
    return { kind: "reassign", attempt: tries, lease_until: t + lease };
  }

  private reassignAt(t: number): number | null {
    const seq = Number(this.db.getState("reassign_seq")) || 0;
    if (seq <= (Number(this.db.getState("reassign_done")) || 0)) return null;
    const after = Math.max(Number(this.db.getState("reassign_after")) || 0, Number(this.db.getState("reassign_lease")) || 0);
    return after > t ? after : null;
  }

  // True when a `claim` of `reassign` would get the pass now: wanted, its quiet period over, nobody holding it. The
  // quiet period (and a failed try's wait) is `reassign_after`, the holder's lease `reassign_lease`; a lease an older
  // build kept in `reassign_after` just runs out as a quiet period would.
  reassignReady(): boolean {
    const seq = Number(this.db.getState("reassign_seq")) || 0;
    return seq > (Number(this.db.getState("reassign_done")) || 0) && Math.max((Number(this.db.getState("reassign_after")) || 0), (Number(this.db.getState("reassign_lease")) || 0)) <= this.now();
  }

  // ---- giving back and extending ----

  // The claims a Release or Extend names: `{kind, photo_id, attempt, version}`, or `{kind: "reassign", attempt}`.
  private claims(a: Args): Args[] {
    const items = list(a.items, "items", MAX_CLAIM);
    if (!items.length) throw invalid("items: expected at least one claim");
    return items.map((raw, i) => {
      const c = obj(raw, `items[${i}]`);
      const kind = str(c.kind, `items[${i}].kind`, 20);
      if (kind !== "reassign" && !isKind(kind)) throw invalid(`items[${i}].kind: unknown kind ${kind}`);
      int(c.attempt, `items[${i}].attempt`);
      if (kind !== "reassign") {
        int(c.photo_id, `items[${i}].photo_id`);
        str(c.version, `items[${i}].version`, 64);
      }
      return c;
    });
  }

  // Applies `act` to each claim that is still the current one; a stale one (claimed again, changed, finished) is
  // reported in `stale` and does not stop the others.
  private eachClaim(a: Args, act: (kind: string, c: Args, i: number) => void): { index: number; message: string }[] {
    const stale: { index: number; message: string }[] = [];
    this.claims(a).forEach((c, i) => {
      try {
        const kind = c.kind as string;
        if (kind === "reassign") this.reassignCurrent(c);
        else this.current(kind as keyof typeof KINDS, c);
        act(kind, c, i);
      } catch (e) {
        if (!(e instanceof RpcError)) throw e;
        stale.push({ index: i, message: e.message });
      }
    });
    return stale;
  }

  // Gives claimed items back: they can be claimed at once and the claim is not counted as a try.
  release(a: Args): { released: number; stale: { index: number; message: string }[] } {
    let released = 0;
    const stale = this.eachClaim(a, (kind, c) => {
      if (kind === "reassign") {
        this.db.setState("reassign_tries", Math.max((Number(this.db.getState("reassign_tries")) || 0) - 1, 0));
        this.db.setState("reassign_lease", 0);
        // Corrections made since the claim have set their own quiet period: leave it.
        if ((Number(this.db.getState("reassign_seq")) || 0) <= (Number(this.db.getState("reassign_claimed")) || 0)) this.db.setState("reassign_after", 0);
      } else {
        const k = KINDS[kind as keyof typeof KINDS];
        this.db.rows(`UPDATE photos SET ${k.tries} = MAX(${k.tries} - 1, 0), ${k.after} = 0 WHERE id = ?`, c.photo_id as number);
      }
      released++;
    });
    return { released, stale };
  }

  // Moves the lease of claimed items to `lease_s` from now (never earlier than it was).
  extend(a: Args): { extended: { index: number; lease_until: number }[]; stale: { index: number; message: string }[] } {
    const lease = a.lease_s === undefined ? LEASE_DEFAULT : int(a.lease_s, "lease_s", LEASE_MIN / 1000, LEASE_MAX / 1000) * 1000;
    const until = this.now() + lease;
    const extended: { index: number; lease_until: number }[] = [];
    const stale = this.eachClaim(a, (kind, c, index) => {
      if (kind === "reassign") {
        const held = Math.max((Number(this.db.getState("reassign_lease")) || 0), until);
        this.db.setState("reassign_lease", held);
        extended.push({ index, lease_until: held });
      } else {
        const k = KINDS[kind as keyof typeof KINDS];
        const r = this.db.rows(`UPDATE photos SET ${k.after} = MAX(${k.after}, ?) WHERE id = ? RETURNING ${k.after} AS after`, until, c.photo_id as number)[0];
        extended.push({ index, lease_until: r.after as number });
      }
    });
    return { extended, stale };
  }

  // ---- results ----

  // The photo a result is about, if the result is still wanted: the same content, and the same claim.
  private current(kind: keyof typeof KINDS, a: Args): Row {
    const k = KINDS[kind];
    const id = int(a.photo_id, "photo_id");
    const attempt = int(a.attempt, "attempt");
    const version = str(a.version, "version", 64);
    const r = this.db.rows(
      `SELECT id, dropbox_id, content_hash, rev, lat, lon, width, height, ${k.tries} AS tries FROM photos WHERE id = ? AND ${kind === "embed" ? pending(k) : wanted(k)}`, id,
    )[0];
    if (!r) throw new RpcError("conflict", `photo ${id} is not waiting for ${kind} any more`);
    if (thumbVersion(r.content_hash, r.rev) !== version) throw new RpcError("conflict", `photo ${id} has new content since it was claimed`);
    if (r.tries !== attempt) throw new RpcError("conflict", `photo ${id} has been claimed again (attempt ${String(r.tries)})`);
    return r;
  }

  async finish(a: Args): Promise<Record<string, never>> {
    const kind = str(a.kind, "kind", 20);
    if (kind === "reassign") return this.finishReassign(a);
    if (kind === "render") return this.finishRender(a);
    if (kind === "video") return this.finishVideo(a);
    if (kind === "locate") return this.finishLocate(a);
    if (kind === "faces") return this.finishFaces(a);
    if (kind === "embed") return this.finishEmbed(a);
    throw invalid(`kind: unknown kind ${kind}`);
  }

  private async finishRender(a: Args): Promise<Record<string, never>> {
    const r = this.current("render", a);
    const version = thumbVersion(r.content_hash, r.rev);
    for (const size of ["lg", "sm"]) {
      const o = await this.bucket.head(`thumbs/${r.dropbox_id}/${size}.jpg`);
      if (o?.customMetadata?.version !== version) throw invalid(`the ${size} thumbnail is not uploaded for this version: PUT /runner/thumb/${r.dropbox_id}/${size}?version=${version}`);
    }
    // The dates the runner read from the whole file; they fill what the Worker's read of the first bytes left empty.
    const time = (name: string) => (a[name] == null ? null : exifTime(a[name], name));
    const dates = [time("exif_original"), time("exif_digitized"), time("exif_modified"), time("gps_time")];
    const zone = a.exif_offset == null ? null : str(a.exif_offset, "exif_offset", 6);
    if (zone !== null && !/^[+-]\d\d:\d\d$/.test(zone)) throw invalid("exif_offset: expected an offset like +02:00");
    const place = position(a);
    let size: [number, number] | null = null;
    if (a.width != null || a.height != null) size = [int(a.width, "width", 1, 200_000), int(a.height, "height", 1, 200_000)];
    const cur = this.current("render", a); // nothing changed while the thumbnails were being looked at
    const noPlace = cur.lat === null && cur.lon === null;
    this.db.rows(
      `UPDATE photos SET thumb_state = 'done', error = NULL, render_state = 'done', render_error = NULL, render_after = 0,
         date_exif_original = COALESCE(date_exif_original, ?), date_exif_digitized = COALESCE(date_exif_digitized, ?),
         date_exif_modified = COALESCE(date_exif_modified, ?), date_gps = COALESCE(date_gps, ?), exif_offset = COALESCE(exif_offset, ?),
         lat = ?, lon = ?, width = ?, height = ? WHERE id = ?`,
      ...dates, zone,
      noPlace && place ? place[0] : (cur.lat as number | null), noPlace && place ? place[1] : (cur.lon as number | null),
      cur.width === null && size ? size[0] : (cur.width as number | null), cur.height === null && size ? size[1] : (cur.height as number | null),
      cur.id as number,
    );
    // Taken at is the first source in the owner's order that the photo has, even before the metadata stage has run.
    if (dates.some((d) => d !== null)) {
      const { at, source } = derived(this.db.dateOrder());
      this.faces.touchPhotos(`id = ? AND (taken_at IS NOT ${at} OR taken_source IS NOT ${source})`, cur.id as number);
      this.db.rows(`UPDATE photos SET ${deriveDate(this.db.dateOrder())} WHERE id = ?`, cur.id as number);
    }
    return {};
  }

  // A video's poster is its thumbnails, and the preview clip is optional: the runner says whether it made one. The
  // length and the displayed size are the file's own. Its recording time is a camera wall clock when the file gave a
  // zone (the same as an EXIF original date with an offset), else true UTC (as a GPS time is).
  private async finishVideo(a: Args): Promise<Record<string, never>> {
    const r = this.current("video", a);
    const version = thumbVersion(r.content_hash, r.rev);
    const preview = a.preview === true;
    const objects: [string, string][] = [["lg", "jpg"], ["sm", "jpg"], ...(preview ? [["preview", "mp4"] as [string, string]] : [])];
    for (const [name, ext] of objects) {
      const o = await this.bucket.head(`thumbs/${r.dropbox_id}/${name}.${ext}`);
      if (o?.customMetadata?.version !== version) {
        throw invalid(`the ${name} ${name === "preview" ? "clip" : "thumbnail"} is not uploaded for this version: PUT /runner/${name === "preview" ? "preview" : "thumb"}/${r.dropbox_id}/${name === "preview" ? "" : name}?version=${version}`);
      }
    }
    const duration = a.duration == null ? null : num(a.duration, "duration", 0.001, 10_000_000);
    const width = int(a.width, "width", 1, 200_000);
    const height = int(a.height, "height", 1, 200_000);
    const recorded = a.recorded == null ? null : exifTime(a.recorded, "recorded");
    const zone = a.recorded_offset == null ? null : str(a.recorded_offset, "recorded_offset", 6);
    if (zone !== null && (recorded === null || !/^[+-]\d\d:\d\d$/.test(zone))) throw invalid("recorded_offset: expected an offset like +02:00 with recorded");
    const place = position(a);
    const cur = this.current("video", a); // nothing changed while the objects were looked at
    // The file's own location fills only a photo with none: Dropbox's media info, or a person, may have said where.
    const noPlace = cur.lat === null && cur.lon === null && place !== null;
    this.db.rows(
      `UPDATE photos SET thumb_state = 'done', error = NULL, video_state = 'done', video_error = NULL, video_after = 0,
         locate_state = 'done', locate_error = NULL, locate_after = 0, duration = ?, preview = ?, width = ?, height = ?, lat = ?, lon = ? WHERE id = ?`,
      duration, preview ? 1 : null, width, height, noPlace ? place[0] : (cur.lat as number | null), noPlace ? place[1] : (cur.lon as number | null), cur.id as number,
    );
    if (!preview) await this.bucket.delete(`thumbs/${r.dropbox_id}/preview.mp4`); // a clip of the file before it changed
    if (recorded !== null) {
      if (zone !== null) {
        this.db.rows(
          `UPDATE photos SET exif_offset = CASE WHEN date_exif_original IS NULL THEN ? ELSE exif_offset END,
             date_exif_original = COALESCE(date_exif_original, ?) WHERE id = ?`, zone, recorded, cur.id as number,
        );
      } else {
        this.db.rows("UPDATE photos SET date_gps = COALESCE(date_gps, ?) WHERE id = ?", recorded, cur.id as number);
      }
      const { at, source } = derived(this.db.dateOrder());
      this.faces.touchPhotos(`id = ? AND (taken_at IS NOT ${at} OR taken_source IS NOT ${source})`, cur.id as number);
      this.db.rows(`UPDATE photos SET ${deriveDate(this.db.dateOrder())} WHERE id = ?`, cur.id as number);
    }
    return {};
  }

  // The location of a video already indexed, read from its tags: it is stored only for a video with none, and a video
  // with no location tag is done with nothing stored.
  private finishLocate(a: Args): Record<string, never> {
    const place = position(a);
    const cur = this.current("locate", a);
    const noPlace = cur.lat === null && cur.lon === null && place !== null;
    this.db.rows(
      "UPDATE photos SET locate_state = 'done', locate_error = NULL, locate_after = 0, lat = ?, lon = ? WHERE id = ?",
      noPlace ? place[0] : (cur.lat as number | null), noPlace ? place[1] : (cur.lon as number | null), cur.id as number,
    );
    return {};
  }

  // Keeps the faces of one photo for this claim: the old ones are replaced (see FaceStore.store). The crops are
  // uploaded next, and `finish` checks that they all are.
  async storeFaces(a: Args): Promise<{ faces: { id: number; person_id: number | null; assigned_by: "user" | null }[] }> {
    const r = this.current("faces", a);
    const model = str(a.model, "model", 100);
    const faces = parseNewFaces(a.faces);
    return { faces: this.faces.store(r.id as number, faces, this.now(), model).map((f) => ({ id: f.id, person_id: f.personId, assigned_by: f.assignedBy })) };
  }

  private async finishFaces(a: Args): Promise<Record<string, never>> {
    const model = str(a.model, "model", 100);
    const r = this.current("faces", a);
    const live = this.db.rows("SELECT id FROM faces WHERE photo_id = ? AND gone = 0", r.id as number).map((f) => f.id as number);
    const heads = await Promise.all(live.map((id) => this.bucket.head(`faces/${id}.jpg`)));
    const missing = live.filter((_, i) => !heads[i]);
    if (missing.length) throw invalid(`no crop uploaded for face ${missing.join(", ")}: PUT /runner/face/<id>`);
    const cur = this.current("faces", a);
    this.db.rows("UPDATE photos SET face_state = 'done', face_model = ?, face_error = NULL, face_after = 0 WHERE id = ?", model, cur.id as number);
    return {};
  }

  private finishEmbed(a: Args): Record<string, never> {
    const model = str(a.model, "model", 100);
    const embedding = decodeEmbedding(a.embedding, "embedding", IMAGE_DIM);
    this.db.tx(() => {
      const id = this.current("embed", a).id as number;
      this.db.rows("INSERT OR REPLACE INTO photo_embeddings (photo_id, model, embedding) VALUES (?, ?, ?)", id, model, embedding.buffer as ArrayBuffer);
      this.db.rows("UPDATE photos SET embed_state = 'done', embed_error = NULL, embed_after = 0 WHERE id = ?", id);
    });
    return {};
  }

  private finishReassign(a: Args): Record<string, never> {
    this.reassignCurrent(a);
    this.db.setState("reassign_done", this.db.getState("reassign_claimed"));
    this.db.setState("reassign_tries", null);
    this.db.setState("reassign_error", null);
    this.db.setState("reassign_lease", 0);
    // Corrections made during the pass keep their quiet period.
    if ((Number(this.db.getState("reassign_seq")) || 0) <= (Number(this.db.getState("reassign_done")) || 0)) this.db.setState("reassign_after", 0);
    return {};
  }

  private reassignCurrent(a: Args): void {
    const attempt = int(a.attempt, "attempt");
    if (attempt !== Number(this.db.getState("reassign_tries")) || (Number(this.db.getState("reassign_claimed")) || 0) <= (Number(this.db.getState("reassign_done")) || 0)) {
      throw new RpcError("conflict", "the reassign pass was claimed again, or is already finished");
    }
  }

  // A failed try: it waits and is tried again, until MAX_TRIES (or `permanent`) leaves it failed until someone retries it.
  fail(a: Args): { state: "pending" | "failed"; retry_at: number | null } {
    const kind = str(a.kind, "kind", 20);
    // A runner may send a long stderr tail: it is cut, not refused, so the failure is still recorded.
    if (typeof a.error !== "string" || !a.error) throw invalid("error: expected a non-empty string");
    const error = a.error.slice(0, 300);
    const t = this.now();
    if (kind === "reassign") {
      this.reassignCurrent(a);
      const tries = Number(this.db.getState("reassign_tries"));
      const at = t + Math.min(waitAfter(tries), REASSIGN_WAIT_MAX);
      this.db.setState("reassign_after", at);
      this.db.setState("reassign_lease", 0);
      this.db.setState("reassign_error", error);
      return { state: "pending", retry_at: at };
    }
    if (!isKind(kind)) throw invalid(`kind: unknown kind ${kind}`);
    const k = KINDS[kind];
    const r = this.current(kind, a);
    const tries = r.tries as number;
    if (a.permanent === true || tries >= MAX_TRIES) {
      this.db.rows(`UPDATE photos SET ${k.state} = 'failed', ${k.error} = ?, ${k.after} = 0 WHERE id = ?`, error, r.id as number);
      return { state: "failed", retry_at: null };
    }
    const at = t + waitAfter(tries);
    this.db.rows(`UPDATE photos SET ${k.after} = ?, ${k.error} = ? WHERE id = ?`, at, error, r.id as number);
    return { state: "pending", retry_at: at };
  }

  // Photos whose faces were found by another model go back in the queue, `unit` at a time so no call writes the whole
  // table. The model is kept in state and `requeueStep` (the alarm) does the rest. Returns how many this batch did.
  requeueFaces(model: string, unit: number): number {
    this.db.setState("requeue_faces", JSON.stringify({ model, at: 0 }));
    return this.requeueBatch(unit);
  }

  // The next batch of a requeue under way; true if it requeued any.
  requeueStep(unit: number): boolean {
    return this.requeueBatch(unit) > 0;
  }

  private requeueBatch(unit: number): number {
    const state = JSON.parse(this.db.getState("requeue_faces") ?? "null") as { model: string; at: number } | null;
    if (!state) return 0;
    const ids = this.db.rows(
      `UPDATE photos SET face_state = 'pending', face_tries = 0, face_after = 0, face_error = NULL
       WHERE id IN (SELECT id FROM photos WHERE id > ? AND face_state = 'done' AND face_model IS NOT ? AND kind = 'photo' AND deleted_at IS NULL ORDER BY id LIMIT ?)
       RETURNING id`, state.at, state.model, unit,
    ).map((r) => r.id as number);
    if (ids.length < unit) this.db.setState("requeue_faces", null);
    else this.db.setState("requeue_faces", JSON.stringify({ model: state.model, at: Math.max(...ids) }));
    return ids.length;
  }

  // ---- reading ----

  // The version a thumbnail or preview upload must carry, for a photo or video whose thumbnails the runner is making;
  // null if none is wanted.
  renderTarget(dropboxId: string): string | null {
    const r = this.db.rows(`SELECT content_hash, rev FROM photos WHERE dropbox_id = ? AND (${wanted(KINDS.render)} OR ${wanted(KINDS.video)})`, dropboxId)[0];
    return r ? thumbVersion(r.content_hash, r.rev) : null;
  }

  faceLive(id: number): boolean {
    return this.db.rows("SELECT 1 FROM faces WHERE id = ? AND gone = 0", id).length > 0;
  }

  depths(failed: { render: number; faces: number; video: number; locate: number; embed: number }): Record<WorkKind, QueueDepth> {
    const t = this.now();
    const count = (kind: keyof typeof KINDS, extra: string) => {
      const k = KINDS[kind];
      return this.db.rows(`SELECT COUNT(*) AS n FROM photos WHERE ${queued(k)} AND ${extra.replaceAll("AFTER", k.after).replaceAll("ERROR", k.error)}`, t)[0].n as number;
    };
    const one = (kind: keyof typeof KINDS, f: number): QueueDepth => ({
      ready: count(kind, "AFTER <= ?"),
      leased: count(kind, "AFTER > ? AND ERROR IS NULL"),
      waiting: count(kind, "AFTER > ? AND ERROR IS NOT NULL"),
      failed: f,
    });
    const seq = Number(this.db.getState("reassign_seq")) || 0;
    const wanted = seq > (Number(this.db.getState("reassign_done")) || 0);
    const after = Number(this.db.getState("reassign_after")) || 0;
    const held = (Number(this.db.getState("reassign_lease")) || 0) > t;
    return {
      render: one("render", failed.render),
      video: one("video", failed.video),
      locate: one("locate", failed.locate),
      faces: one("faces", failed.faces),
      embed: one("embed", failed.embed),
      reassign: { ready: wanted && !held && after <= t ? 1 : 0, leased: wanted && held ? 1 : 0, waiting: wanted && !held && after > t ? 1 : 0, failed: 0 },
    };
  }
}
