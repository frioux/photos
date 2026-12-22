import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { PhotoDetail, PhotosResponse, SmartTag, SmartTagsResponse } from "../src/shared/types";
import { fit, probability, SMART_QUIET, SUGGESTIONS_MAX } from "../src/worker/smart";
import { toBase64 } from "../src/worker/faces";
import { Library } from "../src/worker/library";
import { alarmAt, call, file, inLibrary, J, libraryRows, libraryStub, reset, signIn, workerEnv } from "./helpers";
import { ok, seed, smartTag } from "./runner-helpers";

let ed: { cookie: string; id: string };
// The smart tag most tests teach.
let tag: number;
beforeEach(async () => {
  await reset();
  await inLibrary((l) => void (smartOf(l).scanUnit = 2000));
  ed = await signIn("Ed", "editor");
  tag = await smartTag(ed.cookie);
});

const MODEL = "siglip2_base@test";
const smartOf = (l: Library) => (l as unknown as { smart: { scanUnit: number; step(): void; embedded(id: number): boolean } }).smart;

// A unit vector mostly along `axis`, with `lean` of it along `towards` and a little of its own that `n` picks.
function vector(axis: number, n = 0, lean = 0, towards = 0): Float32Array {
  const v = new Float32Array(768);
  v[axis] += 1;
  v[towards] += lean;
  v[10 + (n % 7)] += 0.2;
  const length = Math.hypot(...v);
  return v.map((x) => x / length);
}
const CLUTTER = 0;
const ORDINARY = 1;

async function embed(id: number, v: Float32Array, model = MODEL): Promise<void> {
  await inLibrary((_l, ctx) => {
    ctx.storage.sql.exec("INSERT OR REPLACE INTO photo_embeddings (photo_id, model, embedding) VALUES (?, ?, ?)", id, model, v.buffer as ArrayBuffer);
    ctx.storage.sql.exec("UPDATE photos SET embed_state = 'done' WHERE id = ?", id);
  });
}
async function photo(name: string, v: Float32Array, o: Parameters<typeof seed>[1] = {}): Promise<number> {
  const id = await seed(name, o);
  await embed(id, v);
  return id;
}
async function photos(prefix: string, count: number, make: (n: number) => Float32Array): Promise<number[]> {
  const ids: number[] = [];
  for (let n = 0; n < count; n++) ids.push(await photo(`${prefix}${n}`, make(n)));
  return ids;
}

const mark = (ids: number[], to: "yes" | "no" | null, smart = tag) => call("POST", `/api/smart/${smart}/marks`, { ids, mark: to }, ed.cookie);
const tags = async () => ((await J(await call("GET", "/api/smart", undefined, ed.cookie))) as SmartTagsResponse).smart;
const status = async (smart = tag): Promise<SmartTag> => (await tags()).find((t) => t.id === smart)!;
const list = async (query = "", smart = tag) => (await J(await call("GET", `/api/photos?smart=${smart}:suggested${query}`, undefined, ed.cookie))) as PhotosResponse;
const listed = async (query = "", smart = tag) => (await list(query, smart)).photos.map((p) => p.id);
const found = async (query: string) => ((await J(await call("GET", `/api/photos?${query}`, undefined, ed.cookie))) as PhotosResponse).photos.map((p) => p.id).sort((a, b) => a - b);
const detail = async (id: number) => (await J(await call("GET", `/api/photos/${id}`, undefined, ed.cookie))) as PhotoDetail;
const state = async (key: string) => (await libraryRows<{ value: string }>("SELECT value FROM sync_state WHERE key = ?", key))[0]?.value ?? null;
const scores = async (smart = tag) => (await libraryRows<{ photo_id: number }>("SELECT photo_id FROM smart_scores WHERE smart_id = ? ORDER BY photo_id", smart)).map((r) => r.photo_id);
const scoreOf = async (id: number, smart = tag) => (await detail(id)).smart.find((t) => t.id === smart)?.score ?? null;
const due = () => libraryRows("UPDATE smart_tags SET stale_at = 0 WHERE stale_at IS NOT NULL");
const stale = async (smart = tag) => (await libraryRows<{ stale_at: number | null }>("SELECT stale_at FROM smart_tags WHERE id = ?", smart))[0].stale_at;
const step = () => inLibrary((l) => l.alarm());
// One step of the classifiers alone, with no alarm to carry on by itself.
const one = () => inLibrary((l) => smartOf(l).step());
// Lets the quiet period be over and runs the alarm until the models are trained and every photo scored.
async function train(): Promise<void> {
  await due();
  do await step();
  while ((await libraryRows("SELECT 1 FROM smart_tags WHERE stale_at = 0")).length || (await state("smart_scan")) !== null);
}

