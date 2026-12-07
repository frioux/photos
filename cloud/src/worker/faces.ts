import type { BulkRebuildResult, FaceRef, MixedPerson, PersonPictures, PeopleResponse, PersonSummary, PhotoFace, RebuildResult } from "../shared/types";
import { oneLine } from "./http";
import { int, invalid, list, num, obj, str, type Args } from "./rpc";

type Row = Record<string, SqlStorageValue>;

// A condition on `photos` (named as `photos`) and its arguments.
export interface PhotoCondition {
  where: string;
  args: SqlStorageValue[];
}

// What the face store needs of the Library: SQL, its key/value state and a transaction.
export interface Db {
  rows(query: string, ...args: SqlStorageValue[]): Row[];
  getState(key: string): string | null;
  setState(key: string, value: string | number | null): void;
  tx<T>(f: () => T): T;
  // The owner's order of the date sources, complete.
  dateOrder(): string[];
}

const DAY = 86_400_000;
// A change stays in the log, and can be undone, this long.
const CHANGE_LOG_KEEP = 30 * DAY;
// A face replaced or dropped stays as a marker this long, so a runner that was away still hears of it.
const GONE_KEEP = 7 * DAY;
const GONE_PURGE_UNIT = 500;
// A person made by clustering needs this many unassigned faces; the Worker enforces it.
export const MIN_CLUSTER = 5;
// Boxes of a re-run photo that overlap at least this much (intersection over union) are the same face.
export const IOU_MATCH = 0.4;
export const EMBEDDING_BYTES = 512 * 4;
export const MAX_FACES_PER_PHOTO = 200;
// Pulling faces: a page of 500 is about 1.4 MB of blobs, 2 MB with base64 and 3 MB as JSON text.
export const PULL_DEFAULT = 500;
export const PULL_MAX = 1000;
export const PULL_PEOPLE_DEFAULT = 1000;
export const PULL_PEOPLE_MAX = 5000;
export const MAX_ASSIGNMENTS = 1000;
export const MAX_GROUPS = 200;
export const MAX_GROUP_FACES = 5000;
export const MAX_CORRECTION = 500;
// A pass over the library is wanted this long after the last correction, so a burst of corrections makes one.
export const REASSIGN_QUIET = 30_000;
// A person looks like more than one when, in at least this many photos and at least this share of their photos, they
// have two or more faces. Mirrors and photos of photos make a few honest duplicates; a mixed-up person has far more.
const MIXED_MIN_TWICE = 3;
const MIXED_MIN_SHARE = 0.02;
// Most people one rebuild call takes.
export const MAX_REBUILD = 200;
// What Representatives takes: people a call, suggested pictures and core faces a person.
export const MAX_REPRESENTATIVE_PEOPLE = 500;
export const MAX_REPRESENTATIVES = 12;
export const MAX_CORE = 5;
// Suggested pictures when the runner has sent none: the sharpest faces.
const SHARPEST = 8;

