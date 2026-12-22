// The classifier of clutter: logistic regression over the image embeddings the Library already holds, learnt from the
// marks a person made. It only suggests: nothing here writes to a photo, and nothing bins or deletes one for its score.
import { CLUTTER_NO, CLUTTER_YES } from "../shared/types";
import type { ClutterModelStatus, ClutterWork } from "../shared/types";
import type { Db } from "./faces";

// No model until this many examples of clutter, nor until there is this much to tell them from (marked "not", or sampled):
// with nothing on the other side every photo would look like clutter.
const MIN_YES = 5;
const MIN_OTHERS = 20;
// The sample of unmarked photos taken to be ordinary ones: this many for each example of clutter, within these bounds.
const BACKGROUND_PER_YES = 20;
const BACKGROUND_MIN = 300;
const BACKGROUND_MAX = 2000;
// A mark weighs 1. The whole sample weighs as much as the clutter examples together, so that the two sides balance, and
// none of it more than this: one "not" on a lookalike outweighs several sampled photos (twenty and more, while the sample
// is twenty to one), and the clutter that hides in the sample, unmarked, counts for little.
const BACKGROUND_WEIGHT_MAX = 0.25;
// The penalty on the weights (not the bias), and the steps of gradient descent: fixed, so the same input gives the same model.
const PENALTY = 1e-3;
const ITERATIONS = 300;
// A photo is suggested at this probability or more, the likeliest first, and at most this many are kept.
const THRESHOLD = 0.5;
export const SUGGESTIONS_MAX = 2000;
// Embeddings scored in one alarm: 3 KB each, so about 6 MB.
const SCAN_UNIT = 2000;
// Training waits until nothing has changed for this long, so that a run of marks trains once.
export const CLUTTER_QUIET = 30_000;

// A photo that nobody has marked either way.
export const UNMARKED = `photos.id NOT IN (SELECT photo_id FROM photo_tags WHERE tag IN ('${CLUTTER_YES}', '${CLUTTER_NO}') AND removed = 0)`;

// What picking the sample reads: the embedded photos in a fixed scattered order (a multiplicative hash of the id), so
// that the same photos are picked from one training to the next, and only as many rows are read as are picked.
const SAMPLE_ORDER = "((id * 2654435761) % 4294967296)";

// The scores go with the embedding they were made from (new content, a purged row). The kept example of a purged photo
// changes what is trained on.
export const CLUTTER_SCHEMA = `
  CREATE TABLE IF NOT EXISTS clutter_model (
    id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL, model TEXT NOT NULL, weights BLOB NOT NULL, bias REAL NOT NULL,
    yes INTEGER NOT NULL, no INTEGER NOT NULL, background INTEGER NOT NULL, trained_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS clutter_scores (photo_id INTEGER PRIMARY KEY, score REAL NOT NULL);
  CREATE INDEX IF NOT EXISTS clutter_scores_rank ON clutter_scores (score DESC, photo_id DESC);
  CREATE INDEX IF NOT EXISTS photos_sample ON photos (${SAMPLE_ORDER}) WHERE embed_state = 'done' AND deleted_at IS NULL;
  CREATE TRIGGER IF NOT EXISTS clutter_score_drop AFTER DELETE ON photo_embeddings BEGIN
    DELETE FROM clutter_scores WHERE photo_id = old.photo_id;
  END;
  CREATE TRIGGER IF NOT EXISTS clutter_example_stale AFTER INSERT ON clutter_examples BEGIN
    INSERT OR REPLACE INTO sync_state (key, value) VALUES ('clutter_stale', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
  END;
`;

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
// A rescan under way: the model it scores with, how far it is, and the suggestions found so far, which replace the old
// ones only when it ends.
interface Scan {
  after: number;
  done: number;
  total: number;
  best: Ranked[];
}

interface Model extends Fit {
  version: number;
  // The embedding model its weights are for.
  model: string;
  background: number;
}