// Many photos of one kind, made at once.
async function bulk(prefix: string, count: number, make: (n: number) => Float32Array): Promise<number[]> {
  return inLibrary((_l, ctx) => Array.from({ length: count }, (_, n) => {
    const id = ctx.storage.sql.exec(
      "INSERT INTO photos (dropbox_id, path_lower, path_display, rev, size, server_modified, kind, thumb_state, embed_state) VALUES (?, ?, ?, 'r', 1, '2018-01-01T00:00:00Z', 'photo', 'done', 'done') RETURNING id",
      `id:${prefix}${n}`, `/${prefix}/${n}.jpg`, `/${prefix}/${n}.jpg`,
    ).one().id as number;
    ctx.storage.sql.exec("INSERT INTO photo_embeddings (photo_id, model, embedding) VALUES (?, ?, ?)", id, MODEL, make(n).buffer as ArrayBuffer);
    return id;
  }));
}

// Six photos marked as clutter, three hundred ordinary ones (the sample takes that many), and three unmarked of clutter.
async function library() {
  const marked = await photos("yes", 6, (n) => vector(CLUTTER, n));
  const ordinary = await bulk("ordinary", 300, (n) => vector(ORDINARY, n));
  // Likelier and less likely: the more of the ordinary in them, the lower.
  const likely = [
    await photo("likely0", vector(CLUTTER, 100), { takenAt: "2019-01-01T00:00:00Z" }),
    await photo("likely1", vector(CLUTTER, 101, 0.4, ORDINARY), { takenAt: "2021-01-01T00:00:00Z" }),
    await photo("likely2", vector(CLUTTER, 102, 0.6, ORDINARY), { takenAt: "2020-01-01T00:00:00Z" }),
  ];
  await mark(marked, "yes");
  return { marked, ordinary, likely };
}

describe("the classifier's arithmetic", () => {
  const many = (axis: number, count: number, from = 0) => Array.from({ length: count }, (_, n) => vector(axis, n + from));

  it("separates what it was shown", () => {
    const m = fit(many(CLUTTER, 8), [], many(ORDINARY, 100, 8));
    for (const v of many(CLUTTER, 5, 300)) expect(probability(m, v)).toBeGreaterThan(0.9);
    for (const v of many(ORDINARY, 5, 400)) expect(probability(m, v)).toBeLessThan(0.1);
  });

  it("gives the same model for the same input", () => {
    const make = () => fit(many(CLUTTER, 6), many(2, 2), many(ORDINARY, 40));
    expect(make()).toEqual(make());
  });

  it("lets a few marked not overrule the background on their lookalikes", () => {
    // Lookalikes are clutter leaning a way of their own; the background has some of them too.
    const alike = (n: number) => vector(CLUTTER, n, 0.7, 3);
    const background = [...many(ORDINARY, 200), ...Array.from({ length: 4 }, (_, n) => alike(n + 500))];
    const yes = many(CLUTTER, 20);
    const before = fit(yes, [], background);
    const after = fit(yes, [alike(600), alike(601), alike(602)], background);
    expect(probability(before, alike(650))).toBeGreaterThan(0.5);
    expect(probability(after, alike(650))).toBeLessThan(0.5);
    expect(probability(after, vector(CLUTTER, 651))).toBeGreaterThan(0.8);
  });
});

