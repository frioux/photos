// The classifiers of the smart tags: for each, a logistic regression over the image embeddings the Library already holds,
// learnt from the marks a person made for it. They only suggest: nothing here writes to a photo, marks one or tags one, and
// nothing bins or deletes one for its score.
import { SMART_DESCRIPTION_MAX, SMART_MAX, SMART_MIN_YES, SMART_NAME_MAX, smartNoTag, smartTagId, smartYesTag } from "../shared/types";
import type { PhotoSmartTag, SmartMark, SmartTag } from "../shared/types";
import { canonicalFilter } from "./albums";
import type { Db } from "./faces";
import { oneLine } from "./http";

// No model until SMART_MIN_YES examples marked yes, nor until there is this much to tell them from (marked no, or sampled):
// with nothing on the other side every photo would look like one.
const MIN_OTHERS = 20;
// The sample of unmarked photos taken to be ordinary ones: this many for each example marked yes, within these bounds.
const BACKGROUND_PER_YES = 20;
const BACKGROUND_MIN = 300;
const BACKGROUND_MAX = 2000;
// A mark weighs 1. The whole sample weighs as much as the yes examples together, so that the two sides balance, and
// none of it more than this: one "no" on a lookalike outweighs several sampled photos (twenty and more, while the sample
// is twenty to one), and what should have been yes but hides in the sample, unmarked, counts for little.
const BACKGROUND_WEIGHT_MAX = 0.25;
// The penalty on the weights (not the bias), and the steps of gradient descent: fixed, so the same input gives the same model.
const PENALTY = 1e-3;
const ITERATIONS = 300;
// A photo is suggested at this probability or more, the likeliest first, and at most this many are kept for a smart tag.
const THRESHOLD = 0.5;
export const SUGGESTIONS_MAX = 2000;
// Embeddings scored in one alarm: 3 KB each, so about 6 MB.
const SCAN_UNIT = 2000;
// Training waits until nothing has changed for this long, so that a run of marks trains once.
export const SMART_QUIET = 30_000;

// The hidden tags of every mark there can be.
export const MARK_TAGS = "SELECT 'smartyes_' || id FROM smart_tags UNION ALL SELECT 'smartno_' || id FROM smart_tags";

// A photo that nobody has marked either way for this smart tag. (The id is a whole number, checked or from the table.)
export const unmarked = (id: number) =>
  `photos.id NOT IN (SELECT photo_id FROM photo_tags WHERE tag IN ('${smartYesTag(id)}', '${smartNoTag(id)}') AND removed = 0)`;

// What picking the sample reads: the embedded photos in a fixed scattered order (a multiplicative hash of the id), so
// that the same photos are picked from one training to the next, and only as many rows are read as are picked.
const SAMPLE_ORDER = "((id * 2654435761) % 4294967296)";

