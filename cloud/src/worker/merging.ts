import type { Change, FaceRef, MergeSuggestion, PersonSummary, SimilarPerson } from "../shared/types";
import { LIVE_PHOTO, type FaceStore, type Db } from "./faces";
import { int, invalid, list, num, obj, RpcError, type Args } from "./rpc";

type Row = Record<string, SqlStorageValue>;

export const MAX_SIMILARITY_PAIRS = 500;
// Representative faces kept per side of a pair.
export const MAX_SIDE_FACES = 8;
export const MAX_PROPOSALS = 100;
export const PULL_DIFFERENT_DEFAULT = 1000;
export const PULL_DIFFERENT_MAX = 5000;
const SIMILAR_DEFAULT = 30;
const SIMILAR_MAX = 100;
const SUGGESTIONS_DEFAULT = 20;
const SUGGESTIONS_MAX = 50;
const SHOWN_FACES = 3;
// The People screen lists the latest changes that can be undone.
const CHANGES_SHOWN = 20;
const MOVED_SHOWN = 5;
// Two people are together when they share at least this many photos and at least this share of the photos of the one
// with fewer. Honest duplicates of one person in a photo (mirrors, photos of photos) are about 1% of photos;
// siblings share far more. People who are together are different people: they are not merged or suggested.
const TOGETHER_MIN = 3;
const TOGETHER_SHARE = 0.05;

const json = JSON.stringify;
const IN_LIST = "IN (SELECT value FROM json_each(?))";
const ordered = (a: number, b: number): [number, number] => (a < b ? [a, b] : [b, a]);
const notDecided = (s: string) => `NOT EXISTS (SELECT 1 FROM person_different d WHERE d.person_a = ${s}.person_a AND d.person_b = ${s}.person_b)`;

export type Refusal = "disabled" | "same" | "no_such_person" | "hidden" | "both_named" | "different" | "rejected" | "together";

// How alike people are (computed by the runner, which holds every embedding), what users decided is not the same
// person, and the merges the Worker applies for the runner under its own rules. The Worker never reads an embedding.
export class Merging {
  constructor(
    private db: Db,
    private faces: FaceStore,
  ) {}

  // ---- the switch ----

  // Automatic merging is on unless the owner turned it off.
  enabled(): boolean {
    return this.db.getState("auto_merge") !== "0";
  }

  setEnabled(v: unknown): boolean {
    if (typeof v !== "boolean") throw new Error("invalid enabled");
    this.db.setState("auto_merge", v ? null : "0");
    return v;
  }

  // ---- the similarity list: SimilarityReplace ----

  private live(): number {
    return Number(this.db.getState("similarity_gen")) || 0;
  }

