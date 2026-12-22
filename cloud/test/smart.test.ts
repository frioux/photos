import { beforeEach, describe, expect, it } from "vitest";
import type { PhotoDetail, PhotosResponse, SmartTag, SmartTagsResponse, Status } from "../src/shared/types";
import { call, J, libraryRows, reset, signIn } from "./helpers";
import { seed, smartTag } from "./runner-helpers";

let ed: { cookie: string; id: string };
let viewer: { cookie: string; id: string };
beforeEach(async () => {
  await reset();
  ed = await signIn("Ed", "editor");
  viewer = await signIn("Vi", "viewer");
});

const create = (body: unknown, cookie: string | null = ed.cookie) => call("POST", "/api/smart", body, cookie);
const patch = (id: number, body: unknown, cookie: string | null = ed.cookie) => call("PATCH", `/api/smart/${id}`, body, cookie);
const remove = (id: number, cookie: string | null = ed.cookie) => call("DELETE", `/api/smart/${id}`, undefined, cookie);
const mark = (id: number, ids: unknown, to: unknown, cookie: string | null = ed.cookie) => call("POST", `/api/smart/${id}/marks`, { ids, mark: to }, cookie);
const tags = async () => ((await J(await call("GET", "/api/smart", undefined, viewer.cookie))) as SmartTagsResponse).smart;
const detail = async (id: number) => ((await J(await call("GET", `/api/photos/${id}`, undefined, viewer.cookie))) as PhotoDetail);
const listed = async (query: string) => ((await J(await call("GET", `/api/photos?${query}`, undefined, viewer.cookie))) as PhotosResponse).photos.map((p) => p.id).sort((a, b) => a - b);
const rows = async (id: number) => (await libraryRows<{ tag: string }>("SELECT tag FROM photo_tags WHERE photo_id = ? ORDER BY tag", id)).map((r) => r.tag);

describe("smart tags", () => {
  it("are defined with a name and perhaps a description, renamed and deleted, and listed by name", async () => {
    expect(await tags()).toEqual([]);
    const made = (await J(await create({ name: "  Work   in progress ", description: " Benches " }))) as SmartTag;
    expect(made).toEqual({
      id: expect.any(Number), name: "Work in progress", description: "Benches",
      yes: 0, no: 0, kept: 0, waiting: 0, needed: 5, model: null, suggested: 0, work: null,
    });
    const dogs = await smartTag(ed.cookie, "dogs");
    expect((await tags()).map((t) => [t.name, t.description])).toEqual([["dogs", null], ["Work in progress", "Benches"]]);
    expect(((await J(await call("GET", "/api/status", undefined, viewer.cookie))) as Status).smart).toEqual(await tags());

    expect(await J(await patch(dogs, { name: "Dogs" }))).toMatchObject({ name: "Dogs", description: null });
    expect(await J(await patch(dogs, { description: "Ours" }))).toMatchObject({ name: "Dogs", description: "Ours" });
    expect(await J(await patch(dogs, { description: null }))).toMatchObject({ name: "Dogs", description: null });

    expect((await remove(dogs)).status).toBe(200);
    expect((await remove(dogs)).status).toBe(404);
    expect((await patch(dogs, { name: "Cats" })).status).toBe(404);
    expect((await mark(dogs, [await seed("a")], "yes")).status).toBe(404);
    // Its id is not given out again: hidden tags name it.
    expect(await smartTag(ed.cookie, "Dogs")).toBeGreaterThan(dogs);
  });

  it("refuses a name that is empty, long or taken, a long description, and more than thirty", async () => {
    const a = await smartTag(ed.cookie, "Dogs");
    const b = await smartTag(ed.cookie, "Cats");
    const error = async (res: Response) => {
      expect(res.status).toBe(400);
      return ((await J(res)) as { error: string }).error;
    };
    for (const name of [undefined, "", "   ", 7, "x".repeat(41)]) expect(await error(await create({ name }))).toContain("1 to 40 characters");
    expect(await error(await create({ name: " dOGs " }))).toContain('already a smart tag called "Dogs"');
    expect(await error(await patch(b, { name: "DOGS" }))).toContain("already");
    expect(await error(await patch(b, { name: "" }))).toContain("1 to 40");
    expect(await error(await create({ name: "Long", description: "x".repeat(501) }))).toContain("at most 500");
    expect((await patch(a, { name: "DOGS" })).status).toBe(200); // its own, in other letters
    expect((await create({ name: "x".repeat(40) })).status).toBe(200);
    for (let i = 3; i < 30; i++) await smartTag(ed.cookie, `t${i}`);
    expect(await error(await create({ name: "one more" }))).toContain("at most 30");
    expect(await tags()).toHaveLength(30);
  });

  it("are read by anyone signed in, and defined and taught by editors and owners", async () => {
    const id = await smartTag(ed.cookie);
    const a = await seed("a");
    expect((await call("GET", "/api/smart")).status).toBe(401);
    for (const [cookie, status] of [[viewer.cookie, 403], [null, 401]] as const) {
      expect((await create({ name: "Dogs" }, cookie)).status).toBe(status);
      expect((await patch(id, { name: "Dogs" }, cookie)).status).toBe(status);
      expect((await remove(id, cookie)).status).toBe(status);
      expect((await mark(id, [a], "yes", cookie)).status).toBe(status);
    }
    expect((await tags()).map((t) => t.name)).toEqual(["Clutter"]);
    expect(await rows(a)).toEqual([]);
    const owner = await signIn("Oz", "owner");
    expect((await create({ name: "Dogs" }, owner.cookie)).status).toBe(200);
    expect((await mark(id, [a], "no", owner.cookie)).status).toBe(200);
  });
});