// `stale_at` is when what a smart tag is trained on last changed, while a training waits for that; ids are never reused,
// since hidden tags name them. The examples are the marks and embeddings kept from purged photos: a person usually deletes
// what they mark, and the examples must outlive it (no path, no picture). The trigger that keeps them runs BEFORE the
// delete, so it reads the marks and the embedding ahead of every AFTER DELETE trigger that clears them. The scores go with
// the embedding they were made from (new content, a purged row). `smart_scan` is the rescan under way: for each smart tag
// in it, the suggestions found so far as [photo id, score] pairs, which replace the old ones only when it ends.
export const SMART_SCHEMA = `
  CREATE TABLE IF NOT EXISTS smart_tags (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE COLLATE NOCASE, description TEXT, created_at TEXT NOT NULL,
    stale_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS smart_examples (
    id INTEGER PRIMARY KEY,
    smart_id INTEGER NOT NULL,
    mark TEXT NOT NULL CHECK (mark IN ('yes', 'no')),
    model TEXT NOT NULL,
    embedding BLOB NOT NULL,
    content_hash TEXT,
    kept_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS smart_examples_of ON smart_examples (smart_id, mark);
  CREATE TABLE IF NOT EXISTS smart_models (
    smart_id INTEGER PRIMARY KEY, version INTEGER NOT NULL, model TEXT NOT NULL, weights BLOB NOT NULL, bias REAL NOT NULL,
    yes INTEGER NOT NULL, no INTEGER NOT NULL, background INTEGER NOT NULL, trained_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS smart_scores (
    smart_id INTEGER NOT NULL, photo_id INTEGER NOT NULL, score REAL NOT NULL, PRIMARY KEY (photo_id, smart_id)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS smart_scores_rank ON smart_scores (smart_id, score DESC, photo_id DESC);
  CREATE TABLE IF NOT EXISTS smart_scan (smart_id INTEGER PRIMARY KEY, best TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS photos_sample ON photos (${SAMPLE_ORDER}) WHERE embed_state = 'done' AND deleted_at IS NULL;
  CREATE TRIGGER IF NOT EXISTS smart_example_keep BEFORE DELETE ON photos BEGIN
    INSERT INTO smart_examples (smart_id, mark, model, embedding, content_hash, kept_at)
      SELECT s.id, CASE WHEN t.tag GLOB 'smartyes_*' THEN 'yes' ELSE 'no' END, e.model, e.embedding, old.content_hash, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      FROM photo_embeddings e CROSS JOIN photo_tags t ON t.photo_id = e.photo_id CROSS JOIN smart_tags s ON t.tag IN ('smartyes_' || s.id, 'smartno_' || s.id)
      WHERE e.photo_id = old.id AND t.removed = 0;
  END;
  CREATE TRIGGER IF NOT EXISTS smart_example_stale AFTER INSERT ON smart_examples BEGIN
    UPDATE smart_tags SET stale_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000 WHERE id = new.smart_id;
  END;
  CREATE TRIGGER IF NOT EXISTS smart_score_drop AFTER DELETE ON photo_embeddings BEGIN
    DELETE FROM smart_scores WHERE photo_id = old.photo_id;
  END;
`;

// The first smart tag came from the classifier of clutter, which was the only one there could be: its marks (the albums'
// filters that name them too), kept examples, model and suggestions become that smart tag's, and its tables go. True when
// there was one to move. Run inside a transaction.
export function moveClutter(db: Db): boolean {
  const tables = new Set(db.rows("SELECT name FROM sqlite_master WHERE name IN ('clutter_examples', 'clutter_model', 'clutter_scores')").map((r) => r.name as string));
  // (This is read at every start: `removed = 0`, which a hidden tag always is, is what lets it use the tags' index.)
  const marked = db.rows("SELECT 1 FROM photo_tags WHERE tag IN ('clutter_yes', 'clutter_no') AND removed = 0 LIMIT 1").length > 0;
  if (!tables.size && !marked) return false;
  const name = "Clutter";
  const id = (db.rows("SELECT id FROM smart_tags WHERE name = ?", name)[0] ?? db.rows(
    "INSERT INTO smart_tags (name, description, created_at) VALUES (?, ?, ?) RETURNING id",
    name, "Photos taken for a passing purpose: work in progress, receipts, labels.", new Date().toISOString(),
  )[0]).id as number;
  for (const [from, to] of [["clutter_yes", smartYesTag(id)], ["clutter_no", smartNoTag(id)]]) {
    db.rows("UPDATE OR REPLACE photo_tags SET tag = ? WHERE tag = ? AND removed = 0", to, from);
    for (const a of db.rows("SELECT id, filter FROM albums WHERE instr(filter, ?) > 0", `tag=${from}`)) {
      const q = new URLSearchParams(a.filter as string);
      const tags = q.getAll("tag");
      q.delete("tag");
      for (const t of tags) q.append("tag", t === from ? to : t);
      db.rows("UPDATE albums SET filter = ? WHERE id = ?", canonicalFilter(q.toString()), a.id as number);
    }
  }
  if (tables.has("clutter_examples")) {
    db.rows(
      `INSERT INTO smart_examples (smart_id, mark, model, embedding, content_hash, kept_at)
       SELECT ?, mark, model, embedding, content_hash, kept_at FROM clutter_examples ORDER BY id`, id,
    );
  }
  if (tables.has("clutter_model")) {
    db.rows(
      `INSERT OR REPLACE INTO smart_models (smart_id, version, model, weights, bias, yes, no, background, trained_at)
       SELECT ?, version, model, weights, bias, yes, no, background, trained_at FROM clutter_model`, id,
    );
  }
  if (tables.has("clutter_scores")) db.rows("INSERT OR REPLACE INTO smart_scores (smart_id, photo_id, score) SELECT ?, photo_id, score FROM clutter_scores", id);
  // A training is still due when one was waiting, when a rescan was cut short, or when there are marks and no model yet.
  const waiting = db.getState("clutter_stale");
  const due = waiting !== null ? Number(waiting) : db.getState("clutter_scan") !== null || !db.rows("SELECT 1 FROM smart_models WHERE smart_id = ?", id).length ? Date.now() : null;
  // (This also undoes what copying the examples set.)
  db.rows("UPDATE smart_tags SET stale_at = ? WHERE id = ?", due, id);
  db.setState("clutter_stale", null);
  db.setState("clutter_scan", null);
  for (const trigger of ["clutter_example_keep", "clutter_example_stale", "clutter_score_drop"]) db.rows(`DROP TRIGGER IF EXISTS ${trigger}`);
  for (const table of ["clutter_examples", "clutter_model", "clutter_scores"]) db.rows(`DROP TABLE IF EXISTS ${table}`);
  return true;
}