const floats = (blob: unknown) => new Float32Array(blob as ArrayBuffer);

export class Clutter {
  // How many rows clutter_scores has, counted when first needed; a swap resets it.
  private kept: number | null = null;
  // Embeddings scored in one step (tests make it tiny).
  scanUnit = SCAN_UNIT;

  constructor(
    private db: Db,
    // The conditions that leave out of the lists what they never show unasked (see Library.unlisted).
    private listed: () => { where: string[]; args: SqlStorageValue[] },
  ) {}

  // What is trained on changed. True when nothing was waiting to train, so the alarm needs arming.
  touch(): boolean {
    const waiting = this.db.getState("clutter_stale") !== null;
    this.db.setState("clutter_stale", Date.now());
    return !waiting;
  }

  // As `touch`, without putting off a training that is already waiting.
  private want(): boolean {
    return this.db.getState("clutter_stale") === null && this.touch();
  }

  nextAt(): number | null {
    if (this.db.getState("clutter_scan") !== null) return Date.now();
    const stale = this.db.getState("clutter_stale");
    return stale === null ? null : Number(stale) + CLUTTER_QUIET;
  }

  // One alarm's worth: a training that is due, else the next part of a rescan.
  step(): void {
    const stale = this.db.getState("clutter_stale");
    if (stale !== null && Date.now() >= Number(stale) + CLUTTER_QUIET) this.train();
    else this.scanStep();
  }

  private embeddingModel(): string | null {
    return this.db.getState("embed_model") ?? ((this.db.rows("SELECT model FROM photo_embeddings ORDER BY photo_id DESC LIMIT 1")[0]?.model as string | undefined) ?? null);
  }

  private model(): Model | null {
    const r = this.db.rows("SELECT * FROM clutter_model")[0];
    return r ? { version: r.version as number, model: r.model as string, weights: floats(r.weights), bias: r.bias as number, background: r.background as number } : null;
  }

  // The examples of one mark: the marked photos that have their embedding, those in the bin or deleted and not yet purged
  // included (people delete what they mark), and the ones kept from purged photos.
  private examples(mark: "yes" | "no", model: string): Float32Array[] {
    return [
      ...this.db.rows(
        `SELECT e.embedding FROM photo_tags t CROSS JOIN photo_embeddings e ON e.photo_id = t.photo_id
         WHERE t.tag = ? AND t.removed = 0 AND e.model = ? ORDER BY t.photo_id`,
        mark === "yes" ? CLUTTER_YES : CLUTTER_NO, model,
      ),
      ...this.db.rows("SELECT embedding FROM clutter_examples WHERE mark = ? AND model = ? ORDER BY id", mark, model),
    ].map((r) => floats(r.embedding));
  }

  private background(count: number, model: string): Float32Array[] {
    const listed = this.listed();
    const ids = this.db.rows(
      `SELECT id FROM photos WHERE embed_state = 'done' AND deleted_at IS NULL AND ${["trashed_at IS NULL", UNMARKED, ...listed.where].join(" AND ")}
       ORDER BY ${SAMPLE_ORDER} LIMIT ?`,
      ...listed.args, count,
    ).map((r) => r.id as number);
    return this.db.rows(
      "SELECT e.embedding FROM json_each(?) j CROSS JOIN photo_embeddings e ON e.photo_id = j.value WHERE e.model = ? ORDER BY j.key",
      JSON.stringify(ids), model,
    ).map((r) => floats(r.embedding));
  }