describe("the classifier in the Library", () => {
  it("has no model under five examples, and says how many more it needs", async () => {
    const ids = await photos("yes", 4, (n) => vector(CLUTTER, n));
    await photos("ordinary", 25, (n) => vector(ORDINARY, n + 20));
    expect(await status()).toMatchObject({ needed: 5, model: null, work: null });
    await mark(ids, "yes");
    expect(await status()).toMatchObject({ yes: 4, needed: 1, model: null, work: null });
    await train();
    expect(await status()).toMatchObject({ needed: 1, model: null, suggested: 0 });
    expect(await listed()).toEqual([]);
  });

  it("trains from the alarm once the marks have been left alone", async () => {
    await library();
    expect(await status()).toMatchObject({ needed: 0, model: null, work: { state: "training" } });
    expect(await alarmAt()).not.toBeNull();
    // Still within the quiet period.
    await step();
    expect((await status()).model).toBeNull();
    expect((await stale())! + SMART_QUIET).toBeGreaterThan(Date.now());
    await due();
    expect(await runDurableObjectAlarm(libraryStub())).toBe(true);
    for (let i = 0; i < 100 && (await state("smart_scan")) !== null; i++) await new Promise((r) => setTimeout(r, 5));
    expect(await status()).toMatchObject({ model: { yes: 6, no: 0, background: 300, trainedAt: expect.any(Number) }, work: null });
  });

  it("suggests the likeliest first, whatever the dates, in pages", async () => {
    const { likely } = await library();
    await train();
    expect(await listed()).toEqual(likely);
    expect(await listed("&order=asc")).toEqual(likely);
    expect((await status()).suggested).toBe(3);
    const first = await list("&limit=2");
    expect(first.photos.map((p) => p.id)).toEqual(likely.slice(0, 2));
    const second = await list(`&limit=2&cursor=${encodeURIComponent(first.nextCursor!)}`);
    expect(second.photos.map((p) => p.id)).toEqual(likely.slice(2));
    expect(second.nextCursor).toBeNull();
    // Another filter narrows them, and the date bounds are still on the dates.
    expect(await listed("&from=2020-06-01")).toEqual([likely[1]]);
    const shown = [];
    for (const id of likely) shown.push((await scoreOf(id))!);
    expect(shown[0]).toBeGreaterThan(shown[1]);
    expect(shown[1]).toBeGreaterThan(shown[2]);
    expect(shown[2]).toBeGreaterThanOrEqual(0.5);
  });

  it("leaves out the marked, the binned, the deleted and the unlisted", async () => {
    const { marked, likely, ordinary } = await library();
    const more = await photos("more", 3, (n) => vector(CLUTTER, n + 200));
    const excluded = await photo("x", vector(CLUTTER, 210), { path: "/shots/x.jpg" });
    await train();
    expect((await listed()).sort((a, b) => a - b)).toEqual([...likely, ...more, excluded]);
    await mark([likely[0]], "no");
    await mark([likely[1]], "yes");
    await call("POST", "/api/photos/trash", { ids: [likely[2]] }, ed.cookie);
    await libraryRows("UPDATE photos SET deleted_at = '2020-01-01' WHERE id = ?", more[0]);
    await libraryRows("INSERT INTO photo_tags (photo_id, tag, source) VALUES (?, 'no_thumbnail', 'app')", more[1]);
    await inLibrary((l) => void l.setSearchExcludes(["/shots"]));
    expect(await listed()).toEqual([more[2]]);
    expect((await status()).suggested).toBe(1);
    for (const id of [marked[0], likely[0], likely[1], excluded, ordinary[0]]) expect(await scoreOf(id)).toBeNull();
    await train();
    expect((await scores()).filter((id) => [likely[0], likely[1], excluded, more[1]].includes(id))).toEqual([]);
  });

  it("learns from the examples kept of purged photos, and from those marked and deleted", async () => {
    const { marked, likely } = await library();
    await train();
    await libraryRows("DELETE FROM photos WHERE id IN (?, ?, ?)", marked[0], marked[1], marked[2]);
    expect(await stale()).not.toBeNull();
    await call("POST", "/api/photos/trash", { ids: [marked[3]] }, ed.cookie);
    await libraryRows("UPDATE photos SET deleted_at = '2020-01-01' WHERE id = ?", marked[4]);
    await train();
    expect(await status()).toMatchObject({ kept: 3, needed: 0, model: { yes: 6 } });
    expect(await listed()).toEqual(likely);
  });

  it("drops the model when too few marks are left", async () => {
    const { marked } = await library();
    await train();
    await mark(marked.slice(0, 2), null);
    await train();
    expect(await status()).toMatchObject({ needed: 1, model: null, suggested: 0 });
    expect(await scores()).toEqual([]);
  });

  it("scores a newly embedded photo at once", async () => {
    await library();
    await train();
    const id = await seed("new");
    const [item] = (await ok("Claim", { kinds: ["embed"], limit: 1 })).items;
    expect(item.photo_id).toBe(id);
    await ok("Finish", { kind: "embed", photo_id: id, attempt: item.attempt, version: item.version, model: MODEL, embedding: toBase64(vector(CLUTTER, 300).buffer as ArrayBuffer) });
    expect(await scoreOf(id)).toBeGreaterThan(0.5);
    expect(await listed()).toContain(id);
  });

  it("keeps the old suggestions until a rescan is done, and those made while it ran", async () => {
    const { likely } = await library();
    const late = await seed("late");
    await train();
    await inLibrary((l) => void (smartOf(l).scanUnit = 100));
    await mark([likely[0]], "yes");
    await due();
    await step(); // trains
    await step(); // the first hundred
    expect((await status()).work).toMatchObject({ state: "scoring", total: 309 });
    expect(await listed()).toEqual(likely.slice(1));
    // One whose id the rescan has passed.
    await libraryRows("UPDATE sync_state SET value = json_set(value, '$.after', ?) WHERE key = 'smart_scan'", late);
    await inLibrary((l, ctx) => {
      ctx.storage.sql.exec("INSERT INTO photo_embeddings (photo_id, model, embedding) VALUES (?, ?, ?)", late, MODEL, vector(CLUTTER, 301).buffer as ArrayBuffer);
      smartOf(l).embedded(late);
    });
    expect(await listed()).toContain(late);
    while ((await state("smart_scan")) !== null) await step();
    expect(await listed()).toContain(late);
  });

  it("forgets a score with the content it was of, and with the photo", async () => {
    const { likely } = await library();
    await inLibrary((l) => (l as unknown as { applyPage(p: unknown, gen: null): void }).applyPage({ entries: [file("new", "/new.jpg", "h1")], cursor: "c", has_more: false }, null));
    const [{ id }] = await libraryRows<{ id: number }>("SELECT id FROM photos WHERE dropbox_id = 'id:new'");
    await embed(id, vector(CLUTTER, 302));
    await train();
    expect(await scores()).toContain(id);
    await inLibrary((l) => (l as unknown as { applyPage(p: unknown, gen: null): void }).applyPage({ entries: [file("new", "/new.jpg", "h2")], cursor: "d", has_more: false }, null));
    expect(await scores()).not.toContain(id);
    await libraryRows("DELETE FROM photos WHERE id = ?", likely[0]);
    expect(await scores()).not.toContain(likely[0]);
  });

  it("only suggests: nothing marks a suggestion, or bins or deletes a photo for a mark or a score", async () => {
    const { marked, likely } = await library();
    await train();
    await mark([likely[1]], "no");
    await train();
    const before = await libraryRows("SELECT photo_id, tag, source, removed FROM photo_tags ORDER BY 1, 2");
    expect(before).toHaveLength(marked.length + 1);
    await mark([likely[1]], null);
    await train();
    await step();
    expect(await scoreOf(likely[0])).toBeGreaterThan(0.9);
    expect(await libraryRows("SELECT photo_id, tag, source, removed FROM photo_tags ORDER BY 1, 2")).toEqual(before.filter((r) => r.photo_id !== likely[1]));
    expect((await call("DELETE", `/api/smart/${tag}`, undefined, ed.cookie)).status).toBe(200);
    await step();
    expect(await libraryRows("SELECT id FROM photos WHERE trashed_at IS NOT NULL OR deleted_at IS NOT NULL")).toEqual([]);
    expect(await libraryRows("SELECT COUNT(*) AS n FROM photos")).toEqual([{ n: 309 }]);
  });

  it("is kept in an album's filter", async () => {
    const res = await call("POST", "/api/albums", { name: "A", filter: `tag=dog&smart=${tag}:suggested` }, ed.cookie);
    expect((await J(res)).filter).toBe(`tag=dog&smart=${tag}%3Asuggested`);
  });

  it("keeps only the likeliest, over more than one step", async () => {
    const { likely } = await library();
    await train();
    // More likely ones than are kept, and than one step scores, for the same model to go over.
    await bulk("m", SUGGESTIONS_MAX + 50, (n) => vector(CLUTTER, n, 0.1, ORDINARY));
    await libraryRows("INSERT INTO smart_scan (smart_id, best) VALUES (?, '[]')", tag);
    await libraryRows(`INSERT INTO sync_state (key, value) VALUES ('smart_scan', '{"after":0,"done":0,"total":0}')`);
    let steps = 0;
    for (; (await state("smart_scan")) !== null; steps++) await step();
    expect(steps).toBeGreaterThan(1);
    expect((await scores()).length).toBe(SUGGESTIONS_MAX);
    // The likelier ones stayed.
    expect(await scores()).toContain(likely[0]);
    // A new one that is likelier than the least of them takes its place.
    const id = await seed("new");
    await inLibrary((l, ctx) => {
      ctx.storage.sql.exec("INSERT INTO photo_embeddings (photo_id, model, embedding) VALUES (?, ?, ?)", id, MODEL, vector(CLUTTER, 0).buffer as ArrayBuffer);
      smartOf(l).embedded(id);
    });
    expect((await scores()).length).toBe(SUGGESTIONS_MAX);
    expect(await scores()).toContain(id);
  }, 60_000);

  it("reads the suggestions in order from their index", async () => {
    const plan = (await libraryRows<{ detail: string }>(
      "EXPLAIN QUERY PLAN SELECT photos.id FROM smart_scores s CROSS JOIN photos ON photos.id = s.photo_id WHERE s.smart_id = 1 AND photos.deleted_at IS NULL ORDER BY s.score DESC, s.photo_id DESC LIMIT 100",
    )).map((r) => r.detail).join("; ");
    expect(plan).toContain("smart_scores_rank");
    expect(plan).not.toContain("TEMP B-TREE");
  });

  it("samples through its index", async () => {
    const plan = await libraryRows<{ detail: string }>(
      "EXPLAIN QUERY PLAN SELECT id FROM photos WHERE embed_state = 'done' AND deleted_at IS NULL AND trashed_at IS NULL ORDER BY ((id * 2654435761) % 4294967296) LIMIT 300",
    );
    expect(plan.map((r) => r.detail).join("; ")).toContain("photos_sample");
    expect(plan.map((r) => r.detail).join("; ")).not.toContain("TEMP B-TREE");
  });
});

