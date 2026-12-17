import Anthropic from "@anthropic-ai/sdk";
import type { CaptionStatus, WorkState } from "../shared/types";
import { cleanTag, NO_THUMBNAIL } from "../shared/types";
import { toBase64, type Db } from "./faces";
import { MAX_TRIES, thumbVersion, waitAfter } from "./work";

// Captions and tags come from Claude Haiku 5.5, called from the Worker through the Message Batches API (half price,
// and new photos are captioned while the home machine sleeps). The `sm` 640 px thumbnail from R2 is the picture.
export const CAPTION_MODEL = "claude-haiku-5-5";
// USD per million tokens at the standard rate (prompts up to 100K tokens, which these are); batches pay half.
export const INPUT_USD_PER_MTOK = 0.1;
export const OUTPUT_USD_PER_MTOK = 0.5;
export const BATCH_DISCOUNT = 0.5;

// A batch is at most BATCH_MAX photos and BATCH_MAX_BYTES of base64 images, whichever comes first. The API takes 256 MB, but
// the Worker holds the images, the JSON of the request and its encoding at once inside 128 MB: a 640 px JPEG is usually
// 30 to 100 KB (40 to 130 KB as base64), so 100 photos are about 5 to 13 MB, and 12 MB keeps the peak near 40 MB.
export const BATCH_MAX = 100;
export const BATCH_MAX_BYTES = 12 * 1024 * 1024;
// A batch goes out when BATCH_MAX photos are ready, or when the first of the ready ones has waited MAX_WAIT. So a new
// photo waits at most ten minutes for a batch, then the batch's own time (usually well under an hour).
export const MAX_WAIT = 10 * 60_000;
// Batches in flight at once; more would only queue at Anthropic.
export const MAX_OPEN_BATCHES = 10;
// Open batches are looked at this often, not in a loop: the alarm is re-armed for it.
export const POLL_EVERY = 2 * 60_000;
// A batch that is still not ended this long after it was sent is past its 24 hour life: its photos are tried again.
export const GIVE_UP_AFTER = 26 * 3_600_000;
export const CAP_DEFAULT = 60_000;
export const CAP_MAX = 10_000_000;
// The answer is about 100 tokens; the rest is room for the thinking that `effort: low` leaves.
const MAX_TOKENS = 1024;
const SCHEMA_ERROR_MAX = 300;
// The most of one answer that is read: a batch's results are at most BATCH_MAX answers of a few KB each.
const MAX_RESPONSE = 8 * 1024 * 1024;
const BACKOFF_MAX = 30 * 60_000;

// Where the SDK's HTTP goes (tests replace it, as they do Dropbox's).
export const llm = {
  fetch: (url: string | URL | Request, init?: RequestInit): Promise<Response> => fetch(url, init),
  maxRetries: 2,
  timeout: 120_000,
};