  private train(): void {
    const model = this.embeddingModel();
    const yes = model === null ? [] : this.examples("yes", model);
    const no = yes.length < MIN_YES ? [] : this.examples("no", model!);
    const background = yes.length < MIN_YES ? [] : this.background(Math.min(BACKGROUND_MAX, Math.max(BACKGROUND_MIN, BACKGROUND_PER_YES * yes.length)), model!);
    const result = yes.length >= MIN_YES && no.length + background.length >= MIN_OTHERS ? fit(yes, no, background) : null;
    this.db.tx(() => {
      this.db.setState("clutter_stale", null);
      this.db.setState("clutter_scan", null);
      if (!result) {
        this.db.rows("DELETE FROM clutter_model");
        this.db.rows("DELETE FROM clutter_scores");
        this.kept = null;
        return;
      }
      const version = (this.model()?.version ?? 0) + 1;
      this.db.rows(
        "INSERT OR REPLACE INTO clutter_model (id, version, model, weights, bias, yes, no, background, trained_at) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)",
        version, model!, result.weights.buffer as ArrayBuffer, result.bias, yes.length, no.length, background.length, Date.now(),
      );
      // Counted from an index: counting the embeddings themselves would read all of them.
      const total = this.db.rows("SELECT COUNT(*) AS n FROM photos WHERE embed_state = 'done' AND deleted_at IS NULL")[0].n as number;
      this.setScan({ after: 0, done: 0, total, best: [] });
    });
  }

  private scan(): Scan | null {
    const s = this.db.getState("clutter_scan");
    return s === null ? null : (JSON.parse(s) as Scan);
  }

  private setScan(scan: Scan): void {
    this.db.setState("clutter_scan", JSON.stringify(scan));
  }

  // Of those that qualify, the ones a list may suggest: still there, listed and not marked.
  private suggestible(found: Ranked[]): Ranked[] {
    const listed = this.listed();
    const ok = new Set(
      this.db.rows(
        `SELECT id FROM photos WHERE id IN (SELECT value FROM json_each(?)) AND ${["deleted_at IS NULL", UNMARKED, ...listed.where].join(" AND ")}`,
        JSON.stringify(found.map(([id]) => id)), ...listed.args,
      ).map((r) => r.id as number),
    );
    return found.filter(([id]) => ok.has(id));
  }

  private scanStep(): void {
    const scan = this.scan();
    const m = scan && this.model();
    if (!scan) return;
    if (!m) return this.db.setState("clutter_scan", null);
    const rows = this.db.rows("SELECT photo_id, model, embedding FROM photo_embeddings WHERE photo_id > ? ORDER BY photo_id LIMIT ?", scan.after, this.scanUnit);
    const found = rows.flatMap((r): Ranked[] => {
      const score = r.model === m.model ? probability(m, floats(r.embedding)) : 0;
      return score >= THRESHOLD ? [[r.photo_id as number, score]] : [];
    });
    scan.best = [...scan.best, ...this.suggestible(found)].sort(likeliest).slice(0, SUGGESTIONS_MAX);
    scan.done += rows.length;
    if (rows.length === this.scanUnit) {
      scan.after = rows[rows.length - 1].photo_id as number;
      return this.setScan(scan);
    }
    this.db.tx(() => {
      this.db.rows("DELETE FROM clutter_scores");
      // Not those whose embedding went while the rescan ran.
      this.db.rows(
        `INSERT INTO clutter_scores (photo_id, score) SELECT json_extract(j.value, '$[0]'), json_extract(j.value, '$[1]') FROM json_each(?) j
         WHERE EXISTS (SELECT 1 FROM photo_embeddings e WHERE e.photo_id = json_extract(j.value, '$[0]'))`,
        JSON.stringify(scan.best),
      );
      this.db.setState("clutter_scan", null);
    });
    this.kept = null;
  }