// A second smart tag, taught another kind of photo from the same library: six marked, and three more of the kind unmarked.
const DOG = 2;
async function dogs() {
  const smart = await smartTag(ed.cookie, "Dogs");
  const marked = await photos("dog", 6, (n) => vector(DOG, n));
  const likely = await photos("maybedog", 3, (n) => vector(DOG, n + 100, 0.2 * n, ORDINARY));
  await mark(marked, "yes", smart);
  return { smart, marked, likely };
}

describe("several smart tags", () => {
  it("each learns its own kind from the same embeddings, and leaves the others' marks, models and suggestions alone", async () => {
    const clutter = await library();
    const dog = await dogs();
    await train();
    expect(await listed()).toEqual(clutter.likely);
    expect(await listed("", dog.smart)).toEqual(dog.likely);
    expect(await status(dog.smart)).toMatchObject({ yes: 6, no: 0, needed: 0, suggested: 3, model: { yes: 6, no: 0 }, work: null });
    expect(await status()).toMatchObject({ yes: 6, no: 0, suggested: 3 });

    // One smart tag's marks train only it.
    const before = await libraryRows("SELECT version, trained_at FROM smart_models WHERE smart_id = ?", tag);
    await mark([dog.likely[0]], "no", dog.smart);
    expect(await stale()).toBeNull();
    expect(await stale(dog.smart)).not.toBeNull();
    await train();
    expect(await libraryRows("SELECT version, trained_at FROM smart_models WHERE smart_id = ?", tag)).toEqual(before);
    expect((await status(dog.smart)).model).toMatchObject({ yes: 6, no: 1 });
    expect(await listed()).toEqual(clutter.likely);
    expect(await listed("", dog.smart)).not.toContain(dog.likely[0]);
  });

  it("takes a photo marked yes for one and no for another", async () => {
    await library();
    const dog = await dogs();
    const [a, b] = [dog.likely[0], dog.likely[1]];
    await mark([a], "yes", dog.smart);
    await mark([a], "no");
    await train();
    expect((await detail(a)).smart).toEqual([{ id: tag, name: "Clutter", mark: "no", score: null }, { id: dog.smart, name: "Dogs", mark: "yes", score: null }]);
    expect((await detail(a)).tags).toEqual([]);
    // Suggested for one smart tag while marked for another.
    await mark([b], "no");
    await train();
    expect((await detail(b)).smart).toEqual([
      { id: tag, name: "Clutter", mark: "no", score: null },
      { id: dog.smart, name: "Dogs", mark: null, score: expect.any(Number) },
    ]);
    expect(await listed("", dog.smart)).toContain(b);
  });

  it("is rid of a deleted one entirely, and nothing of another", async () => {
    const clutter = await library();
    const dog = await dogs();
    await train();
    await libraryRows("DELETE FROM photos WHERE id IN (?, ?)", clutter.marked[0], dog.marked[0]);
    await train();
    const of = async (smart: number) => ({
      marks: (await libraryRows("SELECT photo_id, tag FROM photo_tags WHERE tag IN (?, ?) ORDER BY 1, 2", `smartyes_${smart}`, `smartno_${smart}`)).length,
      rows: await Promise.all(["smart_examples", "smart_models", "smart_scores", "smart_scan"].map(async (t) => (await libraryRows(`SELECT 1 FROM ${t} WHERE smart_id = ?`, smart)).length)),
    });
    const kept = await of(tag);
    expect(await of(dog.smart)).toEqual({ marks: 5, rows: [1, 1, 3, 0] });
    // While a pass that has it is under way.
    await mark([dog.likely[0]], "yes", dog.smart);
    await inLibrary((l) => void (smartOf(l).scanUnit = 100));
    await due();
    await one();
    expect((await of(dog.smart)).rows[3]).toBe(1);
    expect((await call("DELETE", `/api/smart/${dog.smart}`, undefined, ed.cookie)).status).toBe(200);
    expect(await of(dog.smart)).toEqual({ marks: 0, rows: [0, 0, 0, 0] });
    expect(await state("smart_scan")).toBeNull();
    expect(await of(tag)).toEqual(kept);
    expect((await tags()).map((t) => t.name)).toEqual(["Clutter"]);
    for (const view of ["yes", "no", "suggested"]) expect(await found(`smart=${dog.smart}:${view}`)).toEqual([]);
    expect((await detail(dog.likely[0])).smart).toEqual([]);
    expect(await libraryRows("SELECT id FROM photos WHERE id IN (?, ?)", dog.marked[1], dog.likely[0])).toHaveLength(2);
  });

  it("shares one rescan among the models that need it, and starts it again when another trains", async () => {
    const clutter = await library();
    const dog = await dogs();
    await inLibrary((l) => void (smartOf(l).scanUnit = 100));
    await due();
    await one(); // trains one
    await one(); // trains the other
    const scan = async () => JSON.parse((await state("smart_scan"))!) as { after: number; done: number; total: number };
    expect((await libraryRows("SELECT smart_id FROM smart_scan ORDER BY 1")).map((r) => r.smart_id)).toEqual([tag, dog.smart]);
    await one();
    expect((await scan()).done).toBe(100);
    for (const t of await tags()) expect(t.work).toEqual({ state: "scoring", done: 100, total: 318 });
    // A training that lands during the pass restarts it, with both still in it.
    // (All at once, so that the alarm the mark arms does not get in between.)
    await inLibrary(async (l, ctx) => {
      l.markSmart(dog.smart, [dog.likely[2]], "no");
      await ctx.storage.deleteAlarm();
      ctx.storage.sql.exec("UPDATE smart_tags SET stale_at = 0 WHERE stale_at IS NOT NULL");
      smartOf(l).step();
    });
    expect(await scan()).toMatchObject({ after: 0, done: 0 });
    expect(await libraryRows("SELECT best FROM smart_scan")).toEqual([{ best: "[]" }, { best: "[]" }]);
    // No set is seen until the pass ends, and then both are.
    let steps = 0;
    for (; (await state("smart_scan")) !== null; steps++) {
      expect(await scores()).toEqual([]);
      expect(await scores(dog.smart)).toEqual([]);
      await one();
    }
    expect(steps).toBe(4);
    expect(await listed()).toEqual(clutter.likely);
    expect(await listed("", dog.smart)).toEqual(dog.likely.slice(0, 2));
    // With one model changed, only it is scored again, and the other keeps its set meanwhile.
    await inLibrary(async (l, ctx) => {
      l.markSmart(dog.smart, [dog.likely[1]], "no");
      await ctx.storage.deleteAlarm();
      ctx.storage.sql.exec("UPDATE smart_tags SET stale_at = 0 WHERE stale_at IS NOT NULL");
      smartOf(l).step();
    });
    expect((await libraryRows("SELECT smart_id FROM smart_scan")).map((r) => r.smart_id)).toEqual([dog.smart]);
    expect(await status()).toMatchObject({ work: null, suggested: 3 });
    expect(await listed()).toEqual(clutter.likely);
  });

  it("lists what is marked yes, what is marked no and what is suggested, within the other filters", async () => {
    const clutter = await library();
    await mark([clutter.likely[2]], "no");
    await train();
    const yes = [...clutter.marked].sort((a, b) => a - b);
    expect(await found(`smart=${tag}`)).toEqual(yes);
    expect(await found(`smart=${tag}:yes`)).toEqual(yes);
    expect(await found(`smart=${tag}:no`)).toEqual([clutter.likely[2]]);
    expect(await found(`smart=${tag}:suggested`)).toEqual([clutter.likely[0], clutter.likely[1]]);
    await call("POST", "/api/photos/tags", { ids: [clutter.marked[0], clutter.likely[1]], add: ["desk"] }, ed.cookie);
    expect(await found(`smart=${tag}&tag=desk`)).toEqual([clutter.marked[0]]);
    expect(await found(`smart=${tag}:suggested&tag=desk`)).toEqual([clutter.likely[1]]);
    const album = (await J(await call("POST", "/api/albums", { name: "A", photoIds: [clutter.likely[1], clutter.likely[2]] }, ed.cookie))).id as number;
    expect(await found(`smart=${tag}:suggested&album=${album}`)).toEqual([clutter.likely[1]]);
    expect(await found(`smart=${tag}:no&album=${album}`)).toEqual([clutter.likely[2]]);
    for (const path of [`/api/faces?smart=${tag}:suggested`, `/api/people?smart=${tag}:no`, `/api/map?zoom=3&smart=${tag}`]) {
      expect((await call("GET", path, undefined, ed.cookie)).status).toBe(200);
    }
    // One that is not there keeps nothing, as an album that is not there does; anything else is refused.
    expect(await found("smart=999999:suggested")).toEqual([]);
    expect(await found("smart=999999")).toEqual([]);
    for (const bad of ["x", "1:maybe", "0", "1:"]) expect((await call("GET", `/api/photos?smart=${bad}`, undefined, ed.cookie)).status).toBe(400);
  });
});