// One request with its whole answer under a deadline and a size cap: the SDK's own timeout ends at the headers, and a
// body that stalled after them would hold the Library's alarm for ever.
async function boundedFetch(url: string | URL | Request, init?: RequestInit): Promise<Response> {
  const signal = AbortSignal.timeout(llm.timeout);
  const res = await llm.fetch(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal });
  if (!res.body) return res;
  // Each read races the deadline itself (a pipe with the signal does not end a stalled read in workerd).
  const reader = res.body.getReader();
  const late = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  late.catch(() => {});
  let left = MAX_RESPONSE;
  const body = new ReadableStream<Uint8Array>({
    async pull(out) {
      try {
        const { done, value } = await Promise.race([reader.read(), late]);
        if (done) return out.close();
        left -= value.byteLength;
        if (left < 0) throw new Error("Anthropic's answer is too large");
        out.enqueue(value);
      } catch (e) {
        out.error(e);
        reader.cancel(e).catch(() => {});
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return new Response(body, res);
}

// Whether a row of `photos` has failed the last stage that could make its thumbnail: Dropbox's own failure, or, for what
// Dropbox does not convert, the runner's. `row` is the prefix of the columns ("new." in a trigger).
export const thumbnailFailed = (row = "") =>
  `(${row}thumb_state = 'failed' OR (${row}thumb_state = 'unsupported' AND CASE ${row}kind WHEN 'video' THEN ${row}video_state ELSE ${row}render_state END = 'failed'))`;

export const CAPTION_SCHEMA = `
  -- A batch sent to Anthropic. batch_id is NULL while the request is being made: a row left like that by a restart
  -- may or may not have created a batch, and its photos are put back.
  CREATE TABLE IF NOT EXISTS caption_batches (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    batch_id TEXT,
    submitted_at INTEGER NOT NULL
  );
  -- The photos of each open batch, and the content each was sent as. A photo here is never sent again.
  CREATE TABLE IF NOT EXISTS caption_batch_photos (
    photo_id INTEGER PRIMARY KEY,
    seq INTEGER NOT NULL,
    content_hash TEXT
  );
  CREATE INDEX IF NOT EXISTS caption_batch_photos_seq ON caption_batch_photos (seq);
  -- Spend by UTC day: photos sent (what the daily cap counts), and the tokens of the results that came back.
  CREATE TABLE IF NOT EXISTS caption_usage (
    day TEXT PRIMARY KEY,
    submitted INTEGER NOT NULL DEFAULT 0,
    messages INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS photos_caption_todo ON photos (caption_after, id)
    WHERE caption_state = 'pending' AND thumb_state = 'done' AND kind = 'photo' AND deleted_at IS NULL;
  -- Text search: the caption, the tags (stored as JSON; its punctuation separates words) and the whole path, so the
  -- folder names and the file name are searchable. Its rowid is the photo's id. Triggers keep it in step with every
  -- insert, change and delete of a photo, whoever makes it (the sync, the caption stage, a purge).
  CREATE VIRTUAL TABLE IF NOT EXISTS photo_text USING fts5(caption, tags, path, tokenize = 'unicode61 remove_diacritics 2');
  CREATE TRIGGER IF NOT EXISTS photo_text_insert AFTER INSERT ON photos BEGIN
    INSERT INTO photo_text (rowid, caption, tags, path) VALUES (new.id, COALESCE(new.caption, ''), COALESCE(new.tags, ''), new.path_display);
  END;
  CREATE TRIGGER IF NOT EXISTS photo_text_update AFTER UPDATE OF path_display, caption, tags ON photos
  WHEN old.path_display IS NOT new.path_display OR old.caption IS NOT new.caption OR old.tags IS NOT new.tags BEGIN
    DELETE FROM photo_text WHERE rowid = old.id;
    INSERT INTO photo_text (rowid, caption, tags, path) VALUES (new.id, COALESCE(new.caption, ''), COALESCE(new.tags, ''), new.path_display);
  END;
  CREATE TRIGGER IF NOT EXISTS photo_text_delete AFTER DELETE ON photos BEGIN
    DELETE FROM photo_text WHERE rowid = old.id;
  END;
  -- The tags of each photo, and the source of truth for them (photos.tags is only their cache, see refreshTags). 'model'
  -- tags are what the caption stage said; 'user' tags are a person's, and 'app' is NO_THUMBNAIL's. A row with removed = 1 is a person's removal of
  -- a tag, remembered so that a new caption does not bring it back. The partial index is what the exact filter and the
  -- tag counts read.
  CREATE TABLE IF NOT EXISTS photo_tags (
    photo_id INTEGER NOT NULL,
    tag TEXT NOT NULL,
    source TEXT NOT NULL,
    removed INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (photo_id, tag)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS photo_tags_tag ON photo_tags (tag, photo_id) WHERE removed = 0;
  CREATE TRIGGER IF NOT EXISTS photo_tags_delete AFTER DELETE ON photos BEGIN
    DELETE FROM photo_tags WHERE photo_id = old.id;
  END;
  -- NO_THUMBNAIL goes on when the last stage that could make a photo's thumbnail fails for good, and comes off when there
  -- is a thumbnail or the file has new content. A retry leaves it on, so the photo does not come and go in the lists.
  CREATE TRIGGER IF NOT EXISTS photo_no_thumbnail_on AFTER UPDATE OF thumb_state, render_state, video_state ON photos
  WHEN ${thumbnailFailed("new.")} BEGIN
    INSERT INTO photo_tags (photo_id, tag, source) SELECT new.id, '${NO_THUMBNAIL}', 'app'
      WHERE NOT EXISTS (SELECT 1 FROM photo_tags WHERE photo_id = new.id AND tag = '${NO_THUMBNAIL}');
  END;
  CREATE TRIGGER IF NOT EXISTS photo_no_thumbnail_off AFTER UPDATE OF thumb_state, content_hash, rev ON photos
  WHEN new.thumb_state = 'done' OR COALESCE(new.content_hash, new.rev) IS NOT COALESCE(old.content_hash, old.rev) BEGIN
    DELETE FROM photo_tags WHERE photo_id = new.id AND tag = '${NO_THUMBNAIL}';
  END;
`;

const SYSTEM = `You write captions for a family photo library's search. Look at the photo and describe only what is visibly in it, in one or two plain sentences: the setting, what people and animals are doing, notable objects, and any text you can read on signs, shirts or packaging. Never guess or state anyone's name. Also give 5 to 15 lowercase tags: short nouns and phrases someone might type to find this photo, such as "beach", "birthday cake" or "golden retriever".`;

const OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    caption: { type: "string", description: "One or two plain sentences describing what is visible." },
    tags: { type: "array", items: { type: "string" }, description: "5 to 15 lowercase search tags." },
  },
  required: ["caption", "tags"],
  additionalProperties: false,
};

const ELIGIBLE = "caption_state = 'pending' AND thumb_state = 'done' AND kind = 'photo' AND deleted_at IS NULL AND trashed_at IS NULL";
const NOT_SENT = "id NOT IN (SELECT photo_id FROM caption_batch_photos)";

type Row = Record<string, SqlStorageValue>;
type Member = { photoId: number; contentHash: string | null };
type Parsed = { caption: string; tags: string[] } | { error: string; permanent: boolean };

const day = (t: number) => new Date(t).toISOString().slice(0, 10);
const nextMidnight = (t: number) => Date.parse(day(t)) + 86_400_000;

// What a finished request holds. A refusal or a cut-off answer is not a caption.
export function parseCaption(message: Anthropic.Messages.Message): Parsed {
  switch (message.stop_reason) {
    case "end_turn":
      break;
    case "refusal":
      return { error: `the model declined${message.stop_details?.category ? ` (${message.stop_details.category})` : ""}`, permanent: true };
    case "max_tokens":
      return { error: "the answer was cut off at max_tokens", permanent: false };
    default:
      return { error: `unexpected stop_reason ${String(message.stop_reason)}`, permanent: false };
  }
  // The answer is the text block; a thinking block may come before it.
  const text = message.content.find((b): b is Anthropic.Messages.TextBlock => b.type === "text")?.text;
  let data: unknown;
  try {
    data = JSON.parse(text ?? "");
  } catch {
    return { error: "the answer was not JSON", permanent: false };
  }
  const o = data as { caption?: unknown; tags?: unknown } | null;
  const caption = typeof o?.caption === "string" ? o.caption.replace(/\s+/g, " ").trim().slice(0, 600) : "";
  if (!caption || !Array.isArray(o?.tags)) return { error: "the answer had no caption", permanent: false };
  const tags = [...new Set(o.tags.filter((t): t is string => typeof t === "string").map(cleanTag).filter(Boolean))].slice(0, 15);
  return { caption, tags };
}

// The same test as hiddenTag, for SQL on photo_tags (`tag` unqualified, or the alias before it).
export const hiddenTagSql = (column = "tag") => `instr(${column}, '_') > 0`;

// Writes photos.tags, the cache that the text index and the readers of a photo use, from the photo_tags rows: the JSON
// list of the visible tags (not removed, not hidden), NULL when there are none. Every change to a photo's tags ends here.
export function refreshTags(db: Db, ids: number[]): void {
  db.rows(
    `UPDATE photos SET tags = (
       SELECT NULLIF(json_group_array(tag), '[]') FROM (SELECT tag FROM photo_tags WHERE photo_id = photos.id AND removed = 0 AND NOT (${hiddenTagSql()}) ORDER BY tag)
     ) WHERE id IN (SELECT value FROM json_each(?))`,
    JSON.stringify(ids),
  );
}

const MAX_QUERY = 200;
const MAX_WORDS = 12;

// The columns of `photo_text` a search may be limited to. Names come from here, never from a request.
export const TEXT_COLUMNS = ["caption", "tags", "path"] as const;

// What a person typed, as a full-text query that cannot be anything else: each word is one quoted phrase (a quote
// inside it is doubled, so no operator, column filter or NEAR is ever read), all of them ANDed, and the last may be
// a prefix ("beac" finds "beach"). With `column` the words are looked for in that column only. Null when there is
// no word to look for.
export function ftsQuery(q: string, column?: string): string | null {
  if (q.length > MAX_QUERY) throw new Error(`invalid q: at most ${MAX_QUERY} characters`);
  const words = q.replace(/[\u0000-\u001f]/g, " ").split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).slice(0, MAX_WORDS);
  if (!words.length) return null;
  const all = words.map((w, i) => `"${w.slice(0, 64).replaceAll('"', '""')}"${i === words.length - 1 ? "*" : ""}`).join(" ");
  if (column === undefined) return all;
  if (!(TEXT_COLUMNS as readonly string[]).includes(column)) throw new Error("invalid in");
  return `${column} : (${all})`;
}