  // Pairs of generation `generation` are staged, invisible to readers, until a call with `final` makes the
  // generation the live one and drops the old one: a recompute replaces the list at once. A staged generation that
  // was never finished goes when another one is started.
  replaceSimilarity(a: Args): { stored: number; skipped: number; live: boolean } {
    const generation = int(a.generation, "generation");
    const final = a.final === true;
    const raw = list(a.pairs, "pairs", MAX_SIMILARITY_PAIRS).map((p, i) => {
      const o = obj(p, `pairs[${i}]`);
      const sides = (name: string) => list(o[name], `pairs[${i}].${name}`, MAX_SIDE_FACES).map((v) => int(v, `pairs[${i}].${name}[]`));
      return { a: int(o.person_a, "person_a"), b: int(o.person_b, "person_b"), score: num(o.score, "score", 0, 1), facesA: sides("faces_a"), facesB: sides("faces_b") };
    });
    return this.db.tx(() => {
      if (generation === this.live()) throw new RpcError("conflict", `generation ${generation} is already the live one: use a new number`);
      // Only when a new generation starts: the later chunks of the same one would scan every stored pair for nothing.
      if (this.db.getState("similarity_staging") !== String(generation)) {
        this.db.rows("DELETE FROM person_similarity WHERE generation != ? AND generation != ?", this.live(), generation);
        this.db.setState("similarity_staging", generation);
      }
      const people = new Set(this.db.rows(`SELECT id FROM people WHERE id ${IN_LIST}`, json(raw.flatMap((p) => [p.a, p.b]))).map((r) => r.id as number));
      const owner = new Map(
        this.db.rows(`SELECT id, person_id FROM faces WHERE gone = 0 AND id ${IN_LIST}`, json(raw.flatMap((p) => [...p.facesA, ...p.facesB]))).map((r) => [r.id as number, r.person_id as number | null]),
      );
      let stored = 0;
      for (const p of raw) {
        if (p.a === p.b || !people.has(p.a) || !people.has(p.b)) continue;
        const swap = p.a > p.b;
        const [lo, hi] = swap ? [p.b, p.a] : [p.a, p.b];
        const [facesLo, facesHi] = swap ? [p.facesB, p.facesA] : [p.facesA, p.facesB];
        const mine = (ids: number[], person: number) => ids.filter((f) => owner.get(f) === person);
        this.db.rows(
          "INSERT OR REPLACE INTO person_similarity (generation, person_a, person_b, score, faces_a, faces_b) VALUES (?, ?, ?, ?, ?, ?)",
          generation, lo, hi, p.score, json(mine(facesLo, lo)), json(mine(facesHi, hi)),
        );
        stored++;
      }
      if (final) {
        this.db.setState("similarity_gen", generation);
        this.db.rows("DELETE FROM person_similarity WHERE generation != ?", generation);
      }
      return { stored, skipped: raw.length - stored, live: final };
    });
  }

  // ---- "different people": PullDifferent ----

  markDifferent(a: number, b: number, userId: string, now: number): void {
    if (a === b) throw new Error("invalid: a person is the same as themselves");
    for (const id of [a, b]) if (!this.db.rows("SELECT 1 FROM people WHERE id = ?", id).length) throw new Error("not found: person");
    const [lo, hi] = ordered(a, b);
    this.db.rows("INSERT OR IGNORE INTO person_different (person_a, person_b, by_user, at) VALUES (?, ?, ?, ?)", lo, hi, userId, now);
  }

  private isDifferent(a: number, b: number): boolean {
    const [lo, hi] = ordered(a, b);
    return this.db.rows("SELECT 1 FROM person_different WHERE person_a = ? AND person_b = ?", lo, hi).length > 0;
  }

  // Decisions after the watermark ("" for all, else the `next` of an earlier page), oldest first.
  pullDifferent(since: string, limit: number): { pairs: { person_a: number; person_b: number }[]; next: string; more: boolean } {
    if (!/^\d*$/.test(since)) throw invalid('since: expected "" or the `next` of an earlier page');
    const rows = this.db.rows("SELECT id, person_a, person_b FROM person_different WHERE id > ? ORDER BY id LIMIT ?", Number(since || 0), limit + 1);
    const page = rows.slice(0, limit);
    return {
      pairs: page.map((r) => ({ person_a: r.person_a as number, person_b: r.person_b as number })),
      next: page.length ? String(page[page.length - 1].id) : since,
      more: rows.length > limit,
    };
  }

  // ---- reading, for editors ----

  // The best `limit` of the faces `ids` that are in the person now; without any, the person's cover.
  private shown(ids: string, person: PersonSummary, limit = SHOWN_FACES, cover = true): FaceRef[] {
    let rows = this.db.rows(`SELECT f.id, f.photo_id FROM faces f WHERE f.gone = 0 AND f.person_id = ? AND f.id ${IN_LIST} AND ${LIVE_PHOTO} ORDER BY f.det_score DESC LIMIT ?`, person.id, ids, limit);
    if (!rows.length && cover && person.coverFaceId !== null) rows = this.db.rows(`SELECT f.id, f.photo_id FROM faces f WHERE f.id = ? AND ${LIVE_PHOTO}`, person.coverFaceId);
    return rows.map((r) => ({ id: r.id as number, photoId: r.photo_id as number }));
  }

