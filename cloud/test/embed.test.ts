import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Status } from "../src/shared/types";
import { toBase64 } from "../src/worker/faces";
import type { Library } from "../src/worker/library";
import { call, file, J, libraryRows, libraryStub, reset, signIn } from "./helpers";
import { err, ok, photoRow, seed } from "./runner-helpers";

let ed: { cookie: string; id: string };
beforeEach(async () => {
  await reset();
  ed = await signIn("Ed", "editor");
});

const MODEL = "siglip2_base@test";
const vector = (axis: number, length = 768) => {
  const v = new Float32Array(length);
  v[axis] = 1;
  return toBase64(v.buffer);
};
const mark = (ids: number[], to: "yes" | "no") => call("POST", "/api/photos/clutter", { ids, mark: to }, ed.cookie);
const status = async () => (await J(await call("GET", "/api/status", undefined, ed.cookie))) as Status;
const claim = async (limit = 10) => (await ok("Claim", { kinds: ["embed"], limit })).items as { photo_id: number; attempt: number; version: string }[];
const finish = (item: object, embedding = vector(0)) => ({ kind: "embed", model: MODEL, embedding, ...item });
const embed = async (axis = 0) => {
  for (const { photo_id, attempt, version } of await claim()) await ok("Finish", finish({ photo_id, attempt, version }, vector(axis)));
};
const embeddings = () => libraryRows<{ photo_id: number; model: string; bytes: number }>("SELECT photo_id, model, length(embedding) AS bytes FROM photo_embeddings ORDER BY photo_id");
const examples = () => libraryRows<{ mark: string; model: string; bytes: number; content_hash: string; kept_at: string }>("SELECT mark, model, length(embedding) AS bytes, content_hash, kept_at FROM clutter_examples ORDER BY id");

// A page of the listing as the sync applies it; one that ends a listing also purges what was deleted over a week ago.
const sync = (entries: unknown[]) =>
  runInDurableObject(libraryStub(), (l: Library) => (l as unknown as { applyPage(p: unknown, gen: null): void }).applyPage({ entries, cursor: "c", has_more: false }, null));
const purge = async (ids: number[]) => {
  await libraryRows(`UPDATE photos SET deleted_at = '2020-01-01T00:00:00.000Z' WHERE id IN (${ids.join(",")})`);
  await sync([]);
};