export class Captions {
  constructor(
    private db: Db,
    private bucket: R2Bucket,
    private apiKey: () => string | undefined,
    private now: () => number = Date.now,
  ) {}

  enabled(): boolean {
    return !!this.apiKey();
  }

  private num(key: string): number {
    return Number(this.db.getState(key)) || 0;
  }

  perDay(): number {
    const v = this.db.getState("caption_cap");
    return v === null ? CAP_DEFAULT : Number(v);
  }

  private submittedToday(t: number): number {
    return (this.db.rows("SELECT submitted FROM caption_usage WHERE day = ?", day(t))[0]?.submitted as number | undefined) ?? 0;
  }

  private openBatches(): number {
    return this.db.rows("SELECT COUNT(*) AS n FROM caption_batches WHERE batch_id IS NOT NULL")[0].n as number;
  }

  // How many photos the next batch may hold, and how many are ready for it (counted only up to that).
  private limit(t: number): number {
    const override = this.num("caption_batch_max") || BATCH_MAX;
    return Math.max(0, Math.min(override, BATCH_MAX, this.perDay() - this.submittedToday(t)));
  }

  private ready(t: number, limit: number): number {
    return this.db.rows(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM photos WHERE ${ELIGIBLE} AND caption_after <= ? AND ${NOT_SENT} LIMIT ?)`, t, limit)[0].n as number;
  }

  // ---- the stage: looks at open batches, then sends a new one if one is due ----
  async step(): Promise<void> {
    if (!this.enabled()) return;
    const t = this.now();
    if (this.num("caption_next_at") > t) return;
    this.releaseUnsent();
    const client = new Anthropic({
      apiKey: this.apiKey(), fetch: boundedFetch, maxRetries: llm.maxRetries, timeout: llm.timeout,
    });
    try {
      await this.poll(client, t);
      await this.submit(client, t);
      this.db.setState("caption_error", null);
      this.db.setState("caption_failures", null);
      this.db.setState("caption_next_at", null);
    } catch (e) {
      this.backOff(e, t);
    }
  }

  // The alarm should run at this time for the caption stage; null when it has nothing to wait for.
  nextAt(): number | null {
    if (!this.enabled()) return null;
    const t = this.now();
    let at: number | null = null;
    const soon = (x: number) => void (at = at === null ? x : Math.min(at, x));
    if (this.openBatches() > 0) soon(this.num("caption_poll_at") || t);
    if (this.openBatches() < MAX_OPEN_BATCHES) {
      const limit = this.limit(t);
      if (limit === 0) {
        if (this.db.rows(`SELECT 1 FROM photos WHERE ${ELIGIBLE} AND ${NOT_SENT} LIMIT 1`).length) soon(nextMidnight(t));
      } else {
        const ready = this.ready(t, limit);
        if (ready >= limit || (ready > 0 && this.num("caption_batch_max"))) soon(t);
        else if (ready > 0) soon(this.num("caption_first_at") ? this.num("caption_first_at") + MAX_WAIT : t); // unset: the step records it
        const later = this.db.rows(`SELECT MIN(caption_after) AS at FROM photos WHERE ${ELIGIBLE} AND caption_after > ? AND ${NOT_SENT}`, t)[0].at as number | null;
        if (later !== null) soon(later);
      }
    }
    return at === null ? null : Math.max(at, this.num("caption_next_at"));
  }

  // A request that died with the object may or may not have made a batch: its photos go back to the queue, and are
  // given back to the day they were counted in.
  private releaseUnsent(): void {
    this.db.tx(() => {
      for (const b of this.db.rows("SELECT seq, submitted_at FROM caption_batches WHERE batch_id IS NULL")) {
        const n = this.db.rows("SELECT COUNT(*) AS n FROM caption_batch_photos WHERE seq = ?", b.seq as number)[0].n as number;
        this.db.rows("UPDATE caption_usage SET submitted = MAX(0, submitted - ?) WHERE day = ?", n, day(b.submitted_at as number));
      }
      this.db.rows("DELETE FROM caption_batch_photos WHERE seq IN (SELECT seq FROM caption_batches WHERE batch_id IS NULL)");
      this.db.rows("DELETE FROM caption_batches WHERE batch_id IS NULL");
    });
  }

  // ---- looking at open batches ----
  private async poll(client: Anthropic, t: number): Promise<void> {
    const open = this.db.rows("SELECT seq, batch_id, submitted_at FROM caption_batches WHERE batch_id IS NOT NULL ORDER BY seq");
    if (!open.length) return;
    if (this.num("caption_poll_at") > t) return;
    let waiting = false;
    for (const b of open) {
      try {
        const ended = (await client.messages.batches.retrieve(b.batch_id as string)).processing_status === "ended";
        if (ended) await this.applyResults(client, b);
        else if (t - (b.submitted_at as number) > GIVE_UP_AFTER) this.finishBatch(b.seq as number, "the batch did not end within its day");
        else waiting = true;
      } catch (e) {
        // Results are kept 29 days; a batch that is gone is not coming back.
        if (!(e instanceof Anthropic.NotFoundError)) throw e;
        this.finishBatch(b.seq as number, "the batch is gone from Anthropic");
      }
    }
    this.db.setState("caption_poll_at", waiting ? t + POLL_EVERY : null);
  }

  // Results come in any order, keyed by custom_id (the photo's id), and are applied one by one as they stream, so a
  // stream cut short loses nothing: what was applied is no longer in the batch, and the rest is read again next time.
  private async applyResults(client: Anthropic, b: Row): Promise<void> {
    const seq = b.seq as number;
    const members = new Map(
      this.db.rows("SELECT photo_id, content_hash FROM caption_batch_photos WHERE seq = ?", seq).map((r) => [String(r.photo_id), { photoId: r.photo_id as number, contentHash: r.content_hash as string | null }]),
    );
    const today = day(this.now());
    for await (const item of await client.messages.batches.results(b.batch_id as string)) {
      const m = members.get(item.custom_id);
      if (!m) continue;
      members.delete(item.custom_id);
      this.db.tx(() => this.applyItem(m, seq, item, today));
    }
    this.finishBatch(seq, "the batch ended without a result for this photo", [...members.values()]);
  }

  // Whatever is still in the batch is failed (or, for a batch that vanished, tried again), and the batch is closed.
  private finishBatch(seq: number, why: string, left?: Member[]): void {
    this.db.tx(() => {
      for (const m of left ?? this.db.rows("SELECT photo_id, content_hash FROM caption_batch_photos WHERE seq = ?", seq).map((r) => ({ photoId: r.photo_id as number, contentHash: r.content_hash as string | null }))) {
        this.fail(m, why, false);
      }
      this.db.rows("DELETE FROM caption_batch_photos WHERE seq = ?", seq);
      this.db.rows("DELETE FROM caption_batches WHERE seq = ?", seq);
    });
  }

  private applyItem(m: Member, seq: number, item: Anthropic.Messages.MessageBatchIndividualResponse, today: string): void {
    this.db.rows("DELETE FROM caption_batch_photos WHERE photo_id = ? AND seq = ?", m.photoId, seq);
    const r = item.result;
    switch (r.type) {
      case "succeeded": {
        // Tokens are counted for every answer that was billed, a refusal or a cut-off one too.
        const u = r.message.usage;
        this.db.rows(
          `INSERT INTO caption_usage (day, messages, input_tokens, output_tokens) VALUES (?, 1, ?, ?)
           ON CONFLICT (day) DO UPDATE SET messages = messages + 1, input_tokens = input_tokens + excluded.input_tokens, output_tokens = output_tokens + excluded.output_tokens`,
          today, u.input_tokens, u.output_tokens,
        );
        const out = parseCaption(r.message);
        if ("error" in out) this.fail(m, out.error, out.permanent);
        else this.store(m, out.caption, out.tags);
        return;
      }
      case "errored": {
        // A request Anthropic judged invalid will be again; anything else is theirs, and worth another try.
        const e = r.error.error;
        this.fail(m, `${e.type}: ${e.message}`, e.type === "invalid_request_error");
        return;
      }
      default:
        // Expired or canceled before it was processed (not billed): nothing is wrong with the photo, send it again.
        this.db.rows(
          "UPDATE photos SET caption_after = 0 WHERE id = ? AND content_hash IS ? AND caption_state = 'pending'", m.photoId, m.contentHash,
        );
    }
  }

  // The result applies only to the content that was sent: a photo that changed meanwhile is already pending again.
  // The model's tags replace its earlier ones; a person's tags and removals are not touched, and a tag a person removed
  // stays removed.
  private store(m: Member, caption: string, tags: string[]): void {
    this.db.tx(() => {
      const done = this.db.rows(
        `UPDATE photos SET caption = ?, caption_state = 'done', caption_model = ?, caption_error = NULL, caption_tries = 0, caption_after = 0
         WHERE id = ? AND content_hash IS ? AND caption_state = 'pending' RETURNING id`,
        caption, CAPTION_MODEL, m.photoId, m.contentHash,
      );
      if (!done.length) return;
      const list = JSON.stringify(tags);
      this.db.rows("DELETE FROM photo_tags WHERE photo_id = ? AND source = 'model' AND removed = 0 AND tag NOT IN (SELECT value FROM json_each(?))", m.photoId, list);
      this.db.rows("INSERT OR IGNORE INTO photo_tags (photo_id, tag, source) SELECT ?, value, 'model' FROM json_each(?)", m.photoId, list);
      refreshTags(this.db, [m.photoId]);
    });
  }

  // A failed try: it waits 1, 5, 25 and 125 minutes, and the fifth failure (or a permanent one) leaves the photo failed
  // until someone retries it from the status screen.
  private fail(m: Member, error: string, permanent: boolean): void {
    const r = this.db.rows("SELECT caption_tries AS tries FROM photos WHERE id = ? AND content_hash IS ? AND caption_state = 'pending'", m.photoId, m.contentHash)[0];
    if (!r) return;
    const tries = (r.tries as number) + 1;
    const text = error.slice(0, SCHEMA_ERROR_MAX);
    if (permanent || tries >= MAX_TRIES) {
      this.db.rows("UPDATE photos SET caption_state = 'failed', caption_error = ?, caption_tries = ?, caption_after = 0 WHERE id = ?", text, tries, m.photoId);
    } else {
      this.db.rows("UPDATE photos SET caption_error = ?, caption_tries = ?, caption_after = ? WHERE id = ?", text, tries, this.now() + waitAfter(tries), m.photoId);
    }
  }

  // ---- sending a batch ----
  private async submit(client: Anthropic, t: number): Promise<void> {
    if (this.openBatches() >= MAX_OPEN_BATCHES) return;
    const limit = this.limit(t);
    if (limit === 0) return; // the daily cap, or paused
    const rows = this.db.rows(
      `SELECT id, dropbox_id, content_hash, rev FROM photos WHERE ${ELIGIBLE} AND caption_after <= ? AND ${NOT_SENT} ORDER BY caption_after, id LIMIT ?`, t, limit,
    );
    if (!rows.length) {
      this.db.setState("caption_first_at", null);
      return;
    }
    const first = this.num("caption_first_at") || t;
    this.db.setState("caption_first_at", first);
    // A batch cut down after Anthropic refused a bigger one goes at once; otherwise a short one waits for MAX_WAIT.
    if (!this.num("caption_batch_max") && rows.length < limit && t - first < MAX_WAIT) return;

    const requests: Anthropic.Messages.BatchCreateParams.Request[] = [];
    const sent: Member[] = [];
    let bytes = 0;
    for (const r of rows) {
      if (bytes >= BATCH_MAX_BYTES) break;
      const m = { photoId: r.id as number, contentHash: (r.content_hash as string | null) ?? null };
      const object = await this.bucket.get(`thumbs/${r.dropbox_id}/sm.jpg`);
      if (!object || object.customMetadata?.version !== thumbVersion(r.content_hash, r.rev)) {
        await object?.body.cancel();
        this.fail(m, "the 640 px thumbnail is not in storage", false);
        continue;
      }
      const data = toBase64(await object.arrayBuffer());
      bytes += data.length;
      sent.push(m);
      requests.push({
        custom_id: String(m.photoId),
        params: {
          model: CAPTION_MODEL,
          max_tokens: MAX_TOKENS,
          system: SYSTEM,
          // Thinking is on by default on this model; the caption needs none of the depth.
          output_config: { effort: "low", format: { type: "json_schema", schema: OUTPUT_SCHEMA } },
          messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data } }, { type: "text", text: "Caption this photo." }] }],
        },
      });
    }
    if (!requests.length) return;

    // The photos are recorded as sent before the request is made, so nothing can send them twice.
    const seq = this.db.tx(() => {
      this.db.rows("INSERT INTO caption_batches (batch_id, submitted_at) VALUES (NULL, ?)", t);
      const s = this.db.rows("SELECT MAX(seq) AS seq FROM caption_batches")[0].seq as number;
      for (const m of sent) this.db.rows("INSERT INTO caption_batch_photos (photo_id, seq, content_hash) VALUES (?, ?, ?)", m.photoId, s, m.contentHash);
      this.db.rows(
        "INSERT INTO caption_usage (day, submitted) VALUES (?, ?) ON CONFLICT (day) DO UPDATE SET submitted = submitted + excluded.submitted", day(t), sent.length,
      );
      return s;
    });
    try {
      const batch = await client.messages.batches.create({ requests });
      this.db.tx(() => {
        this.db.rows("UPDATE caption_batches SET batch_id = ? WHERE seq = ?", batch.id, seq);
        this.db.setState("caption_poll_at", t + POLL_EVERY);
        // Back to full size by doubling, after a refusal made it smaller.
        const cut = this.num("caption_batch_max");
        this.db.setState("caption_batch_max", cut && cut * 2 < BATCH_MAX ? cut * 2 : null);
        this.db.setState("caption_first_at", null);
      });
    } catch (e) {
      this.db.tx(() => {
        this.db.rows("DELETE FROM caption_batch_photos WHERE seq = ?", seq);
        this.db.rows("DELETE FROM caption_batches WHERE seq = ?", seq);
        this.db.rows("UPDATE caption_usage SET submitted = MAX(0, submitted - ?) WHERE day = ?", sent.length, day(t));
      });
      // A request Anthropic will not take as it is (a bad image, a body too big) is halved until the bad photo stands
      // alone; then that photo is failed. The others are not held up by it, and nothing here is a retry storm.
      if (e instanceof Anthropic.BadRequestError || e instanceof Anthropic.ContentTooLargeError || e instanceof Anthropic.UnprocessableEntityError) {
        if (sent.length > 1) this.db.setState("caption_batch_max", Math.ceil(sent.length / 2));
        else this.fail(sent[0], `${e.status}: ${e.message}`, false);
        return;
      }
      throw e;
    }
  }

  // An API failure: say so on the status screen and stay away for longer each time. The photos are not blamed.
  private backOff(e: unknown, t: number): void {
    console.error(e);
    const failures = this.num("caption_failures") + 1;
    let wait = Math.min(60_000 * 2 ** (failures - 1), BACKOFF_MAX);
    let message: string;
    // The most specific classes first: they are all APIErrors.
    if (e instanceof Anthropic.RateLimitError) {
      const seconds = Number(e.headers?.get("retry-after"));
      if (seconds > 0) wait = Math.max(wait, seconds * 1000);
      message = "Anthropic is rate limiting the key (429)";
    } else if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError || e instanceof Anthropic.PaymentRequiredError) {
      wait = BACKOFF_MAX;
      message = `Anthropic refused the key or the account (${e.status}): ${e.message}`;
    } else if (e instanceof Anthropic.APIConnectionError) {
      message = "could not reach Anthropic";
    } else if (e instanceof Anthropic.APIError) {
      message = `Anthropic answered ${e.status}: ${e.message}`;
    } else {
      message = e instanceof Error ? e.message : String(e);
    }
    this.db.setState("caption_failures", failures);
    this.db.setState("caption_next_at", t + wait);
    this.db.setState("caption_error", message.slice(0, SCHEMA_ERROR_MAX));
  }

  // ---- settings and reading ----
  setCap(perDay: unknown): number {
    if (typeof perDay !== "number" || !Number.isInteger(perDay) || perDay < 0 || perDay > CAP_MAX) throw new Error(`invalid perDay: a whole number from 0 to ${CAP_MAX}`);
    this.db.setState("caption_cap", perDay);
    return perDay;
  }

  status(): CaptionStatus {
    const t = this.now();
    const counts: Partial<Record<WorkState, number>> = {};
    for (const r of this.db.rows("SELECT caption_state, COUNT(*) AS n FROM photos WHERE deleted_at IS NULL AND trashed_at IS NULL AND kind = 'photo' GROUP BY 1")) counts[r.caption_state as WorkState] = r.n as number;
    const u = this.db.rows("SELECT COALESCE(SUM(messages), 0) AS m, COALESCE(SUM(input_tokens), 0) AS i, COALESCE(SUM(output_tokens), 0) AS o FROM caption_usage")[0];
    const [messages, input, output] = [u.m as number, u.i as number, u.o as number];
    const perDay = this.perDay();
    const today = this.submittedToday(t);
    return {
      enabled: this.enabled(),
      counts,
      queued: this.db.rows(`SELECT COUNT(*) AS n FROM photos WHERE ${ELIGIBLE} AND caption_after <= ? AND ${NOT_SENT}`, t)[0].n as number,
      waiting: this.db.rows(`SELECT COUNT(*) AS n FROM photos WHERE ${ELIGIBLE} AND caption_after > ? AND ${NOT_SENT}`, t)[0].n as number,
      inBatch: this.db.rows("SELECT COUNT(*) AS n FROM caption_batch_photos")[0].n as number,
      batches: this.openBatches(),
      messages,
      inputTokens: input,
      outputTokens: output,
      avgInputTokens: messages ? input / messages : null,
      avgOutputTokens: messages ? output / messages : null,
      costUsd: ((input * INPUT_USD_PER_MTOK + output * OUTPUT_USD_PER_MTOK) / 1e6) * BATCH_DISCOUNT,
      perDay,
      today,
      capReached: today >= perDay,
      error: this.db.getState("caption_error"),
    };
  }
}