  // Whether two people are often in the same photo (see TOGETHER_MIN). The photo counts are kept for the
  // caller's run, so a page of pairs around one big person counts them once. The shared photos are found from the
  // person with fewer faces, by the faces_person index.
  private togetherCheck(): (a: number, b: number) => boolean {
    const photos = new Map<number, number>();
    const live = "EXISTS (SELECT 1 FROM photos ph WHERE ph.id = x.photo_id AND ph.deleted_at IS NULL AND ph.trashed_at IS NULL)";
    const count = (id: number) => {
      let n = photos.get(id);
      if (n === undefined) {
        n = this.db.rows(`SELECT COUNT(DISTINCT x.photo_id) AS n FROM faces x WHERE x.person_id = ? AND x.gone = 0 AND ${live}`, id)[0].n as number;
        photos.set(id, n);
      }
      return n;
    };
    return (a, b) => {
      const [small, large] = count(a) <= count(b) ? [a, b] : [b, a];
      const need = Math.max(TOGETHER_MIN, TOGETHER_SHARE * count(small));
      const shared = this.db.rows(
        `SELECT COUNT(DISTINCT x.photo_id) AS n FROM faces x
         WHERE x.person_id = ? AND x.gone = 0 AND ${live}
           AND EXISTS (SELECT 1 FROM faces y WHERE y.person_id = ? AND y.photo_id = x.photo_id AND y.gone = 0)`,
        small, large,
      )[0].n as number;
      return shared >= need;
    };
  }

  // Others like `id`, most alike first, leaving out the hidden, the ones users said are different and the ones who are often in the same photo.
  similar(id: number, limit = SIMILAR_DEFAULT): SimilarPerson[] {
    if (!this.faces.person(id)) throw new Error("not found: person");
    const n = Math.min(Math.max(limit, 1), SIMILAR_MAX);
    const rows = this.db.rows(
      `SELECT * FROM (
         SELECT person_b AS other, score, faces_a AS mine, faces_b AS theirs FROM person_similarity s WHERE generation = ?1 AND person_a = ?2 AND ${notDecided("s")}
         UNION ALL
         SELECT person_a AS other, score, faces_b AS mine, faces_a AS theirs FROM person_similarity s WHERE generation = ?1 AND person_b = ?2 AND ${notDecided("s")}
       ) ORDER BY score DESC, other LIMIT ?3`,
      this.live(), id, n * 2,
    );
    const out: SimilarPerson[] = [];
    const me = this.faces.person(id)!;
    const together = this.togetherCheck();
    for (const r of rows) {
      const other = this.faces.person(r.other as number);
      if (!other || other.hidden || other.faces === 0 || together(id, other.id)) continue;
      out.push({ person: other, score: r.score as number, mine: this.shown(r.mine as string, me), theirs: this.shown(r.theirs as string, other) });
      if (out.length === n) break;
    }
    return out;
  }