export interface Fit {
  weights: Float32Array;
  bias: number;
}

const sigmoid = (z: number) => 1 / (1 + Math.exp(-z));

export function probability({ weights, bias }: Fit, v: Float32Array): number {
  let z = bias;
  for (let i = 0; i < weights.length; i++) z += weights[i] * v[i];
  return sigmoid(z);
}

// L2-regularised logistic regression by gradient descent with Nesterov's momentum, from zero. The inputs are centred on
// their weighted mean first (image embeddings share a large common part, which makes the descent crawl), and the bias
// returned undoes that.
export function fit(yes: Float32Array[], no: Float32Array[], background: Float32Array[]): Fit {
  const x = [...yes, ...no, ...background];
  const n = x.length;
  const dim = x[0].length;
  const sampled = background.length ? Math.min(BACKGROUND_WEIGHT_MAX, yes.length / background.length) : 0;
  const weight = x.map((_, i) => (i < yes.length + no.length ? 1 : sampled));
  const total = weight.reduce((a, b) => a + b, 0);
  const mean = new Float64Array(dim);
  for (let i = 0; i < n; i++) for (let j = 0; j < dim; j++) mean[j] += (weight[i] / total) * x[i][j];
  const centred = new Float32Array(n * dim);
  let longest = 0;
  for (let i = 0; i < n; i++) {
    let length = 0;
    for (let j = 0; j < dim; j++) {
      const v = x[i][j] - mean[j];
      centred[i * dim + j] = v;
      length += v * v;
    }
    longest = Math.max(longest, length);
  }
  // The step is one over the most the gradient can turn.
  const step = 1 / (0.25 * (longest + 1) + PENALTY);
  // The last element is the bias. `at` is the point the momentum carries to, where the gradient is taken.
  let beta = new Float64Array(dim + 1);
  let next = new Float64Array(dim + 1);
  const at = new Float64Array(dim + 1);
  const gradient = new Float64Array(dim + 1);
  let t = 1;
  for (let k = 0; k < ITERATIONS; k++) {
    for (let j = 0; j < dim; j++) gradient[j] = PENALTY * at[j];
    gradient[dim] = 0;
    for (let i = 0; i < n; i++) {
      const o = i * dim;
      let z = at[dim];
      for (let j = 0; j < dim; j++) z += at[j] * centred[o + j];
      const miss = (weight[i] / total) * (sigmoid(z) - (i < yes.length ? 1 : 0));
      for (let j = 0; j < dim; j++) gradient[j] += miss * centred[o + j];
      gradient[dim] += miss;
    }
    const after = (1 + Math.sqrt(1 + 4 * t * t)) / 2;
    for (let j = 0; j <= dim; j++) {
      next[j] = at[j] - step * gradient[j];
      at[j] = next[j] + ((t - 1) / after) * (next[j] - beta[j]);
    }
    [beta, next] = [next, beta];
    t = after;
  }
  let bias = beta[dim];
  for (let j = 0; j < dim; j++) bias -= beta[j] * mean[j];
  return { weights: Float32Array.from(beta.subarray(0, dim)), bias };
}

type Ranked = [id: number, score: number];
const likeliest = (a: Ranked, b: Ranked) => b[1] - a[1] || b[0] - a[0];
const best = (ranked: Ranked[]) => ranked.sort(likeliest).slice(0, SUGGESTIONS_MAX);

// How far the rescan under way is. It goes over the embeddings once for all the smart tags in it (`smart_scan`).
interface Scan {
  after: number;
  done: number;
  total: number;
}

