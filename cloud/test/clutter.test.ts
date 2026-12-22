import { beforeEach, describe, expect, it } from "vitest";
import type { PhotoDetail, PhotosResponse, Status } from "../src/shared/types";
import { call, J, libraryRows, reset, signIn } from "./helpers";
import { seed } from "./runner-helpers";

let ed: { cookie: string; id: string };
let viewer: { cookie: string; id: string };
beforeEach(async () => {
  await reset();
  ed = await signIn("Ed", "editor");
  viewer = await signIn("Vi", "viewer");
});

const mark = (ids: unknown, to: unknown, cookie: string | null = ed.cookie) => call("POST", "/api/photos/clutter", { ids, mark: to }, cookie);
const detail = async (id: number) => ((await J(await call("GET", `/api/photos/${id}`, undefined, viewer.cookie))) as PhotoDetail);
const listed = async (tag: string) => ((await J(await call("GET", `/api/photos?tag=${tag}`, undefined, viewer.cookie))) as PhotosResponse).photos.map((p) => p.id).sort();
const counts = async () => ((await J(await call("GET", "/api/status", undefined, viewer.cookie))) as Status).clutter;
const rows = async (id: number) => (await libraryRows<{ tag: string }>("SELECT tag FROM photo_tags WHERE photo_id = ? ORDER BY tag", id)).map((r) => r.tag);

describe("clutter marks", () => {
  it("are one of two hidden tags, switched and cleared, shown in the detail, filterable and counted", async () => {
    const a = await seed("a");
    const b = await seed("b");
    expect((await detail(a)).clutter).toBeNull();
    expect(await counts()).toMatchObject({ yes: 0, no: 0, kept: 0, waiting: 0 });

    expect(await J(await mark([a, b, 9999], "yes"))).toEqual({ ids: [a, b] });
    expect((await detail(a)).clutter).toBe("yes");
    expect((await detail(a)).tags).toEqual([]);
    expect(await listed("clutter_yes")).toEqual([a, b]);
    expect(await counts()).toMatchObject({ yes: 2, no: 0 });

    await mark([a], "no");
    expect((await detail(a)).clutter).toBe("no");
    expect(await rows(a)).toEqual(["clutter_no"]);
    expect(await listed("clutter_yes")).toEqual([b]);
    expect(await listed("clutter_no")).toEqual([a]);
    expect(await counts()).toMatchObject({ yes: 1, no: 1 });

    await mark([a, b], null);
    expect((await detail(a)).clutter).toBeNull();
    expect(await rows(a)).toEqual([]);
    expect(await counts()).toMatchObject({ yes: 0, no: 0 });
  });

  it("stay on a photo in the bin, which the counts leave out", async () => {
    const a = await seed("a");
    await mark([a], "yes");
    expect((await call("POST", "/api/photos/trash", { ids: [a] }, ed.cookie)).status).toBe(200);
    expect(await counts()).toMatchObject({ yes: 0, no: 0 });
    await call("POST", "/api/photos/restore", { ids: [a] }, ed.cookie);
    expect((await detail(a)).clutter).toBe("yes");
  });

  it("are for editors and owners, and a mark is yes, no or null", async () => {
    const a = await seed("a");
    expect((await mark([a], "yes", viewer.cookie)).status).toBe(403);
    expect((await mark([a], "yes", null)).status).toBe(401);
    for (const to of [undefined, "maybe", true]) expect((await mark([a], to)).status).toBe(400);
    expect((await mark([], "yes")).status).toBe(400);
    expect(await rows(a)).toEqual([]);
    const owner = await signIn("Oz", "owner");
    expect((await mark([a], "no", owner.cookie)).status).toBe(200);
  });
});