export const FACE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS people (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    hidden INTEGER NOT NULL DEFAULT 0,
    cover_face_id INTEGER,
    -- 1 while the cover is one a user chose (it stays while that face is live and in the person).
    cover_chosen INTEGER NOT NULL DEFAULT 0,
    -- Face ids as JSON, from the runner (Representatives): faces to suggest as the picture, most typical first, and a
    -- few that are surely one individual, for rebuild seeds. Read only after checking each face is still in the person.
    representatives TEXT,
    core_faces TEXT
  );
  -- No foreign keys: the Library removes things in order, and a removed face stays as a marker (gone = 1, no
  -- embedding) until the runner has had time to hear of it.
  CREATE TABLE IF NOT EXISTS faces (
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
    gone_at INTEGER,
    model TEXT
  );
  CREATE TABLE IF NOT EXISTS face_rejections (
    face_id INTEGER NOT NULL,
    person_id INTEGER NOT NULL,
    PRIMARY KEY (face_id, person_id)
  ) WITHOUT ROWID;
  -- Crops in R2 whose face row has been purged.
  CREATE TABLE IF NOT EXISTS face_trash (face_id INTEGER PRIMARY KEY);
  -- What the people search and the people counts read (covering: they never touch the 2 KB embedding rows).
  CREATE INDEX IF NOT EXISTS faces_person ON faces (person_id, photo_id) WHERE gone = 0;
  -- The best face of a person, for their cover.
  CREATE INDEX IF NOT EXISTS faces_cover ON faces (person_id, det_score DESC) WHERE gone = 0;
  CREATE INDEX IF NOT EXISTS faces_photo ON faces (photo_id) WHERE gone = 0;
  -- The faces with no person yet, found by the assignment pass.
  CREATE INDEX IF NOT EXISTS faces_unassigned ON faces (gone, person_id, assigned_by) WHERE gone = 0 AND person_id IS NULL AND assigned_by IS NULL;
  -- The runner's embedding sync reads in (rev, id) order.
  CREATE INDEX IF NOT EXISTS faces_rev ON faces (rev, id);
  CREATE INDEX IF NOT EXISTS faces_gone ON faces (gone_at) WHERE gone = 1;
  CREATE INDEX IF NOT EXISTS face_rejections_person ON face_rejections (person_id);
  -- How alike two people are, computed by the runner and replaced a generation at a time (merging.ts). person_a < person_b.
  CREATE TABLE IF NOT EXISTS person_similarity (
    generation INTEGER NOT NULL,
    person_a INTEGER NOT NULL,
    person_b INTEGER NOT NULL,
    score REAL NOT NULL,
    faces_a TEXT NOT NULL,
    faces_b TEXT NOT NULL,
    PRIMARY KEY (generation, person_a, person_b)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS person_similarity_a ON person_similarity (person_a, generation, score DESC);
  CREATE INDEX IF NOT EXISTS person_similarity_b ON person_similarity (person_b, generation, score DESC);
  CREATE INDEX IF NOT EXISTS person_similarity_score ON person_similarity (generation, score DESC);
  -- "These are different people", said by a user. person_a < person_b. The id is the runner's watermark.
  CREATE TABLE IF NOT EXISTS person_different (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    person_a INTEGER NOT NULL,
    person_b INTEGER NOT NULL,
    by_user TEXT NOT NULL,
    at INTEGER NOT NULL,
    UNIQUE (person_a, person_b)
  );
  CREATE INDEX IF NOT EXISTS person_different_b ON person_different (person_b);
  -- Changes to people that Undo can take back, newest last: merges (the runner's and a user's) and rebuilds, one row per
  -- source or person. person_id is the person the faces went into (merges) or were taken out of (rebuilds); a later
  -- merge of that person moves it to the survivor. face_ids (JSON) are exactly the faces moved or released. For a merge,
  -- name and hidden are the source's, took_name says the target had none and took the source's, and target_hidden is
  -- what the target's flag was before. For a rebuild they are the person's, in case it was deleted.
  CREATE TABLE IF NOT EXISTS change_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('auto_merge', 'merge', 'rebuild')),
    at INTEGER NOT NULL,
    by_user TEXT,
    person_id INTEGER NOT NULL,
    source_id INTEGER,
    score REAL,
    faces INTEGER NOT NULL,
    face_ids TEXT NOT NULL,
    name TEXT,
    hidden INTEGER NOT NULL DEFAULT 0,
    took_name INTEGER NOT NULL DEFAULT 0,
    target_hidden INTEGER,
    undone_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS change_log_person ON change_log (person_id);
  CREATE INDEX IF NOT EXISTS change_log_at ON change_log (at);
  -- What changed about a person (made, named or un-named, hidden or shown, deleted), written by triggers so that no way of
  -- changing a person can miss it. The runner's PullPeople reads the latest row of each person after its watermark (seq).
  -- A person who no longer exists is a "gone" marker; markers and superseded rows go after GONE_KEEP.
  CREATE TABLE IF NOT EXISTS people_changes (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    person_id INTEGER NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS people_changes_person ON people_changes (person_id, seq);
  CREATE INDEX IF NOT EXISTS people_changes_at ON people_changes (at);
  CREATE TRIGGER IF NOT EXISTS people_changed_insert AFTER INSERT ON people BEGIN
    INSERT INTO people_changes (person_id, at) VALUES (NEW.id, strftime('%s', 'now') * 1000);
  END;
  CREATE TRIGGER IF NOT EXISTS people_changed_update AFTER UPDATE OF name, hidden ON people
  WHEN OLD.name IS NOT NEW.name OR OLD.hidden != NEW.hidden BEGIN
    INSERT INTO people_changes (person_id, at) VALUES (NEW.id, strftime('%s', 'now') * 1000);
  END;
  CREATE TRIGGER IF NOT EXISTS people_changed_delete AFTER DELETE ON people BEGIN
    INSERT INTO people_changes (person_id, at) VALUES (OLD.id, strftime('%s', 'now') * 1000);
  END;
`;

export interface NewFace {
  x: number;
  y: number;
  w: number;
  h: number;
  detScore: number;
  embedding: Uint8Array;
}

export interface StoredFace {
  id: number;
  personId: number | null;
  assignedBy: "user" | null;
}

export interface FaceChange {
  personId?: number;
  newPerson?: string;
  reject?: boolean;
}

export const toBase64 = (buf: ArrayBuffer): string => {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x2000) s += String.fromCharCode(...bytes.subarray(i, i + 0x2000));
  return btoa(s);
};

// 512 little-endian float32, L2-normalized, as base64: anything else is refused.
export function decodeEmbedding(v: unknown, name: string): Uint8Array {
  const text = str(v, name, 4000);
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
  } catch {
    throw invalid(`${name}: not base64`);
  }
  if (bytes.length !== EMBEDDING_BYTES) throw invalid(`${name}: expected ${EMBEDDING_BYTES} bytes (512 float32), got ${bytes.length}`);
  const floats = new Float32Array(bytes.buffer);
  let sum = 0;
  for (const f of floats) {
    if (!Number.isFinite(f)) throw invalid(`${name}: contains a NaN or infinity`);
    sum += f * f;
  }
  if (Math.abs(Math.sqrt(sum) - 1) > 0.02) throw invalid(`${name}: not L2-normalized (norm ${Math.sqrt(sum).toFixed(3)})`);
  return bytes;
}

export function parseNewFaces(v: unknown): NewFace[] {
  return list(v, "faces", MAX_FACES_PER_PHOTO).map((raw, i) => {
    const f = obj(raw, `faces[${i}]`);
    const box = obj(f.box, `faces[${i}].box`);
    const x = num(box.x, "box.x", 0, 1);
    const y = num(box.y, "box.y", 0, 1);
    const w = num(box.w, "box.w", 1e-6, 1);
    const h = num(box.h, "box.h", 1e-6, 1);
    if (x + w > 1.001 || y + h > 1.001) throw invalid(`faces[${i}].box: extends past the image`);
    return { x, y, w, h, detScore: num(f.det_score, "det_score", 0, 1), embedding: decodeEmbedding(f.embedding, `faces[${i}].embedding`) };
  });
}

type Box = { x: number; y: number; w: number; h: number };

export function iou(a: Box, b: Box): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  if (w <= 0 || h <= 0) return 0;
  const inter = w * h;
  return inter / (a.w * a.h + b.w * b.h - inter);
}

const ids = (list: number[]) => JSON.stringify(list);
const IN_LIST = "IN (SELECT value FROM json_each(?))";
// Faces of photos that have not been removed from Dropbox or put in the bin (their faces stay as they are meanwhile).
export const LIVE_PHOTO = "EXISTS (SELECT 1 FROM photos ph WHERE ph.id = f.photo_id AND ph.deleted_at IS NULL AND ph.trashed_at IS NULL)";
// The picture a person shows: their chosen or suggested cover while its photo is live, else their sharpest live face.
const COVER = `COALESCE(
  (SELECT f.id FROM faces f WHERE f.id = p.cover_face_id AND ${LIVE_PHOTO}),
  CASE WHEN p.cover_face_id IS NULL THEN NULL ELSE (SELECT f.id FROM faces f WHERE f.person_id = p.id AND f.gone = 0 AND ${LIVE_PHOTO} ORDER BY f.det_score DESC LIMIT 1) END)`;

export class FaceStore {
  constructor(private db: Db) {}

  private nextRev(): number {
    const n = (Number(this.db.getState("face_rev")) || 0) + 1;
    this.db.setState("face_rev", n);
    return n;
  }

  // The faces of the photos that match `where` (a condition on `photos`) get a new rev, so the runner hears of a
  // photo's new date. Call it before the write that changes the date, with a condition that only the photos whose
  // date will change meet; no rev is spent when there are none.
  touchPhotos(where: string, ...args: SqlStorageValue[]): void {
    const some = `f.gone = 0 AND f.photo_id IN (SELECT id FROM photos WHERE ${where})`;
    if (!this.db.rows(`SELECT 1 FROM faces f WHERE ${some} LIMIT 1`, ...args).length) return;
    this.db.rows(`UPDATE faces AS f SET rev = ? WHERE ${some}`, this.nextRev(), ...args);
  }

  // Asks for a reassign pass once the corrections stop for a while (see `Work`).
  markReassign(now: number): void {
    this.db.setState("reassign_seq", (Number(this.db.getState("reassign_seq")) || 0) + 1);
    this.db.setState("reassign_after", now + REASSIGN_QUIET);
  }

  // ---- storing what the runner found ----

  // Replaces the faces of a photo: the old rows become markers, and a new face that overlaps an old one the user
  // had decided about (a person, or "not this person") takes the decision, with its rejections. Auto assignments
  // are not carried: their embeddings are gone, so the runner assigns the new faces again.
  store(photoId: number, faces: NewFace[], now: number, model: string): StoredFace[] {
    return this.db.tx(() => {
      const old = this.db.rows("SELECT id, x, y, w, h, person_id, assigned_by FROM faces WHERE photo_id = ? AND gone = 0", photoId);
      const rev = this.nextRev();
      const pairs: { i: number; j: number; v: number }[] = [];
      old.forEach((o, i) =>
        faces.forEach((f, j) => {
          const v = iou(o as unknown as Box, f);
          if (v >= IOU_MATCH) pairs.push({ i, j, v });
        }),
      );
      pairs.sort((a, b) => b.v - a.v);
      const match = new Map<number, number>();
      const used = new Set<number>();
      for (const p of pairs) {
        if (match.has(p.j) || used.has(p.i)) continue;
        match.set(p.j, p.i);
        used.add(p.i);
      }
      this.db.rows("UPDATE faces SET gone = 1, gone_at = ?, rev = ?, embedding = x'' WHERE photo_id = ? AND gone = 0", now, rev, photoId);
      const touched = new Set<number>(old.flatMap((o) => (o.person_id === null ? [] : [o.person_id as number])));
      const out = faces.map((f, j): StoredFace => {
        const o = match.has(j) ? old[match.get(j)!] : null;
        const keep = o !== null && o.assigned_by === "user";
        const personId = keep ? (o.person_id as number | null) : null;
        const id = this.db.rows(
          `INSERT INTO faces (photo_id, x, y, w, h, det_score, embedding, person_id, assigned_by, rev, model) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
          photoId, f.x, f.y, f.w, f.h, f.detScore, f.embedding.buffer as ArrayBuffer, personId, keep ? "user" : null, rev, model,
        )[0].id as number;
        if (keep) this.db.rows("INSERT INTO face_rejections SELECT ?, person_id FROM face_rejections WHERE face_id = ?", id, o.id as number);
        if (personId !== null) touched.add(personId);
        return { id, personId, assignedBy: keep ? "user" : null };
      });
      for (const o of old) this.db.rows("DELETE FROM face_rejections WHERE face_id = ?", o.id as number);
      this.touch(touched);
      this.purgeGone(now);
      return out;
    });
  }

  // Marks the faces of the photos a `WHERE` picks (on `photos`) as gone, ahead of the photos' deletion.
  dropPhotos(where: string, now: number, ...args: SqlStorageValue[]): void {
    const hit = this.db.rows(`SELECT 1 FROM faces WHERE gone = 0 AND photo_id IN (SELECT id FROM photos WHERE ${where}) LIMIT 1`, ...args);
    if (!hit.length) return;
    const rev = this.nextRev();
    const people = this.db.rows(
      `SELECT DISTINCT person_id FROM faces WHERE gone = 0 AND person_id IS NOT NULL AND photo_id IN (SELECT id FROM photos WHERE ${where})`, ...args,
    );
    this.db.rows(`UPDATE faces SET gone = 1, gone_at = ?, rev = ?, embedding = x'' WHERE gone = 0 AND photo_id IN (SELECT id FROM photos WHERE ${where})`, now, rev, ...args);
    this.touch(new Set(people.map((r) => r.person_id as number)));
  }

  // Markers older than GONE_KEEP go, and their crops are queued for deletion from R2.
  purgeGone(now: number): void {
    // Change rows of people: superseded ones, and the last one of a person who no longer exists, once old enough.
    this.db.rows(
      `DELETE FROM people_changes WHERE seq IN (
         SELECT seq FROM people_changes c WHERE at < ?
           AND (seq < (SELECT MAX(seq) FROM people_changes WHERE person_id = c.person_id) OR NOT EXISTS (SELECT 1 FROM people WHERE id = c.person_id))
         LIMIT ?)`,
      now - GONE_KEEP, GONE_PURGE_UNIT,
    );
    const old = this.db.rows("SELECT id FROM faces WHERE gone = 1 AND gone_at < ? LIMIT ?", now - GONE_KEEP, GONE_PURGE_UNIT).map((r) => r.id as number);
    if (!old.length) return;
    this.db.rows(`INSERT OR IGNORE INTO face_trash SELECT value FROM json_each(?)`, ids(old));
    this.db.rows(`DELETE FROM face_rejections WHERE face_id ${IN_LIST}`, ids(old));
    this.db.rows(`DELETE FROM faces WHERE id ${IN_LIST}`, ids(old));
  }

  // ---- the runner's embedding sync ----

  // People changed since the watermark ("" for everything, else the `next` of an earlier page), oldest change first:
  // whether each is named and hidden (never the name), or `gone` if the person no longer exists.
  pullPeople(since: string, limit: number): { people: { id: number; named?: boolean; hidden?: boolean; gone?: true }[]; next: string; more: boolean } {
    if (!/^\d*$/.test(since)) throw invalid('since: expected "" or the `next` of an earlier page');
    const rows = this.db.rows(
      `SELECT c.person_id, c.seq, p.id IS NULL AS gone, p.name IS NOT NULL AS named, p.hidden FROM (
         SELECT person_id, MAX(seq) AS seq FROM people_changes WHERE seq > ? GROUP BY person_id ORDER BY seq LIMIT ?
       ) c LEFT JOIN people p ON p.id = c.person_id ORDER BY c.seq`,
      Number(since || 0), limit + 1,
    );
    const page = rows.slice(0, limit);
    return {
      people: page.map((r) => (r.gone ? { id: r.person_id as number, gone: true as const } : { id: r.person_id as number, named: r.named === 1, hidden: r.hidden === 1 })),
      next: page.length ? String(page[page.length - 1].seq) : since,
      more: rows.length > limit,
    };
  }

  // Faces changed since the watermark "<rev>:<id>" ("" for everything), oldest change first. A page ends at the
  // last face it holds; `next` is where to ask again, `more` says whether to.
  pull(since: string, limit: number, embeddings: boolean): { faces: unknown[]; next: string; more: boolean } {
    const m = since === "" ? ["0", "0"] : /^(\d+):(\d+)$/.exec(since)?.slice(1);
    if (!m) throw invalid("since: expected \"\" or \"<rev>:<id>\" as returned by `next`");
    const rows = this.db.rows(
      `SELECT f.id, f.photo_id, f.person_id, f.assigned_by, f.gone, f.rev, ${embeddings ? "f.embedding" : "NULL"} AS embedding,
         COALESCE(f.model, ph.face_model) AS model, ph.taken_at, ph.taken_source,
         (SELECT group_concat(r.person_id) FROM face_rejections r WHERE r.face_id = f.id) AS rejected
       FROM faces f LEFT JOIN photos ph ON ph.id = f.photo_id WHERE (f.rev, f.id) > (?, ?) ORDER BY f.rev, f.id LIMIT ?`,
      Number(m[0]), Number(m[1]), limit + 1,
    );
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      faces: page.map((r) =>
        r.gone
          ? { id: r.id, gone: true }
          : {
              id: r.id,
              photo_id: r.photo_id,
              person_id: r.person_id,
              assigned_by: r.assigned_by,
              model: r.model ?? null,
              taken_at: r.taken_at ?? null,
              taken_source: r.taken_source ?? null,
              rejected: r.rejected ? String(r.rejected).split(",").map(Number) : [],
              ...(embeddings ? { embedding: toBase64(r.embedding as ArrayBuffer) } : {}),
            },
      ),
      next: last ? `${last.rev}:${last.id}` : since,
      more: rows.length > limit,
    };
  }

  // ---- what the runner decides ----

  // Applies (face, person, score) triples as automatic assignments. A user's decision is never overridden, nor is
  // a person a face was rejected from. Anything else may move, wherever it sits: an unassigned face, an auto face in
  // a named person (the reassign pass corrects the runner's own earlier guesses), and an auto face in an UNNAMED
  // group, which is provisional and so may be taken by a named person. An unnamed group left empty is deleted.
  assign(raw: unknown[]): { applied: number; skipped: { face_id: number; reason: string }[] } {
    const pairs = raw.map((r, i) => {
      const a = obj(r, `assignments[${i}]`);
      return { face: int(a.face_id, "face_id"), person: int(a.person_id, "person_id"), score: num(a.score, "score", -1, 1) };
    });
    return this.db.tx(() => {
      const skipped: { face_id: number; reason: string }[] = [];
      const touched = new Set<number>();
      let rev = 0;
      let applied = 0;
      for (const p of pairs) {
        const f = this.db.rows("SELECT person_id, assigned_by FROM faces WHERE id = ? AND gone = 0", p.face)[0];
        const reason = !f
          ? "no_such_face"
          : f.assigned_by === "user"
            ? "user_assigned"
            : !this.db.rows("SELECT 1 FROM people WHERE id = ?", p.person).length
              ? "no_such_person"
              : this.db.rows("SELECT 1 FROM face_rejections WHERE face_id = ? AND person_id = ?", p.face, p.person).length
                ? "rejected"
                : f.person_id === p.person
                  ? "unchanged"
                  : null;
        if (reason) {
          skipped.push({ face_id: p.face, reason });
          continue;
        }
        rev ||= this.nextRev();
        this.db.rows("UPDATE faces SET person_id = ?, assigned_by = 'auto', assign_score = ?, rev = ? WHERE id = ?", p.person, p.score, rev, p.face);
        if (f!.person_id !== null) touched.add(f!.person_id as number);
        touched.add(p.person);
        applied++;
      }
      this.touch(touched);
      return { applied, skipped };
    });
  }

  // Makes an unnamed person of each group that still holds MIN_CLUSTER unassigned faces. Faces assigned in the
  // meantime (by an earlier run of the same call, say) are left out, so a repeat makes nothing new.
  clusters(groups: unknown[][]): { created: { person_id: number; face_ids: number[] }[]; skipped: { index: number; eligible: number }[] } {
    const parsed = groups.map((g, i) => [...new Set(list(g, `groups[${i}]`, MAX_GROUP_FACES).map((v) => int(v, `groups[${i}][]`)))]);
    return this.db.tx(() => {
      const created: { person_id: number; face_ids: number[] }[] = [];
      const skipped: { index: number; eligible: number }[] = [];
      parsed.forEach((group, index) => {
        const eligible = this.db
          .rows(`SELECT id FROM faces WHERE gone = 0 AND person_id IS NULL AND assigned_by IS NULL AND id ${IN_LIST} ORDER BY id`, ids(group))
          .map((r) => r.id as number);
        if (eligible.length < MIN_CLUSTER) {
          skipped.push({ index, eligible: eligible.length });
          return;
        }
        const person = this.db.rows("INSERT INTO people (name) VALUES (NULL) RETURNING id")[0].id as number;
        this.db.rows(`UPDATE faces SET person_id = ?, assigned_by = 'auto', assign_score = NULL, rev = ? WHERE id ${IN_LIST}`, person, this.nextRev(), ids(eligible));
        this.touch(new Set([person]));
        created.push({ person_id: person, face_ids: eligible });
      });
      return { created, skipped };
    });
  }

  // ---- people ----

  // The ids of `stored` (JSON text of face ids, or null) that are live faces of person `id` now, in the stored order.
  private liveOf(stored: unknown, id: number): number[] {
    let wanted: unknown;
    try {
      wanted = typeof stored === "string" ? JSON.parse(stored) : [];
    } catch {
      wanted = [];
    }
    if (!Array.isArray(wanted) || !wanted.length) return [];
    const live = new Set(this.db.rows(`SELECT id FROM faces WHERE person_id = ? AND gone = 0 AND id ${IN_LIST}`, id, JSON.stringify(wanted)).map((r) => r.id as number));
    return wanted.filter((f): f is number => live.has(f as number));
  }

  // Gives each person a valid cover: a chosen one stays while it is live and theirs, else the first face the runner
  // suggested that still is, else their sharpest face. Removes an unnamed person left with no faces.
  private touch(people: Set<number>): void {
    for (const id of people) {
      const p = this.db.rows("SELECT name, cover_face_id, representatives FROM people WHERE id = ?", id)[0];
      if (!p) continue;
      const ok = p.cover_face_id !== null && this.db.rows("SELECT 1 FROM faces WHERE id = ? AND person_id = ? AND gone = 0", p.cover_face_id as number, id).length > 0;
      if (ok) continue;
      const best = this.liveOf(p.representatives, id)[0] ?? (this.db.rows("SELECT id FROM faces WHERE person_id = ? AND gone = 0 ORDER BY det_score DESC LIMIT 1", id)[0]?.id as number | undefined);
      if (best !== undefined) this.db.rows("UPDATE people SET cover_face_id = ?, cover_chosen = 0 WHERE id = ?", best, id);
      else if (p.name === null) {
        this.db.rows("DELETE FROM people WHERE id = ?", id);
        this.db.rows("DELETE FROM face_rejections WHERE person_id = ?", id);
        this.forget(id);
      } else this.db.rows("UPDATE people SET cover_face_id = NULL, cover_chosen = 0 WHERE id = ?", id);
    }
  }

  // Representatives (the runner): replaces the suggested pictures and the core faces of each person that exists with the
  // given faces that are live faces of that person now. Unknown people are skipped.
  setRepresentatives(a: Args): { stored: number; skipped: number } {
    const raw = list(a.people, "people", MAX_REPRESENTATIVE_PEOPLE).map((v, i) => {
      const o = obj(v, `people[${i}]`);
      const faces = (name: string, max: number) => list(o[name], `people[${i}].${name}`, max).map((f) => int(f, `people[${i}].${name}[]`));
      return { person: int(o.person_id, `people[${i}].person_id`), faces: faces("faces", MAX_REPRESENTATIVES), core: faces("core", MAX_CORE) };
    });
    return this.db.tx(() => {
      const owner = new Map(
        this.db.rows(`SELECT id, person_id FROM faces WHERE gone = 0 AND id ${IN_LIST}`, JSON.stringify(raw.flatMap((p) => [...p.faces, ...p.core]))).map((r) => [r.id as number, r.person_id as number | null]),
      );
      let stored = 0;
      for (const p of raw) {
        if (!this.db.rows("SELECT 1 FROM people WHERE id = ?", p.person).length) continue;
        const mine = (ids: number[]) => JSON.stringify([...new Set(ids)].filter((f) => owner.get(f) === p.person));
        this.db.rows("UPDATE people SET representatives = ?, core_faces = ? WHERE id = ?", mine(p.faces), mine(p.core), p.person);
        stored++;
      }
      return { stored, skipped: raw.length - stored };
    });
  }

  // The faces to offer as a person's picture and the current one: what the runner suggested that is still theirs, or,
  // before it has sent any, their sharpest faces.
  pictures(id: number): PersonPictures | null {
    const p = this.db.rows(`SELECT ${COVER} AS cover_face_id, representatives FROM people p WHERE p.id = ?`, id)[0];
    if (!p) return null;
    const refs = (list: number[]): FaceRef[] =>
      list.length ? this.db.rows(`SELECT f.id, f.photo_id FROM faces f WHERE f.id ${IN_LIST} AND ${LIVE_PHOTO}`, JSON.stringify(list)).map((r) => ({ id: r.id as number, photoId: r.photo_id as number })) : [];
    const order = (list: number[]) => {
      const by = new Map(refs(list).map((r) => [r.id, r]));
      return list.flatMap((f) => (by.has(f) ? [by.get(f)!] : []));
    };
    let ids = this.liveOf(p.representatives, id);
    const fromRunner = ids.length > 0;
    if (!fromRunner) ids = this.db.rows("SELECT id FROM faces f WHERE person_id = ? AND gone = 0 AND " + LIVE_PHOTO + " ORDER BY det_score DESC, id LIMIT ?", id, SHARPEST).map((r) => r.id as number);
    const cover = p.cover_face_id === null ? [] : order([p.cover_face_id as number]);
    return { cover: cover[0] ?? null, faces: order(ids), fromRunner };
  }

  // What is kept about the pairing of a person who is gone: their similarity pairs and "different people" decisions.
  // The merges into a person who is gone cannot be undone, so they leave the log; a rebuild stays, it can make the person again.
  private forget(id: number): void {
    this.db.rows("DELETE FROM person_similarity WHERE person_a = ? OR person_b = ?", id, id);
    this.db.rows("DELETE FROM person_different WHERE person_a = ? OR person_b = ?", id, id);
    this.db.rows("DELETE FROM change_log WHERE person_id = ? AND kind != 'rebuild'", id);
  }

  // Writes an entry of the log (and drops the old ones) and returns its id.
  private log(e: {
    kind: "auto_merge" | "merge" | "rebuild"; now: number; userId: string | null; person: number; source: number | null; score: number | null;
    faceIds: number[]; name: string | null; hidden: boolean; tookName?: boolean; targetHidden?: boolean | null;
  }): number {
    this.db.rows("DELETE FROM change_log WHERE at < ?", e.now - CHANGE_LOG_KEEP);
    return this.db.rows(
      `INSERT INTO change_log (kind, at, by_user, person_id, source_id, score, faces, face_ids, name, hidden, took_name, target_hidden)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      e.kind, e.now, e.userId, e.person, e.source, e.score, e.faceIds.length, ids(e.faceIds), e.name, e.hidden ? 1 : 0, e.tookName ? 1 : 0,
      e.targetHidden === undefined || e.targetHidden === null ? null : e.targetHidden ? 1 : 0,
    )[0].id as number;
  }

  private summary(r: Row): PersonSummary {
    return { id: r.id as number, name: (r.name as string | null) ?? null, hidden: r.hidden === 1, faces: r.n as number, coverFaceId: (r.cover_face_id as number | null) ?? null };
  }

  // The faces of person `p` that count: not gone, on a photo not removed from Dropbox and, when `photos` is given,
  // one the filter keeps.
  private static count(photos: PhotoCondition | null): string {
    return photos
      ? `(SELECT COUNT(*) FROM faces f JOIN photos ON photos.id = f.photo_id WHERE f.person_id = p.id AND f.gone = 0 AND ${photos.where})`
      : `(SELECT COUNT(*) FROM faces f WHERE f.person_id = p.id AND f.gone = 0 AND ${LIVE_PHOTO})`;
  }

  // Named people (all), then unnamed ones by size (at most `limit`). Hidden people only when asked for. With `photos`
  // (a condition on `photos`) only people with a face on those photos are listed, each counted on them.
  people(includeHidden: boolean, limit: number, photos: PhotoCondition | null): PeopleResponse {
    const hidden = includeHidden ? "" : " AND p.hidden = 0";
    const args = photos?.args ?? [];
    const has = photos ? " AND n > 0" : "";
    const select = `SELECT * FROM (SELECT p.id, p.name, p.hidden, ${COVER} AS cover_face_id, ${FaceStore.count(photos)} AS n FROM people p WHERE`;
    const named = this.db.rows(`${select} p.name IS NOT NULL${hidden}) WHERE 1${has} ORDER BY name COLLATE NOCASE, id`, ...args);
    const unnamed = this.db.rows(`${select} p.name IS NULL${hidden}) WHERE 1${has} ORDER BY n DESC, id LIMIT ?`, ...args, limit + 1);
    return { people: [...named, ...unnamed.slice(0, limit)].map((r) => this.summary(r)), truncated: unnamed.length > limit };
  }

  person(id: number): PersonSummary | null {
    const r = this.db.rows(`SELECT p.id, p.name, p.hidden, ${COVER} AS cover_face_id, ${FaceStore.count(null)} AS n FROM people p WHERE p.id = ?`, id)[0];
    return r ? this.summary(r) : null;
  }

  photoFaces(photoId: number): PhotoFace[] {
    return this.db
      .rows(
        `SELECT f.id, f.x, f.y, f.w, f.h, f.person_id, f.assigned_by, p.name FROM faces f LEFT JOIN people p ON p.id = f.person_id
         WHERE f.photo_id = ? AND f.gone = 0 ORDER BY f.x, f.id`,
        photoId,
      )
      .map((r) => ({
        id: r.id as number, x: r.x as number, y: r.y as number, w: r.w as number, h: r.h as number,
        personId: (r.person_id as number | null) ?? null, personName: (r.name as string | null) ?? null,
        assignedBy: (r.assigned_by as PhotoFace["assignedBy"]) ?? null,
      }));
  }

  // Renames (an empty name clears it) and hides or shows.
  // A change asks for a reassign pass: who is named is what the runner's rule about moving faces rests on.
  // `cover` is a face to make the person's picture. Choosing it is a user saying the face is this person: it is placed
  // as `correct` places a face, and the cover stays while the face is live and in the person.
  patchPerson(id: number, name: unknown, hidden: unknown, cover: unknown, now: number): PersonSummary {
    return this.db.tx(() => {
      const before = this.db.rows("SELECT name, hidden FROM people WHERE id = ?", id)[0];
      if (!before) throw new Error("not found: person");
      if (cover !== undefined) {
        if (typeof cover !== "number" || !Number.isInteger(cover)) throw new Error("invalid coverFaceId");
        if (!this.db.rows("SELECT 1 FROM faces WHERE id = ? AND person_id = ? AND gone = 0", cover, id).length) throw new Error("invalid: that face is not in this person");
      }
      if (name !== undefined) {
        if (name !== null && typeof name !== "string") throw new Error("invalid name");
        const n = name === null ? "" : oneLine(name);
        if (n.length > 100) throw new Error("invalid name: at most 100 characters");
        this.db.rows("UPDATE people SET name = ? WHERE id = ?", n || null, id);
      }
      if (hidden !== undefined) {
        if (typeof hidden !== "boolean") throw new Error("invalid hidden");
        this.db.rows("UPDATE people SET hidden = ? WHERE id = ?", hidden ? 1 : 0, id);
      }
      if (typeof cover === "number") {
        this.correct([cover], { personId: id }, now);
        this.db.rows("UPDATE people SET cover_face_id = ?, cover_chosen = 1 WHERE id = ?", cover, id);
      }
      const after = this.db.rows("SELECT name, hidden FROM people WHERE id = ?", id)[0];
      if (after.name !== before.name || after.hidden !== before.hidden) this.markReassign(now);
      return this.person(id)!;
    });
  }

  // Merges each of `from` into `target`: their faces move (keeping who decided), the names of rejections follow,
  // and an unnamed target takes the first named source's name. The sources are deleted. "Different people"
  // decisions about a source pass to the target, and so do its similarity pairs: the target keeps its own and takes
  // the source's (the higher score where both had one). The scores were taken before the merge, but they still say
  // who is worth a look until the runner compares people again. A user's merge (`by.userId`) wants a reassign pass; an
  // automatic one (`by.score`, applied for a runner's proposal) does not. Each source is logged, with exactly the
  // faces it moved, so that it can be undone; the entries' ids are returned (a source with no faces leaves none).
  merge(target: number, from: number[], now: number, by: { score: number } | { userId: string }): { person: PersonSummary; entries: number[] } {
    return this.db.tx(() => {
      const entries: number[] = [];
      const t = this.db.rows("SELECT name FROM people WHERE id = ?", target)[0];
      if (!t) throw new Error("not found: person");
      const sources = [...new Set(from)].filter((f) => f !== target);
      for (const f of sources) if (!this.db.rows("SELECT 1 FROM people WHERE id = ?", f).length) throw new Error("not found: person");
      if (!sources.length) throw new Error("invalid: nothing to merge");
      let name = t.name as string | null;
      for (const f of sources) {
        const s = this.db.rows("SELECT name, hidden FROM people WHERE id = ?", f)[0];
        const targetHidden = this.db.rows("SELECT hidden FROM people WHERE id = ?", target)[0].hidden === 1;
        const tookName = name === null && s.name !== null;
        if (tookName) {
          name = s.name as string;
          this.db.rows("UPDATE people SET name = ?, hidden = ? WHERE id = ?", name, s.hidden as number, target);
        }
        const rev = this.nextRev();
        const moved = this.db.rows("SELECT id FROM faces WHERE person_id = ? AND gone = 0", f).map((r) => r.id as number);
        // Faces rejected from the source are now rejected from the target; their embeddings sync again.
        this.db.rows("UPDATE faces SET rev = ? WHERE gone = 0 AND id IN (SELECT face_id FROM face_rejections WHERE person_id = ?)", rev, f);
        this.db.rows("INSERT OR IGNORE INTO face_rejections SELECT face_id, ? FROM face_rejections WHERE person_id = ?", target, f);
        this.db.rows("DELETE FROM face_rejections WHERE person_id = ?", f);
        this.db.rows("UPDATE faces SET person_id = ?, rev = ? WHERE person_id = ? AND gone = 0", target, rev, f);
        // The new rows get new ids, so the runner hears of them.
        this.db.rows(
          `INSERT OR IGNORE INTO person_different (person_a, person_b, by_user, at)
           SELECT MIN(?, other), MAX(?, other), by_user, at FROM
             (SELECT CASE WHEN person_a = ? THEN person_b ELSE person_a END AS other, by_user, at FROM person_different WHERE person_a = ? OR person_b = ?)
           WHERE other != ? ORDER BY other`,
          target, target, f, f, f, target,
        );
        for (const r of this.db.rows("SELECT * FROM person_similarity WHERE person_a = ? OR person_b = ?", f, f)) {
          const [other, mine, theirs] = r.person_a === f ? [r.person_b as number, r.faces_a, r.faces_b] : [r.person_a as number, r.faces_b, r.faces_a];
          if (other === target) continue;
          const swap = other < target;
          this.db.rows(
            `INSERT INTO person_similarity (generation, person_a, person_b, score, faces_a, faces_b) VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (generation, person_a, person_b) DO UPDATE SET score = excluded.score, faces_a = excluded.faces_a, faces_b = excluded.faces_b
             WHERE excluded.score > person_similarity.score`,
            r.generation, swap ? other : target, swap ? target : other, r.score, swap ? theirs : mine, swap ? mine : theirs,
          );
        }
        // What was logged about the source now concerns the target. Whether the target took a name is no longer known.
        this.db.rows("UPDATE change_log SET person_id = ?, took_name = 0 WHERE person_id = ?", target, f);
        this.forget(f);
        this.db.rows("DELETE FROM people WHERE id = ?", f);
        if (moved.length) {
          entries.push(
            this.log({
              kind: "score" in by ? "auto_merge" : "merge", now, userId: "userId" in by ? by.userId : null, person: target, source: f,
              score: "score" in by ? by.score : null, faceIds: moved, name: s.name as string | null, hidden: s.hidden === 1, tookName, targetHidden,
            }),
          );
        }
      }
      this.db.rows("DELETE FROM face_rejections WHERE person_id = ? AND face_id IN (SELECT id FROM faces WHERE person_id = ?)", target, target);
      this.touch(new Set([target]));
      if ("userId" in by) this.markReassign(now);
      return { person: this.person(target)!, entries };
    });
  }

  // Moves the faces of `faceIds` that are still in person `from` into a new unnamed person, and returns it (null if
  // none were). An automatic face is also marked "not `from`", so the runner does not put it back; a face a user
  // decided about keeps its decision. This is a user's correction: it wants a reassign pass.
  splitOff(faceIds: number[], from: number, now: number): number | null {
    return this.db.tx(() => {
      const moving = this.db.rows(`SELECT id, assigned_by FROM faces WHERE gone = 0 AND person_id = ? AND id ${IN_LIST}`, from, ids(faceIds));
      if (!moving.length) return null;
      const person = this.db.rows("INSERT INTO people (name) VALUES (NULL) RETURNING id")[0].id as number;
      const all = ids(moving.map((f) => f.id as number));
      this.db.rows(
        "INSERT OR IGNORE INTO face_rejections SELECT id, ? FROM faces WHERE assigned_by = 'auto' AND id " + IN_LIST, from, all,
      );
      this.db.rows(`UPDATE faces SET person_id = ?, rev = ? WHERE id ${IN_LIST}`, person, this.nextRev(), all);
      this.touch(new Set([person, from]));
      this.markReassign(now);
      return person;
    });
  }

  // A user's decision about faces: they are person `personId`, or a new person called `newPerson`, or not the person
  // they are now. User decisions are final for the automatic jobs.
  correct(faceIds: number[], change: FaceChange, now: number): { changed: number; personId: number | null } {
    return this.db.tx(() => {
      const found = this.db.rows(`SELECT id, person_id, assigned_by FROM faces WHERE gone = 0 AND id ${IN_LIST}`, ids(faceIds));
      const touched = new Set<number>();
      let target: number | null = null;
      let todo: Row[];
      if (change.reject) {
        todo = found.filter((f) => f.person_id !== null);
      } else {
        if (change.newPerson !== undefined) {
          // Nothing live to name (a stale page's ids): do not create a person that nothing could delete.
          if (!found.length) return { changed: 0, personId: null };
          target = this.db.rows("INSERT INTO people (name) VALUES (?) RETURNING id", change.newPerson)[0].id as number;
        } else {
          target = change.personId!;
          if (!this.db.rows("SELECT 1 FROM people WHERE id = ?", target).length) throw new Error("not found: person");
        }
        touched.add(target);
        todo = found.filter((f) => f.person_id !== target || f.assigned_by !== "user");
      }
      if (todo.length) {
        const list = todo.map((f) => f.id as number);
        const rev = this.nextRev();
        for (const f of todo) if (f.person_id !== null) touched.add(f.person_id as number);
        if (change.reject) {
          this.db.rows("INSERT OR IGNORE INTO face_rejections SELECT id, person_id FROM faces WHERE person_id IS NOT NULL AND id " + IN_LIST, ids(list));
          this.db.rows(`UPDATE faces SET person_id = NULL, assigned_by = 'user', assign_score = NULL, rev = ? WHERE id ${IN_LIST}`, rev, ids(list));
        } else {
          this.db.rows(`DELETE FROM face_rejections WHERE person_id = ? AND face_id ${IN_LIST}`, target!, ids(list));
          this.db.rows(`UPDATE faces SET person_id = ?, assigned_by = 'user', assign_score = NULL, rev = ? WHERE id ${IN_LIST}`, target!, rev, ids(list));
        }
        this.markReassign(now);
      }
      this.touch(touched);
      return { changed: todo.length, personId: target };
    });
  }

  // The people with two or more faces in each of many photos, most first (see MIXED_MIN_TWICE); hidden ones are left
  // out. One pass over the faces of every person, using the faces_person index.
  mixedPeople(): MixedPerson[] {
    const rows = this.db.rows(
      `SELECT t.person_id AS id, t.photos, t.twice FROM (
         SELECT person_id, COUNT(*) AS photos, SUM(n >= 2) AS twice FROM (
           SELECT f.person_id, f.photo_id, COUNT(*) AS n FROM faces f
           WHERE f.gone = 0 AND f.person_id IS NOT NULL AND ${LIVE_PHOTO} GROUP BY f.person_id, f.photo_id
         ) GROUP BY person_id
       ) t JOIN people p ON p.id = t.person_id
       WHERE p.hidden = 0 AND t.twice >= ?1 AND t.twice >= t.photos * ?2 ORDER BY t.twice DESC, t.person_id`,
      MIXED_MIN_TWICE, MIXED_MIN_SHARE,
    );
    return rows.flatMap((r) => {
      const person = this.person(r.id as number);
      return person ? [{ person, twice: r.twice as number, photos: r.photos as number }] : [];
    });
  }

  // Takes a mixed-up person apart: the faces a user did not place become unassigned (as a face nobody has placed
  // is), so the runner places them again; no "not this person" is recorded, because some are really this person.
  // The faces a user placed stay (a cover a user chose is one). A named person is never deleted, and never left empty
  // while it has a face: with no face a user placed it keeps, as the seeds the runner's group forms around and still
  // automatic faces, the core faces the runner sent that are still its (up to 5), else its cover face (else its best).
  // An unnamed person left with no faces is deleted. The released faces are logged, for Undo.
  private release(id: number, rev: number, now: number, userId: string): { result: RebuildResult; entry: number | null } {
    const p = this.db.rows("SELECT name, hidden, cover_face_id, core_faces FROM people WHERE id = ?", id)[0];
    let seeds: number[] = [];
    if (p.name !== null && !this.db.rows("SELECT 1 FROM faces WHERE person_id = ? AND gone = 0 AND assigned_by = 'user' LIMIT 1", id).length) {
      seeds = this.liveOf(p.core_faces, id).slice(0, MAX_CORE);
      if (!seeds.length) {
        const cover = p.cover_face_id === null ? [] : this.db.rows("SELECT id FROM faces WHERE id = ? AND person_id = ? AND gone = 0", p.cover_face_id as number, id);
        const best = cover.length ? cover : this.db.rows("SELECT id FROM faces WHERE person_id = ? AND gone = 0 ORDER BY det_score DESC LIMIT 1", id);
        seeds = best.map((r) => r.id as number);
      }
    }
    const keep = JSON.stringify(seeds);
    const released = this.db.rows(`SELECT id FROM faces WHERE person_id = ? AND gone = 0 AND assigned_by = 'auto' AND id NOT ${IN_LIST}`, id, keep).map((r) => r.id as number);
    this.db.rows(`UPDATE faces SET person_id = NULL, assigned_by = NULL, assign_score = NULL, rev = ? WHERE person_id = ? AND gone = 0 AND assigned_by = 'auto' AND id NOT ${IN_LIST}`, rev, id, keep);
    const kept = this.faceCount(id);
    const gone = kept === 0 && p.name === null;
    if (gone) {
      this.db.rows("DELETE FROM people WHERE id = ?", id);
      this.db.rows("DELETE FROM face_rejections WHERE person_id = ?", id);
      this.forget(id);
    } else this.touch(new Set([id]));
    const entry = released.length
      ? this.log({ kind: "rebuild", now, userId, person: id, source: null, score: null, faceIds: released, name: p.name as string | null, hidden: p.hidden === 1 })
      : null;
    return { result: { released: released.length, kept, gone, entries: entry === null ? [] : [entry] }, entry };
  }

  private faceCount(id: number): number {
    return this.db.rows("SELECT COUNT(*) AS n FROM faces WHERE person_id = ? AND gone = 0", id)[0].n as number;
  }

  rebuild(id: number, now: number, userId: string): RebuildResult {
    return this.db.tx(() => {
      if (!this.db.rows("SELECT 1 FROM people WHERE id = ?", id).length) throw new Error("not found: person");
      const { result } = this.release(id, this.nextRev(), now, userId);
      this.markReassign(now);
      return result;
    });
  }

  // Rebuilds each of `people` in one go; one that is already gone is skipped. Each person has an entry of its own.
  rebuildMany(people: number[], now: number, userId: string): BulkRebuildResult {
    return this.db.tx(() => {
      const rev = this.nextRev();
      const out: BulkRebuildResult = { people: 0, released: 0, kept: 0, gone: 0, entries: [] };
      for (const id of new Set(people)) {
        if (!this.db.rows("SELECT 1 FROM people WHERE id = ?", id).length) continue;
        const { result, entry } = this.release(id, rev, now, userId);
        out.people++;
        out.released += result.released;
        out.kept += result.kept;
        if (result.gone) out.gone++;
        if (entry !== null) out.entries.push(entry);
      }
      this.markReassign(now);
      return out;
    });
  }

  // Undoes a rebuild: the logged faces that are live and that no user has placed since go back into the person as
  // automatic faces, wherever they are now. The person is made again, with its name and hidden flag, if it is gone.
  // Groups emptied by this are deleted. Returns the person's id.
  restore(person: number, name: string | null, hidden: boolean, faceIds: number[], now: number): number {
    return this.db.tx(() => {
      const back = this.db.rows(
        `SELECT id, person_id FROM faces WHERE gone = 0 AND (assigned_by IS NULL OR assigned_by = 'auto') AND (person_id IS NULL OR person_id != ?) AND id ${IN_LIST}`,
        person, ids(faceIds),
      );
      if (!back.length) throw new Error("invalid: none of those faces can go back to that person");
      const target = this.db.rows("SELECT 1 FROM people WHERE id = ?", person).length
        ? person
        : (this.db.rows("INSERT INTO people (name, hidden) VALUES (?, ?) RETURNING id", name, hidden ? 1 : 0)[0].id as number);
      const all = ids(back.map((f) => f.id as number));
      this.db.rows(`DELETE FROM face_rejections WHERE person_id = ? AND face_id ${IN_LIST}`, target, all);
      this.db.rows(`UPDATE faces SET person_id = ?, assigned_by = 'auto', assign_score = NULL, rev = ? WHERE id ${IN_LIST}`, target, this.nextRev(), all);
      this.touch(new Set([target, ...back.flatMap((f) => (f.person_id === null ? [] : [f.person_id as number]))]));
      this.markReassign(now);
      return target;
    });
  }

  // ---- reading for the status screen and the search ----
  stats(): { named: number; suggested: number; hidden: number; faces: number; unassigned: number } {
    const one = (q: string) => this.db.rows(q)[0].n as number;
    return {
      named: one("SELECT COUNT(*) AS n FROM people WHERE name IS NOT NULL AND hidden = 0"),
      suggested: one("SELECT COUNT(*) AS n FROM people WHERE name IS NULL AND hidden = 0"),
      hidden: one("SELECT COUNT(*) AS n FROM people WHERE hidden = 1"),
      faces: one(`SELECT COUNT(*) AS n FROM faces f WHERE gone = 0 AND ${LIVE_PHOTO}`),
      unassigned: one(`SELECT COUNT(*) AS n FROM faces f WHERE gone = 0 AND person_id IS NULL AND assigned_by IS NULL AND ${LIVE_PHOTO}`),
    };
  }

  // The photos with every one of `people` (or any of them) in them, as a condition on `photos.id`.
  static searchCondition(people: number[], mode: "all" | "any"): { sql: string; args: string[] } {
    const list = JSON.stringify(people);
    const having = mode === "all" ? ` GROUP BY photo_id HAVING COUNT(DISTINCT person_id) = ${people.length}` : "";
    return { sql: `photos.id IN (SELECT photo_id FROM faces WHERE gone = 0 AND person_id ${IN_LIST}${having})`, args: [list] };
  }
}