  // The best pairs of the library, highest score first, pairs with a named person before the rest. The cursor is
  // "<named>:<score>:<a>:<b>", the last pair of the page before.
  suggestions(cursor: string | null, limit = SUGGESTIONS_DEFAULT): { suggestions: MergeSuggestion[]; nextCursor: string | null } {
    const n = Math.min(Math.max(limit, 1), SUGGESTIONS_MAX);
    const m = cursor === null ? null : /^([01]):(\d+(?:\.\d+)?(?:e-?\d+)?):(\d+):(\d+)$/.exec(cursor);
    if (cursor !== null && !m) throw new Error("invalid cursor");
    // Without a cursor: after the best possible pair, i.e. everything.
    const after = m ? m.slice(1).map(Number) : [1, 2, 0, 0];
    const rows = this.db.rows(
      `SELECT * FROM (
         SELECT s.person_a AS a, s.person_b AS b, s.score, s.faces_a, s.faces_b, (pa.name IS NOT NULL OR pb.name IS NOT NULL) AS named
         FROM person_similarity s JOIN people pa ON pa.id = s.person_a JOIN people pb ON pb.id = s.person_b
         WHERE s.generation = ?1 AND pa.hidden = 0 AND pb.hidden = 0 AND ${notDecided("s")}
       ) WHERE named < ?2 OR (named = ?2 AND (score < ?3 OR (score = ?3 AND (a > ?4 OR (a = ?4 AND b > ?5)))))
       ORDER BY named DESC, score DESC, a, b LIMIT ?6`,
      this.live(), ...after, n + 1,
    );
    const out: MergeSuggestion[] = [];
    const together = this.togetherCheck();
    let last: Row | undefined;
    for (const r of rows.slice(0, n)) {
      last = r;
      const a = this.faces.person(r.a as number);
      const b = this.faces.person(r.b as number);
      if (!a || !b || !a.faces || !b.faces || together(a.id, b.id)) continue;
      out.push({ a, b, score: r.score as number, facesA: this.shown(r.faces_a as string, a), facesB: this.shown(r.faces_b as string, b) });
    }
    return { suggestions: out, nextCursor: rows.length > n && last ? `${last.named}:${last.score}:${last.a}:${last.b}` : null };
  }

  // ---- automatic merges: ProposeMerges ----

  private faceCount(id: number): number {
    return this.db.rows("SELECT COUNT(*) AS n FROM faces WHERE person_id = ? AND gone = 0", id)[0].n as number;
  }

  // Why a proposal is refused, or how to apply it: the unnamed one goes into the named one, and of two unnamed
  // groups the smaller into the larger. Two named people are never merged here. A hidden person is one the owner
  // put away on purpose, so neither side may be hidden. A user's "different people" stands, and so does a user's
  // "not this person" on a face of one side against the other. People who are often in the same photo are
  // different people. (Only the runner's proposals come here; a user's own merge is never refused for it.)
  private decide(a: number, b: number, together: (a: number, b: number) => boolean): Refusal | { from: number; into: number } {
    if (a === b) return "same";
    const pa = this.db.rows("SELECT name, hidden FROM people WHERE id = ?", a)[0];
    const pb = this.db.rows("SELECT name, hidden FROM people WHERE id = ?", b)[0];
    if (!pa || !pb) return "no_such_person";
    if (pa.hidden || pb.hidden) return "hidden";
    if (pa.name !== null && pb.name !== null) return "both_named";
    if (this.isDifferent(a, b)) return "different";
    if (together(a, b)) return "together";
    const rejected = (from: number, into: number) =>
      this.db.rows("SELECT 1 FROM face_rejections r JOIN faces f ON f.id = r.face_id WHERE r.person_id = ? AND f.person_id = ? AND f.gone = 0 LIMIT 1", into, from).length > 0;
    if (rejected(a, b) || rejected(b, a)) return "rejected";
    if (pa.name !== null) return { from: b, into: a };
    if (pb.name !== null) return { from: a, into: b };
    const [na, nb] = [this.faceCount(a), this.faceCount(b)];
    return na > nb || (na === nb && a < b) ? { from: b, into: a } : { from: a, into: b };
  }

