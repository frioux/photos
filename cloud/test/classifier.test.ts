import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { ClutterStatus, PhotoDetail, PhotosResponse } from "../src/shared/types";
import { CLUTTER_QUIET, fit, probability, SUGGESTIONS_MAX } from "../src/worker/clutter";
import { toBase64 } from "../src/worker/faces";
import { Library } from "../src/worker/library";
import { alarmAt, call, file, inLibrary, J, libraryRows, libraryStub, reset, signIn, workerEnv } from "./helpers";
import { ok, seed } from "./runner-helpers";

let ed: { cookie: string; id: string };
beforeEach(async () => {
  await reset();
  await inLibrary((l) => void (clutterOf(l).scanUnit = 2000));
  ed = await signIn("Ed", "editor");
});

const MODEL = "siglip2_base@test";
const clutterOf = (l: Library) => (l as unknown as { clutter: { scanUnit: number } }).clutter;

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

const mark = (ids: number[], to: "yes" | "no" | null) => call("POST", "/api/photos/clutter", { ids, mark: to }, ed.cookie);
const status = async () => (await J(await call("GET", "/api/clutter", undefined, ed.cookie))) as ClutterStatus;
const list = async (query = "") => (await J(await call("GET", `/api/photos?clutter=1${query}`, undefined, ed.cookie))) as PhotosResponse;
const listed = async (query = "") => (await list(query)).photos.map((p) => p.id);
const detail = async (id: number) => (await J(await call("GET", `/api/photos/${id}`, undefined, ed.cookie))) as PhotoDetail;
const state = async (key: string) => (await libraryRows<{ value: string }>("SELECT value FROM sync_state WHERE key = ?", key))[0]?.value ?? null;
const scores = async () => (await libraryRows<{ photo_id: number }>("SELECT photo_id FROM clutter_scores ORDER BY photo_id")).map((r) => r.photo_id);
const due = () => libraryRows("UPDATE sync_state SET value = '0' WHERE key = 'clutter_stale'");
const step = () => inLibrary((l) => l.alarm());
// Lets the quiet period be over and runs the alarm until the model is trained and every photo scored.
async function train(): Promise<void> {
  await due();
  do await step();
  while ((await state("clutter_stale")) === "0" || (await state("clutter_scan")) !== null);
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
    expect(Number(await state("clutter_stale")) + CLUTTER_QUIET).toBeGreaterThan(Date.now());
    await due();
    expect(await runDurableObjectAlarm(libraryStub())).toBe(true);
    for (let i = 0; i < 100 && (await state("clutter_scan")) !== null; i++) await new Promise((r) => setTimeout(r, 5));
    expect(await status()).toMatchObject({ model: { clutter: 6, not: 0, background: 300, trainedAt: expect.any(Number) }, work: null });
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
    for (const id of likely) shown.push((await detail(id)).clutterScore!);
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
    for (const id of [marked[0], likely[0], likely[1], excluded, ordinary[0]]) expect((await detail(id)).clutterScore).toBeNull();
    await train();
    expect((await scores()).filter((id) => [likely[0], likely[1], excluded, more[1]].includes(id))).toEqual([]);
  });

  it("learns from the examples kept of purged photos, and from those marked and deleted", async () => {
    const { marked, likely } = await library();
    await train();
    await libraryRows("DELETE FROM photos WHERE id IN (?, ?, ?)", marked[0], marked[1], marked[2]);
    expect(await state("clutter_stale")).not.toBeNull();
    await call("POST", "/api/photos/trash", { ids: [marked[3]] }, ed.cookie);
    await libraryRows("UPDATE photos SET deleted_at = '2020-01-01' WHERE id = ?", marked[4]);
    await train();
    expect(await status()).toMatchObject({ kept: 3, needed: 0, model: { clutter: 6 } });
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
    expect((await detail(id)).clutterScore).toBeGreaterThan(0.5);
    expect(await listed()).toContain(id);
  });

  it("keeps the old suggestions until a rescan is done, and those made while it ran", async () => {
    const { likely } = await library();
    const late = await seed("late");
    await train();
    await inLibrary((l) => void (clutterOf(l).scanUnit = 100));
    await mark([likely[0]], "yes");
    await due();
    await step(); // trains
    await step(); // the first hundred
    expect((await status()).work).toMatchObject({ state: "scoring", total: 309 });
    expect(await listed()).toEqual(likely.slice(1));
    // One whose id the rescan has passed.
    await libraryRows("UPDATE sync_state SET value = json_set(value, '$.after', ?) WHERE key = 'clutter_scan'", late);
    await inLibrary((l, ctx) => {
      ctx.storage.sql.exec("INSERT INTO photo_embeddings (photo_id, model, embedding) VALUES (?, ?, ?)", late, MODEL, vector(CLUTTER, 301).buffer as ArrayBuffer);
      (l as unknown as { clutter: { embedded(id: number): boolean } }).clutter.embedded(late);
    });
    expect(await listed()).toContain(late);
    while ((await state("clutter_scan")) !== null) await step();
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

  it("only suggests: nothing is binned or deleted for its score", async () => {
    const { likely } = await library();
    await train();
    await step();
    expect((await detail(likely[0])).clutterScore).toBeGreaterThan(0.9);
    expect(await libraryRows("SELECT id FROM photos WHERE trashed_at IS NOT NULL OR deleted_at IS NOT NULL")).toEqual([]);
  });

  it("keeps the filter out of an album's", async () => {
    const res = await call("POST", "/api/albums", { name: "A", filter: "tag=dog&clutter=1" }, ed.cookie);
    expect((await J(res)).filter).toBe("tag=dog");
  });

  it("keeps only the likeliest, over more than one step", async () => {
    const { likely } = await library();
    await train();
    // More likely ones than are kept, and than one step scores, for the same model to go over.
    await bulk("m", SUGGESTIONS_MAX + 50, (n) => vector(CLUTTER, n, 0.1, ORDINARY));
    await libraryRows(`INSERT INTO sync_state (key, value) VALUES ('clutter_scan', '{"after":0,"done":0,"total":0,"best":[]}')`);
    let steps = 0;
    for (; (await state("clutter_scan")) !== null; steps++) await step();
    expect(steps).toBeGreaterThan(1);
    expect((await scores()).length).toBe(SUGGESTIONS_MAX);
    // The likelier ones stayed.
    expect(await scores()).toContain(likely[0]);
    // A new one that is likelier than the least of them takes its place.
    const id = await seed("new");
    await inLibrary((l, ctx) => {
      ctx.storage.sql.exec("INSERT INTO photo_embeddings (photo_id, model, embedding) VALUES (?, ?, ?)", id, MODEL, vector(CLUTTER, 0).buffer as ArrayBuffer);
      (l as unknown as { clutter: { embedded(id: number): boolean } }).clutter.embedded(id);
    });
    expect((await scores()).length).toBe(SUGGESTIONS_MAX);
    expect(await scores()).toContain(id);
  }, 60_000);

  it("trains from the marks made before there was a classifier", async () => {
    const stub = workerEnv.LIBRARY.get(workerEnv.LIBRARY.idFromName("upgrade-clutter"));
    await runInDurableObject(stub, async (_old: Library, ctx) => {
      const sql = ctx.storage.sql;
      sql.exec("INSERT INTO photos (dropbox_id, path_lower, path_display, rev, size, server_modified, kind) VALUES ('id:a', '/a', '/a', 'r', 1, '2020-01-01T00:00:00Z', 'photo')");
      sql.exec("INSERT INTO photo_tags (photo_id, tag, source) VALUES (1, 'clutter_yes', 'user')");
      sql.exec("DROP TRIGGER clutter_score_drop; DROP TRIGGER clutter_example_stale; DROP TABLE clutter_model; DROP TABLE clutter_scores");
      new Library(ctx, workerEnv);
      await new Promise((r) => setTimeout(r, 20));
      expect(sql.exec("SELECT 1 FROM sync_state WHERE key = 'clutter_stale'").toArray()).toHaveLength(1);
      expect(await ctx.storage.getAlarm()).not.toBeNull();
      await ctx.storage.deleteAlarm();
    });
  });

  it("samples through its index", async () => {
    const plan = await libraryRows<{ detail: string }>(
      "EXPLAIN QUERY PLAN SELECT id FROM photos WHERE embed_state = 'done' AND deleted_at IS NULL AND trashed_at IS NULL ORDER BY ((id * 2654435761) % 4294967296) LIMIT 300",
    );
    expect(plan.map((r) => r.detail).join("; ")).toContain("photos_sample");
    expect(plan.map((r) => r.detail).join("; ")).not.toContain("TEMP B-TREE");
  });
});