describe("image embeddings", () => {
  it("are claimed for photos with a thumbnail, the marked ones first", async () => {
    const a = await seed("a");
    const b = await seed("b");
    const c = await seed("c");
    const d = await seed("d");
    await seed("v", { kind: "video" });
    await seed("t", { thumb: "pending" });
    await mark([d], "yes");
    await mark([c], "no");
    expect((await claim(3)).map((i) => i.photo_id)).toEqual([c, d, a]);
    expect((await claim(3)).map((i) => i.photo_id)).toEqual([b]);
    expect(await claim()).toEqual([]);
  });

  it("are stored when the item finishes", async () => {
    const a = await seed("a");
    const [item] = await claim();
    await ok("Finish", finish({ photo_id: a, attempt: item.attempt, version: item.version }));
    expect(await embeddings()).toEqual([{ photo_id: a, model: MODEL, bytes: 3072 }]);
    expect(await photoRow(a)).toMatchObject({ embed_state: "done", embed_error: null, embed_after: 0 });
    await err("Finish", finish({ photo_id: a, attempt: item.attempt, version: item.version }), "conflict");
  });

  it("are refused at another length, or without a model", async () => {
    const a = await seed("a");
    const [{ attempt, version }] = await claim();
    for (const bad of [vector(0, 512), vector(0, 769), "!!!", ""]) await err("Finish", finish({ photo_id: a, attempt, version }, bad), "invalid");
    await err("Finish", { kind: "embed", photo_id: a, attempt, version, embedding: vector(0) }, "invalid");
    expect(await embeddings()).toEqual([]);
    expect(await photoRow(a)).toMatchObject({ embed_state: "pending" });
  });

  it("go when the content changes, and are made again", async () => {
    await sync([file("a", "/a.jpg", "h1")]);
    await libraryRows("UPDATE photos SET thumb_state = 'done'");
    await embed();
    expect(await embeddings()).toHaveLength(1);
    await sync([file("a", "/a.jpg", "h1")]);
    expect(await embeddings()).toHaveLength(1);
    await sync([file("a", "/a.jpg", "h2")]);
    expect(await embeddings()).toEqual([]);
    expect((await libraryRows("SELECT embed_state, embed_tries FROM photos"))[0]).toEqual({ embed_state: "pending", embed_tries: 0 });
    expect(await examples()).toEqual([]);
  });

  it("outlive a purged photo that was marked, either way", async () => {
    const yes = await seed("yes");
    const no = await seed("no");
    const plain = await seed("plain");
    await embed();
    const bare = await seed("bare"); // marked, never embedded
    await mark([yes, bare], "yes");
    await mark([no], "no");
    await purge([yes, no, plain, bare]);
    expect(await libraryRows("SELECT id FROM photos")).toEqual([]);
    expect(await libraryRows("SELECT * FROM photo_tags")).toEqual([]);
    expect(await embeddings()).toEqual([]);
    const kept = { model: MODEL, bytes: 3072, kept_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/) };
    expect(await examples()).toEqual([{ mark: "yes", content_hash: "h-yes", ...kept }, { mark: "no", content_hash: "h-no", ...kept }]);
    expect((await status()).clutter).toMatchObject({ yes: 0, no: 0, kept: 2, waiting: 0 });
  });

  it("are made of a marked photo that is in the bin or deleted, so its example is kept", async () => {
    const a = await seed("a");
    const b = await seed("b");
    const c = await seed("c");
    await mark([a, b], "yes");
    await libraryRows(`UPDATE photos SET trashed_at = '2026-01-01T00:00:00.000Z' WHERE id IN (${a}, ${c})`);
    await libraryRows(`UPDATE photos SET deleted_at = '2026-01-01T00:00:00.000Z' WHERE id = ${b}`);
    expect((await status()).clutter.waiting).toBe(2);
    // The unmarked one in the bin is not handed out.
    const items = await claim();
    expect(items.map((i) => i.photo_id)).toEqual([a, b]);
    for (const { photo_id, attempt, version } of items) await ok("Finish", finish({ photo_id, attempt, version }));
    await purge([a, b]);
    expect((await examples()).map((e) => e.mark)).toEqual(["yes", "yes"]);
  });

  it("are counted, with the marked photos that still wait", async () => {
    const a = await seed("a");
    await seed("b");
    const v = await seed("v", { kind: "video" });
    await mark([a, v], "yes");
    expect(await status()).toMatchObject({ embed: { pending: 2 }, queues: { embed: { ready: 2, leased: 0, waiting: 0, failed: 0 } }, clutter: { yes: 2, no: 0, kept: 0, waiting: 1 } });
    const [{ photo_id, attempt, version }] = await claim(1);
    await ok("Finish", finish({ photo_id, attempt, version }));
    expect(await status()).toMatchObject({ embed: { pending: 1, done: 1 }, queues: { embed: { ready: 1 } }, clutter: { waiting: 0 } });
  });

  it("fail like the other kinds, and are retried", async () => {
    const a = await seed("a");
    const [{ attempt, version }] = await claim();
    await ok("Fail", { kind: "embed", photo_id: a, attempt, version, error: "no", permanent: true });
    expect((await status()).failed).toEqual([{ id: a, path: "/p/a.jpg", stage: "embed", error: "no" }]);
    expect((await status()).queues.embed.failed).toBe(1);
    await call("POST", "/api/status/retry", undefined, ed.cookie);
    expect(await photoRow(a)).toMatchObject({ embed_state: "pending", embed_tries: 0, embed_error: null });
  });

  it("wake the machine only for a runner that said it makes them", async () => {
    await seed("a");
    await libraryRows("UPDATE photos SET face_state = 'done'");
    const wanted = async () => (await status()).waker;
    // A report counts as the runner being there for a while, so it is aged.
    const report = async (kinds: string[]) => {
      await ok("Report", { kinds });
      await libraryRows("UPDATE runner_report SET reported_at = 0");
    };
    expect((await wanted()).wanted).toBe(false);
    await report(["faces"]);
    expect((await wanted()).wanted).toBe(false);
    await report(["faces", "embed"]);
    expect(await wanted()).toMatchObject({ wanted: true, reason: "photos wait for their embedding" });
  });
});