  propose(a: Args, now: number): { enabled: boolean; applied: { from: number; into: number; faces: number }[]; refused: { index: number; reason: Refusal }[] } {
    const proposals = list(a.merges, "merges", MAX_PROPOSALS).map((p, i) => {
      const o = obj(p, `merges[${i}]`);
      return { a: int(o.person_a, "person_a"), b: int(o.person_b, "person_b"), score: num(o.score, "score", 0, 1) };
    });
    const enabled = this.enabled();
    const applied: { from: number; into: number; faces: number }[] = [];
    const refused: { index: number; reason: Refusal }[] = [];
    this.db.tx(() => {
      // One cache for the batch: a person's photo count may be a little behind after an earlier merge of the batch.
      const together = this.togetherCheck();
      proposals.forEach((p, index) => {
        const d = enabled ? this.decide(p.a, p.b, together) : "disabled";
        if (typeof d === "string") return void refused.push({ index, reason: d });
        const faces = this.faceCount(d.from);
        this.faces.merge(d.into, [d.from], now, { score: p.score });
        applied.push({ from: d.from, into: d.into, faces });
      });
    });
    return { enabled, applied, refused };
  }

  // ---- the log and Undo ----

  // The latest changes not yet undone, newest first. A merge into a person who is gone cannot be undone and is left out.
  recentChanges(): Change[] {
    return this.db
      .rows("SELECT id, kind, at, person_id, score, faces, face_ids, name FROM change_log WHERE undone_at IS NULL ORDER BY id DESC LIMIT ?", CHANGES_SHOWN)
      .flatMap((r) => {
        const person = this.faces.person(r.person_id as number);
        const rebuild = r.kind === "rebuild";
        if (!person && !rebuild) return [];
        const moved = rebuild
          ? this.db
              .rows(`SELECT f.id, f.photo_id FROM faces f WHERE f.gone = 0 AND f.id ${IN_LIST} AND ${LIVE_PHOTO} ORDER BY f.det_score DESC LIMIT ?`, r.face_ids as string, MOVED_SHOWN)
              .map((f) => ({ id: f.id as number, photoId: f.photo_id as number }))
          : this.shown(r.face_ids as string, person!, MOVED_SHOWN, false);
        return [{
          id: r.id as number, kind: r.kind as Change["kind"], at: r.at as number, faces: r.faces as number, score: (r.score as number | null) ?? null,
          person, name: (r.name as string | null) ?? null, moved,
        }];
      });
  }

  // Takes a change back, once, and returns the person it concerns.
  // A merge: the faces that are still in the person they went into move back into a person made again for the source,
  // with its name and hidden flag; a target that took the source's name loses it. The two are recorded as different
  // people, and the moved faces are also "not" that person, so the runner does not put them back one by one.
  // What the merge folded into the target is not unpicked: the source's rejections, its "different people" decisions and
  // its similarity pairs stay with the target.
  // A rebuild: see FaceStore.restore.
  undo(id: number, userId: string, now: number): PersonSummary {
    return this.db.tx(() => {
      const e = this.db.rows("SELECT * FROM change_log WHERE id = ?", id)[0];
      if (!e) throw new Error("not found: change");
      if (e.undone_at !== null) throw new Error("invalid: that change was already undone");
      const faceIds = JSON.parse(e.face_ids as string) as number[];
      const target = e.person_id as number;
      let result: number;
      if (e.kind === "rebuild") {
        result = this.faces.restore(target, e.name as string | null, e.hidden === 1, faceIds, now);
      } else {
        const t = this.db.rows("SELECT name FROM people WHERE id = ?", target)[0];
        if (!t) throw new Error("invalid: the person these faces joined is gone");
        // Before the faces leave, so that a target left with none and no name is deleted.
        if (e.took_name === 1 && t.name === e.name) this.db.rows("UPDATE people SET name = NULL, hidden = ? WHERE id = ?", e.target_hidden ?? 0, target);
        const group = this.faces.splitOff(faceIds, target, now);
        if (group === null) throw new Error("invalid: none of those faces are in that person any more");
        this.db.rows("UPDATE people SET name = ?, hidden = ? WHERE id = ?", e.name, e.hidden, group);
        if (this.db.rows("SELECT 1 FROM people WHERE id = ?", target).length) this.markDifferent(group, target, userId, now);
        result = group;
      }
      this.db.rows("UPDATE change_log SET undone_at = ? WHERE id = ?", now, id);
      return this.faces.person(result)!;
    });
  }
}