describe("marks", () => {
  it("are one of two hidden tags, switched and cleared, shown in the detail, filterable and counted", async () => {
    const id = await smartTag(ed.cookie);
    const counts = async () => (await tags())[0];
    const a = await seed("a");
    const b = await seed("b");
    expect((await detail(a)).smart).toEqual([]);

    expect(await J(await mark(id, [a, b, 9999], "yes"))).toEqual({ ids: [a, b] });
    expect((await detail(a)).smart).toEqual([{ id, name: "Clutter", mark: "yes", score: null }]);
    expect((await detail(a)).tags).toEqual([]);
    expect(await listed(`smart=${id}`)).toEqual([a, b]);
    expect(await listed(`tag=smartyes_${id}`)).toEqual([a, b]);
    expect(await counts()).toMatchObject({ yes: 2, no: 0, waiting: 2 });

    await mark(id, [a], "no");
    expect((await detail(a)).smart).toMatchObject([{ mark: "no" }]);
    expect(await rows(a)).toEqual([`smartno_${id}`]);
    expect(await listed(`smart=${id}:yes`)).toEqual([b]);
    expect(await listed(`smart=${id}:no`)).toEqual([a]);
    expect(await counts()).toMatchObject({ yes: 1, no: 1 });

    await mark(id, [a, b], null);
    expect((await detail(a)).smart).toEqual([]);
    expect(await rows(a)).toEqual([]);
    expect(await counts()).toMatchObject({ yes: 0, no: 0, waiting: 0 });
  });

  it("stay on a photo in the bin, which the counts leave out", async () => {
    const id = await smartTag(ed.cookie);
    const a = await seed("a");
    await mark(id, [a], "yes");
    expect((await call("POST", "/api/photos/trash", { ids: [a] }, ed.cookie)).status).toBe(200);
    expect((await tags())[0]).toMatchObject({ yes: 0, no: 0 });
    await call("POST", "/api/photos/restore", { ids: [a] }, ed.cookie);
    expect((await detail(a)).smart).toMatchObject([{ mark: "yes" }]);
  });

  it("are yes, no or null, of one photo or more", async () => {
    const id = await smartTag(ed.cookie);
    const a = await seed("a");
    for (const to of [undefined, "maybe", true]) expect((await mark(id, [a], to)).status).toBe(400);
    expect((await mark(id, [], "yes")).status).toBe(400);
    expect(await rows(a)).toEqual([]);
  });
});