interface Model extends Fit {
  id: number;
  version: number;
  // The embedding model its weights are for.
  model: string;
  background: number;
}

const floats = (blob: unknown) => new Float32Array(blob as ArrayBuffer);

const toModel = (r: Record<string, SqlStorageValue>): Model => ({
  id: r.smart_id as number, version: r.version as number, model: r.model as string, weights: floats(r.weights),
  bias: r.bias as number, background: r.background as number,
});

export class Smart {
  // How many suggestions each smart tag has, counted when first needed; a swap resets it.
  private kept = new Map<number, number>();
  // Embeddings scored in one step (tests make it tiny).
  scanUnit = SCAN_UNIT;

  constructor(
    private db: Db,
    // The conditions that leave out of the lists what they never show unasked (see Library.unlisted).
    private listed: () => { where: string[]; args: SqlStorageValue[] },
  ) {}

  // ---- the smart tags ----
  exists(id: number): boolean {
    return this.db.rows("SELECT 1 FROM smart_tags WHERE id = ?", id).length > 0;
  }

  private name(v: unknown, own: number | null): string {
    const name = typeof v === "string" ? oneLine(v) : "";
    if (!name || name.length > SMART_NAME_MAX) throw new Error(`invalid name: 1 to ${SMART_NAME_MAX} characters`);
    const same = this.db.rows("SELECT id, name FROM smart_tags").find((r) => r.id !== own && (r.name as string).toLowerCase() === name.toLowerCase());
    if (same) throw new Error(`invalid name: there is already a smart tag called "${same.name as string}"`);
    return name;
  }

  private description(v: unknown): string | null {
    if (v === undefined || v === null) return null;
    if (typeof v !== "string" || v.trim().length > SMART_DESCRIPTION_MAX) throw new Error(`invalid description: at most ${SMART_DESCRIPTION_MAX} characters`);
    return v.trim() || null;
  }

  create(name: unknown, description: unknown): SmartTag {
    if ((this.db.rows("SELECT COUNT(*) AS n FROM smart_tags")[0].n as number) >= SMART_MAX) {
      throw new Error(`invalid smart tag: there can be at most ${SMART_MAX}; delete one first`);
    }
    const id = this.db.rows(
      "INSERT INTO smart_tags (name, description, created_at) VALUES (?, ?, ?) RETURNING id", this.name(name, null), this.description(description), new Date().toISOString(),
    )[0].id as number;
    return this.list(id)[0];
  }

  // Changes what is given; anything left undefined stays.
  patch(id: number, name: unknown, description: unknown): SmartTag {
    if (!this.exists(id)) throw new Error("not found: smart tag");
    this.db.tx(() => {
      if (name !== undefined) this.db.rows("UPDATE smart_tags SET name = ? WHERE id = ?", this.name(name, id), id);
      if (description !== undefined) this.db.rows("UPDATE smart_tags SET description = ? WHERE id = ?", this.description(description), id);
    });
    return this.list(id)[0];
  }

  // Deletes a smart tag with its marks, examples, model and suggestions. The photos themselves are never touched.
  delete(id: number): boolean {
    if (!this.exists(id)) return false;
    this.db.tx(() => {
      this.db.rows("DELETE FROM photo_tags WHERE tag IN (?, ?) AND removed = 0", smartYesTag(id), smartNoTag(id));
      this.db.rows("DELETE FROM smart_examples WHERE smart_id = ?", id);
      this.forget(id);
      this.db.rows("DELETE FROM smart_tags WHERE id = ?", id);
    });
    return true;
  }

  // Takes away a smart tag's model and suggestions, and takes it out of the rescan under way.
  private forget(id: number): void {
    this.db.rows("DELETE FROM smart_models WHERE smart_id = ?", id);
    this.db.rows("DELETE FROM smart_scores WHERE smart_id = ?", id);
    this.db.rows("DELETE FROM smart_scan WHERE smart_id = ?", id);
    if (!this.db.rows("SELECT 1 FROM smart_scan LIMIT 1").length) this.db.setState("smart_scan", null);
    this.kept.delete(id);
  }