  // A photo's embedding was stored: it is scored at once with the model there is. A marked one is a new example. True as
  // for `touch`.
  embedded(photo: number): boolean {
    const r = this.db.rows("SELECT model, embedding FROM photo_embeddings WHERE photo_id = ?", photo)[0];
    if (this.db.getState("embed_model") !== r.model) this.db.setState("embed_model", r.model as string);
    const marks = `tag IN ('${CLUTTER_YES}', '${CLUTTER_NO}') AND removed = 0`;
    if (this.db.rows(`SELECT 1 FROM photo_tags WHERE photo_id = ? AND ${marks}`, photo).length) return this.touch();
    const m = this.model();
    // While the model was made from few photos (the library is still being embedded), more of them train it again.
    const short = !m || m.model !== r.model || m.background < BACKGROUND_MIN;
    const arm = short && this.db.rows(`SELECT 1 FROM photo_tags WHERE ${marks} LIMIT 1`).length > 0 && this.want();
    if (!m || m.model !== r.model) return arm;
    const score = probability(m, floats(r.embedding));
    const found = score >= THRESHOLD ? this.suggestible([[photo, score]]) : [];
    this.put(photo, found[0]?.[1] ?? null);
    const scan = this.scan();
    // One the rescan has passed would be lost when it replaces the set.
    if (scan && photo <= scan.after) {
      scan.best = [...scan.best.filter(([id]) => id !== photo), ...found].sort(likeliest).slice(0, SUGGESTIONS_MAX);
      this.setScan(scan);
    }
    return arm;
  }

  // Sets or takes away one photo's suggestion, keeping the set within its cap.
  private put(photo: number, score: number | null): void {
    this.kept ??= this.db.rows("SELECT COUNT(*) AS n FROM clutter_scores")[0].n as number;
    this.kept -= this.db.rows("DELETE FROM clutter_scores WHERE photo_id = ? RETURNING 1", photo).length;
    if (score === null) return;
    this.db.rows("INSERT INTO clutter_scores (photo_id, score) VALUES (?, ?)", photo, score);
    if (++this.kept <= SUGGESTIONS_MAX) return;
    this.db.rows("DELETE FROM clutter_scores WHERE photo_id = (SELECT photo_id FROM clutter_scores ORDER BY score, photo_id LIMIT 1)");
    this.kept--;
  }

  // The photo's score when it is suggested, else null.
  score(photo: number): number | null {
    const listed = this.listed();
    const r = this.db.rows(
      `SELECT s.score FROM clutter_scores s CROSS JOIN photos ON photos.id = s.photo_id
       WHERE ${["s.photo_id = ?", "deleted_at IS NULL", "trashed_at IS NULL", UNMARKED, ...listed.where].join(" AND ")}`,
      photo, ...listed.args,
    )[0];
    return r ? (r.score as number) : null;
  }

  status(): { needed: number; model: ClutterModelStatus | null; suggested: number; work: ClutterWork | null } {
    const model = this.embeddingModel();
    // Examples that count: those with an embedding (the waiting ones are counted beside this).
    const yes = model === null ? 0 : (this.db.rows(
      `SELECT (SELECT COUNT(*) FROM photo_tags t CROSS JOIN photo_embeddings e ON e.photo_id = t.photo_id WHERE t.tag = ? AND t.removed = 0 AND e.model = ?)
         + (SELECT COUNT(*) FROM clutter_examples WHERE mark = 'yes' AND model = ?) AS n`,
      CLUTTER_YES, model, model,
    )[0].n as number);
    const m = this.db.rows("SELECT yes, no, background, trained_at FROM clutter_model")[0];
    const listed = this.listed();
    const suggested = this.db.rows(
      `SELECT COUNT(*) AS n FROM clutter_scores s CROSS JOIN photos ON photos.id = s.photo_id
       WHERE ${["deleted_at IS NULL", "trashed_at IS NULL", UNMARKED, ...listed.where].join(" AND ")}`,
      ...listed.args,
    )[0].n as number;
    const scan = this.scan();
    const needed = Math.max(0, MIN_YES - yes);
    return {
      needed,
      model: m ? { clutter: m.yes as number, not: m.no as number, background: m.background as number, trainedAt: m.trained_at as number } : null,
      suggested,
      // A training still to come outdates the rescan it will replace.
      work: this.db.getState("clutter_stale") !== null && needed === 0 ? { state: "training" } : scan ? { state: "scoring", done: scan.done, total: scan.total } : null,
    };
  }
}