  // ---- training and scoring ----
  // What these smart tags (all of them when not said) are trained on changed. True when one of them was not already waiting
  // to train, so the alarm needs arming.
  touch(ids?: number[]): boolean {
    const these = ids === undefined ? "" : " AND id IN (SELECT value FROM json_each(?))";
    const args = ids === undefined ? [] : [JSON.stringify(ids)];
    const fresh = this.db.rows(`SELECT 1 FROM smart_tags WHERE stale_at IS NULL${these} LIMIT 1`, ...args).length > 0;
    this.db.rows(`UPDATE smart_tags SET stale_at = ? WHERE true${these}`, Date.now(), ...args);
    return fresh;
  }

  // As `touch`, without putting off a training that is already waiting.
  private want(id: number): boolean {
    return this.db.rows("UPDATE smart_tags SET stale_at = ? WHERE id = ? AND stale_at IS NULL RETURNING 1", Date.now(), id).length > 0;
  }

  nextAt(): number | null {
    if (this.db.getState("smart_scan") !== null) return Date.now();
    const stale = this.db.rows("SELECT MIN(stale_at) AS at FROM smart_tags")[0].at as number | null;
    return stale === null ? null : stale + SMART_QUIET;
  }

  // One alarm's worth: a training that is due (one smart tag's), else the next part of a rescan.
  step(): void {
    const due = this.db.rows("SELECT id FROM smart_tags WHERE stale_at <= ? ORDER BY stale_at, id LIMIT 1", Date.now() - SMART_QUIET)[0];
    if (due) this.train(due.id as number);
    else this.scanStep();
  }

  private embeddingModel(): string | null {
    return this.db.getState("embed_model") ?? ((this.db.rows("SELECT model FROM photo_embeddings ORDER BY photo_id DESC LIMIT 1")[0]?.model as string | undefined) ?? null);
  }

  private model(id: number): Model | null {
    const r = this.db.rows("SELECT * FROM smart_models WHERE smart_id = ?", id)[0];
    return r ? toModel(r) : null;
  }

  // The examples of one mark: the marked photos that have their embedding, those in the bin or deleted and not yet purged
  // included (people delete what they mark), and the ones kept from purged photos.
  private examples(id: number, mark: "yes" | "no", model: string): Float32Array[] {
    return [
      ...this.db.rows(
        `SELECT e.embedding FROM photo_tags t CROSS JOIN photo_embeddings e ON e.photo_id = t.photo_id
         WHERE t.tag = ? AND t.removed = 0 AND e.model = ? ORDER BY t.photo_id`,
        mark === "yes" ? smartYesTag(id) : smartNoTag(id), model,
      ),
      ...this.db.rows("SELECT embedding FROM smart_examples WHERE smart_id = ? AND mark = ? AND model = ? ORDER BY id", id, mark, model),
    ].map((r) => floats(r.embedding));
  }

  private background(id: number, count: number, model: string): Float32Array[] {
    const listed = this.listed();
    const ids = this.db.rows(
      `SELECT id FROM photos WHERE embed_state = 'done' AND deleted_at IS NULL AND ${["trashed_at IS NULL", unmarked(id), ...listed.where].join(" AND ")}
       ORDER BY ${SAMPLE_ORDER} LIMIT ?`,
      ...listed.args, count,
    ).map((r) => r.id as number);
    return this.db.rows(
      "SELECT e.embedding FROM json_each(?) j CROSS JOIN photo_embeddings e ON e.photo_id = j.value WHERE e.model = ? ORDER BY j.key",
      JSON.stringify(ids), model,
    ).map((r) => floats(r.embedding));
  }

  // Trains one smart tag, and starts the rescan again from the beginning with it among those scored.
  private train(id: number): void {
    const model = this.embeddingModel();
    const yes = model === null ? [] : this.examples(id, "yes", model);
    const no = yes.length < SMART_MIN_YES ? [] : this.examples(id, "no", model!);
    const background = yes.length < SMART_MIN_YES ? [] : this.background(id, Math.min(BACKGROUND_MAX, Math.max(BACKGROUND_MIN, BACKGROUND_PER_YES * yes.length)), model!);
    const result = yes.length >= SMART_MIN_YES && no.length + background.length >= MIN_OTHERS ? fit(yes, no, background) : null;
    this.db.tx(() => {
      this.db.rows("UPDATE smart_tags SET stale_at = NULL WHERE id = ?", id);
      if (!result) return this.forget(id);
      const version = (this.model(id)?.version ?? 0) + 1;
      this.db.rows(
        "INSERT OR REPLACE INTO smart_models (smart_id, version, model, weights, bias, yes, no, background, trained_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        id, version, model!, result.weights.buffer as ArrayBuffer, result.bias, yes.length, no.length, background.length, Date.now(),
      );
      this.db.rows("INSERT OR REPLACE INTO smart_scan (smart_id, best) VALUES (?, '[]')", id);
      this.db.rows("UPDATE smart_scan SET best = '[]' WHERE best != '[]'");
      // Counted from an index: counting the embeddings themselves would read all of them.
      const total = this.db.rows("SELECT COUNT(*) AS n FROM photos WHERE embed_state = 'done' AND deleted_at IS NULL")[0].n as number;
      this.setScan({ after: 0, done: 0, total });
    });
  }

  private scan(): Scan | null {
    const s = this.db.getState("smart_scan");
    return s === null ? null : (JSON.parse(s) as Scan);
  }

  private setScan(scan: Scan): void {
    this.db.setState("smart_scan", JSON.stringify(scan));
  }

  private setBest(id: number, ranked: Ranked[]): void {
    this.db.rows("UPDATE smart_scan SET best = ? WHERE smart_id = ?", JSON.stringify(ranked), id);
  }

  // Of the photos found for each smart tag, those a list may suggest: still there, listed and not marked for it.
  private suggestible(found: Map<number, Ranked[]>): Map<number, Ranked[]> {
    const all = JSON.stringify([...new Set([...found.values()].flatMap((ranked) => ranked.map(([photo]) => photo)))]);
    if (all === "[]") return found;
    const listed = this.listed();
    const ok = new Set(
      this.db.rows(
        `SELECT id FROM photos WHERE id IN (SELECT value FROM json_each(?)) AND ${["deleted_at IS NULL", ...listed.where].join(" AND ")}`,
        all, ...listed.args,
      ).map((r) => r.id as number),
    );
    // (`+tag` reads each photo's own tags, rather than looking up every photo under every smart tag's two.)
    const marked = new Set(
      this.db.rows(`SELECT photo_id, tag FROM photo_tags WHERE photo_id IN (SELECT value FROM json_each(?)) AND removed = 0 AND +tag IN (${MARK_TAGS})`, all)
        .map((r) => `${r.tag as string} ${r.photo_id as number}`),
    );
    return new Map(
      [...found].map(([id, ranked]) => [id, ranked.filter(([photo]) => ok.has(photo) && !marked.has(`${smartYesTag(id)} ${photo}`) && !marked.has(`${smartNoTag(id)} ${photo}`))]),
    );
  }

  // Scores the next embeddings with every model in the rescan: one read of them, and a dot product for each model. At the
  // end each smart tag's suggestions are replaced at once, so a set is never empty or half built meanwhile.
  private scanStep(): void {
    const scan = this.scan();
    if (!scan) return;
    const runs = this.db.rows("SELECT m.*, s.best FROM smart_scan s CROSS JOIN smart_models m ON m.smart_id = s.smart_id")
      .map((r) => ({ model: toModel(r), best: JSON.parse(r.best as string) as Ranked[] }));
    const rows = this.db.rows("SELECT photo_id, model, embedding FROM photo_embeddings WHERE photo_id > ? ORDER BY photo_id LIMIT ?", scan.after, this.scanUnit)
      .map((r) => ({ photo: r.photo_id as number, model: r.model as string, v: floats(r.embedding) }));
    const found = this.suggestible(new Map(runs.map(({ model, best }) => {
      // Once a set is full only what beats the least of it matters.
      const least = best.length < SUGGESTIONS_MAX ? null : best[best.length - 1];
      return [model.id, rows.flatMap((r): Ranked[] => {
        const score = r.model === model.model ? probability(model, r.v) : 0;
        const ranked: Ranked = [r.photo, score];
        return score >= THRESHOLD && (!least || likeliest(ranked, least) < 0) ? [ranked] : [];
      })];
    })));
    for (const run of runs) {
      const more = found.get(run.model.id)!;
      if (more.length) run.best = best([...run.best, ...more]);
    }
    scan.done += rows.length;
    if (rows.length === this.scanUnit) {
      scan.after = rows[rows.length - 1].photo;
      this.db.tx(() => {
        for (const run of runs) if (found.get(run.model.id)!.length) this.setBest(run.model.id, run.best);
        this.setScan(scan);
      });
      return;
    }
    this.db.tx(() => {
      for (const run of runs) {
        this.db.rows("DELETE FROM smart_scores WHERE smart_id = ?", run.model.id);
        // Not those whose embedding went while the rescan ran.
        this.db.rows(
          `INSERT INTO smart_scores (smart_id, photo_id, score) SELECT ?, json_extract(j.value, '$[0]'), json_extract(j.value, '$[1]') FROM json_each(?) j
           WHERE EXISTS (SELECT 1 FROM photo_embeddings e WHERE e.photo_id = json_extract(j.value, '$[0]'))`,
          run.model.id, JSON.stringify(run.best),
        );
      }
      this.db.rows("DELETE FROM smart_scan");
      this.db.setState("smart_scan", null);
    });
    this.kept.clear();
  }

  // A photo's embedding was stored: it is scored at once with every model there is. For a smart tag it is marked for, it
  // is a new example instead. True as for `touch`.
  embedded(photo: number): boolean {
    const r = this.db.rows("SELECT model, embedding FROM photo_embeddings WHERE photo_id = ?", photo)[0];
    if (this.db.getState("embed_model") !== r.model) this.db.setState("embed_model", r.model as string);
    const marks = new Set(this.marks(photo).keys());
    let arm = marks.size > 0 && this.touch([...marks]);
    const scan = this.scan();
    for (const tag of this.db.rows("SELECT id FROM smart_tags")) {
      const id = tag.id as number;
      if (marks.has(id)) continue;
      const m = this.model(id);
      // While the model was made from few photos (the library is still being embedded), more of them train it again.
      const short = !m || m.model !== r.model || m.background < BACKGROUND_MIN;
      if (short && this.db.rows("SELECT 1 FROM photo_tags WHERE tag IN (?, ?) AND removed = 0 LIMIT 1", smartYesTag(id), smartNoTag(id)).length) {
        arm = this.want(id) || arm;
      }
      if (!m || m.model !== r.model) continue;
      const score = probability(m, floats(r.embedding));
      const found = score >= THRESHOLD ? this.suggestible(new Map([[id, [[photo, score] as Ranked]]])).get(id)! : [];
      this.put(id, photo, found[0]?.[1] ?? null);
      // One the rescan has passed would be lost when it replaces the set.
      const run = scan && photo <= scan.after ? this.db.rows("SELECT best FROM smart_scan WHERE smart_id = ?", id)[0] : undefined;
      if (!run) continue;
      const before = JSON.parse(run.best as string) as Ranked[];
      const rest = before.filter(([other]) => other !== photo);
      if (found.length || rest.length < before.length) this.setBest(id, best([...rest, ...found]));
    }
    return arm;
  }

  // Sets or takes away one photo's suggestion for a smart tag, keeping the set within its cap.
  private put(id: number, photo: number, score: number | null): void {
    let kept = this.kept.get(id) ?? (this.db.rows("SELECT COUNT(*) AS n FROM smart_scores WHERE smart_id = ?", id)[0].n as number);
    kept -= this.db.rows("DELETE FROM smart_scores WHERE photo_id = ? AND smart_id = ? RETURNING 1", photo, id).length;
    if (score !== null) {
      this.db.rows("INSERT INTO smart_scores (smart_id, photo_id, score) VALUES (?, ?, ?)", id, photo, score);
      if (++kept > SUGGESTIONS_MAX) {
        this.db.rows("DELETE FROM smart_scores WHERE smart_id = ? AND photo_id = (SELECT photo_id FROM smart_scores WHERE smart_id = ? ORDER BY score, photo_id LIMIT 1)", id, id);
        kept--;
      }
    }
    this.kept.set(id, kept);
  }

  // ---- what is shown ----
  // The photo's marks, by smart tag.
  private marks(photo: number): Map<number, Exclude<SmartMark, null>> {
    return new Map(
      this.db.rows(`SELECT tag FROM photo_tags WHERE photo_id = ? AND removed = 0 AND +tag IN (${MARK_TAGS})`, photo).map((r) => {
        const tag = r.tag as string;
        const id = smartTagId(tag)!;
        return [id, tag === smartYesTag(id) ? "yes" : "no"];
      }),
    );
  }

  // The smart tags the photo is marked or suggested for, by name.
  ofPhoto(photo: number): PhotoSmartTag[] {
    const marks = this.marks(photo);
    const listed = this.listed();
    const scores = new Map(
      this.db.rows(
        `SELECT s.smart_id, s.score FROM smart_scores s CROSS JOIN photos ON photos.id = s.photo_id
         WHERE ${["s.photo_id = ?", "deleted_at IS NULL", "trashed_at IS NULL", ...listed.where].join(" AND ")}`,
        photo, ...listed.args,
      ).map((r) => [r.smart_id as number, r.score as number]),
    );
    return this.db.rows("SELECT id, name FROM smart_tags ORDER BY name COLLATE NOCASE, id").flatMap((r): PhotoSmartTag[] => {
      const id = r.id as number;
      const mark = marks.get(id) ?? null;
      const score = mark === null ? (scores.get(id) ?? null) : null;
      return mark === null && score === null ? [] : [{ id, name: r.name as string, mark, score }];
    });
  }

  // Every smart tag (or the one asked for) with its counts and what its classifier has made of them, by name.
  list(only?: number): SmartTag[] {
    const tags = this.db.rows(`SELECT id, name, description, stale_at FROM smart_tags ${only === undefined ? "" : "WHERE id = ?"} ORDER BY name COLLATE NOCASE, id`, ...(only === undefined ? [] : [only]));
    if (!tags.length) return [];
    // Marks on shown photos; and the marked photos (not videos, which get none) that still wait for their embedding, also
    // those deleted since: they are embedded until the purge (see markedEmbeds).
    const marks = new Map(
      this.db.rows(
        `SELECT t.tag, SUM(photos.deleted_at IS NULL AND photos.trashed_at IS NULL) AS shown, SUM(photos.kind = 'photo' AND photos.embed_state = 'pending') AS waiting
         FROM photo_tags t CROSS JOIN photos ON photos.id = t.photo_id WHERE t.tag IN (${MARK_TAGS}) AND t.removed = 0 GROUP BY t.tag`,
      ).map((r) => [r.tag as string, { shown: r.shown as number, waiting: r.waiting as number }]),
    );
    const model = this.embeddingModel();
    const listed = this.listed();
    const scan = this.scan();
    return tags.map((r): SmartTag => {
      const id = r.id as number;
      const yes = marks.get(smartYesTag(id));
      const no = marks.get(smartNoTag(id));
      // Examples that count: those with an embedding (the waiting ones are counted beside this).
      const examples = model === null ? 0 : (this.db.rows(
        `SELECT (SELECT COUNT(*) FROM photo_tags t CROSS JOIN photo_embeddings e ON e.photo_id = t.photo_id WHERE t.tag = ? AND t.removed = 0 AND e.model = ?)
           + (SELECT COUNT(*) FROM smart_examples WHERE smart_id = ? AND mark = 'yes' AND model = ?) AS n`,
        smartYesTag(id), model, id, model,
      )[0].n as number);
      const needed = Math.max(0, SMART_MIN_YES - examples);
      const m = this.db.rows("SELECT yes, no, background, trained_at FROM smart_models WHERE smart_id = ?", id)[0];
      const scoring = scan && this.db.rows("SELECT 1 FROM smart_scan WHERE smart_id = ?", id).length > 0;
      return {
        id, name: r.name as string, description: (r.description as string | null) ?? null,
        yes: yes?.shown ?? 0, no: no?.shown ?? 0,
        kept: this.db.rows("SELECT COUNT(*) AS n FROM smart_examples WHERE smart_id = ?", id)[0].n as number,
        waiting: (yes?.waiting ?? 0) + (no?.waiting ?? 0),
        needed,
        model: m ? { yes: m.yes as number, no: m.no as number, background: m.background as number, trainedAt: m.trained_at as number } : null,
        suggested: this.db.rows(
          `SELECT COUNT(*) AS n FROM smart_scores s CROSS JOIN photos ON photos.id = s.photo_id
           WHERE ${["s.smart_id = ?", "deleted_at IS NULL", "trashed_at IS NULL", unmarked(id), ...listed.where].join(" AND ")}`,
          id, ...listed.args,
        )[0].n as number,
        // A training still to come outdates the rescan it will replace.
        work: r.stale_at !== null && needed === 0 ? { state: "training" } : scoring ? { state: "scoring", done: scan.done, total: scan.total } : null,
      };
    });
  }
}
