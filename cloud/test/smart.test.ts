import { beforeEach, describe, expect, it } from "vitest";
import type { Album, PhotoDetail, PhotosResponse, SmartTag, SmartTagsResponse, Status } from "../src/shared/types";
import { runInDurableObject } from "cloudflare:test";
import type { Library } from "../src/worker/library";
import { call, J, libraryRows, libraryStub, reset, signIn } from "./helpers";
import { face, findFaces, seed, smartTag } from "./runner-helpers";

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

describe("the likely view, and more than one smart tag in a filter", () => {
  const page = async (query: string) => (await J(await call("GET", `/api/photos?${query}`, undefined, viewer.cookie))) as PhotosResponse;
  const ids = async (query: string) => (await page(query)).photos.map((p) => p.id);
  const score = (smart: number, photo: number, p: number) => libraryRows("INSERT INTO smart_scores (smart_id, photo_id, score) VALUES (?, ?, ?)", smart, photo, p);
  // Five photos, a day apart, `a` the newest. For the first smart tag: a is Yes, b and c are suggested (c the likelier),
  // d was answered No since it was scored, e is nothing. For the second: b is Yes, a is suggested, c is No.
  async function world() {
    const wood = await smartTag(ed.cookie, "Woodworking");
    const receipts = await smartTag(ed.cookie, "Receipts");
    const made: number[] = [];
    for (const [i, name] of ["a", "b", "c", "d", "e"].entries()) made.push(await seed(name, { takenAt: `2020-01-0${9 - i}T00:00:00Z`, path: `/${i < 2 ? "shop" : "house"}/${name}.jpg` }));
    const [a, b, c, d, e] = made;
    await mark(wood, [a], "yes");
    await score(wood, b, 0.6);
    await score(wood, c, 0.9);
    await score(wood, d, 0.99);
    await mark(wood, [d], "no");
    await mark(receipts, [b], "yes");
    await mark(receipts, [c], "no");
    await score(receipts, a, 0.7);
    return { wood, receipts, a, b, c, d, e };
  }

  it("holds those answered Yes and those suggested, by date, saying which are only suggestions", async () => {
    const { wood, a, b, c } = await world();
    const r = await page(`smart=${wood}:likely`);
    expect(r.photos.map((p) => [p.id, p.suggestedFor])).toEqual([[a, undefined], [b, [wood]], [c, [wood]]]);
    expect("suggestedFor" in r.photos[0]).toBe(false);
    expect(await ids(`smart=${wood}:likely&order=asc`)).toEqual([c, b, a]);
    // A score alone does not keep a photo that was answered No, and clearing that answer brings the suggestion back.
    // (By score only when it is the one view asked for.)
    expect(await ids(`smart=${wood}:suggested`)).toEqual([c, b]);
    // Suggestions alone say so too; the answered lists never do.
    expect((await page(`smart=${wood}:suggested`)).photos.map((p) => p.suggestedFor)).toEqual([[wood], [wood]]);
    for (const view of ["yes", "no"]) expect((await page(`smart=${wood}:${view}`)).photos.some((p) => "suggestedFor" in p)).toBe(false);
  });

  it("is ANDed with another smart tag, each with its view, and the rows name the ones only suggested", async () => {
    const { wood, receipts, a, b } = await world();
    const both = await page(`smart=${wood}:likely&smart=${receipts}:likely`);
    expect(both.photos.map((p) => [p.id, p.suggestedFor])).toEqual([[a, [receipts]], [b, [wood]]]);
    expect(await ids(`smart=${wood}:likely&smart=${receipts}:yes`)).toEqual([b]);
    expect((await page(`smart=${wood}:likely&smart=${receipts}:yes`)).photos[0].suggestedFor).toEqual([wood]);
    expect(await ids(`smart=${wood}&smart=${receipts}:likely`)).toEqual([a]);
    // With more than one, "suggested" filters and leaves the order alone.
    await score(receipts, (await ids(`smart=${wood}:suggested`))[1], 0.55);
    await mark(receipts, [b], null);
    expect(await ids(`smart=${wood}:suggested&smart=${receipts}:suggested`)).toEqual([b]);
    expect(await ids(`smart=${wood}:suggested&smart=${receipts}:likely`)).toEqual([b]);
    // One that is not there keeps nothing, wherever it is in the list.
    expect(await ids(`smart=${wood}:likely&smart=999:likely`)).toEqual([]);
    expect((await call("GET", `/api/photos?smart=${wood}&smart=x`, undefined, viewer.cookie)).status).toBe(400);
    expect((await call("GET", `/api/photos?smart=${wood}:maybe`, undefined, viewer.cookie)).status).toBe(400);
  });

  it("is ANDed with tags, words, dates, people and albums", async () => {
    const { wood, a, b, c } = await world();
    const likely = `smart=${wood}:likely`;
    await call("POST", "/api/photos/tags", { ids: [b, c], add: ["pine"] }, ed.cookie);
    expect(await ids(`${likely}&tag=pine`)).toEqual([b, c]);
    expect(await ids(`${likely}&q=shop`)).toEqual([a, b]);
    expect(await ids(`${likely}&from=2020-01-07&to=2020-01-09`)).toEqual([b, c]);
    // (Faces are claimed in the photos' order.)
    await findFaces(a, []);
    await findFaces(b, []);
    const person = (await J(await call("PATCH", "/api/faces", { ids: await findFaces(c, [face(0)]), newPerson: "Ada" }, ed.cookie))) as { person: { id: number } };
    expect(await ids(`${likely}&person=${person.person.id}`)).toEqual([c]);
    expect(await ids(`${likely}&people=${person.person.id}`)).toEqual([c]);
    const album = (await J(await call("POST", "/api/albums", { name: "Shop", filter: "prefix=/shop" }, ed.cookie))) as { id: number };
    expect(await ids(`${likely}&album=${album.id}&order=desc`)).toEqual([a, b]);
  });

  it("filters the faces, the map and the people too", async () => {
    const { wood, a, b, c, d, e } = await world();
    let person = 0;
    for (const photo of [a, b, c, d, e]) {
      const faces = await findFaces(photo, [face(0)]);
      const r = (await J(await call("PATCH", "/api/faces", { ids: faces, ...(person ? { personId: person } : { newPerson: "Ada" }) }, ed.cookie))) as { person: { id: number } };
      person = r.person.id;
    }
    await libraryRows("UPDATE photos SET lat = 10, lon = 20");
    const get = async <T>(path: string) => (await J(await call("GET", path, undefined, viewer.cookie))) as T;
    const faces = await get<{ faces: { photoId: number }[]; photos: object[] }>(`/api/faces?smart=${wood}:likely`);
    expect(faces.faces.map((f) => f.photoId)).toEqual([a, b, c]);
    expect((await get<{ total: number }>(`/api/map?zoom=3&smart=${wood}:likely`)).total).toBe(3);
    expect((await get<{ people: { faces: number }[] }>(`/api/people?smart=${wood}:likely`)).people.map((p) => p.faces)).toEqual([3]);
  });

  it("pages in date order", async () => {
    const { wood, a, b, c } = await world();
    const got: number[] = [];
    let cursor = "";
    do {
      const r: PhotosResponse = await page(`smart=${wood}:likely&limit=1${cursor && `&cursor=${encodeURIComponent(cursor)}`}`);
      got.push(...r.photos.map((p) => p.id));
      cursor = r.nextCursor ?? "";
    } while (cursor);
    expect(got).toEqual([a, b, c]);
  });

  it("reads the marks and scores once from their indexes, never the tags or scores table per photo", async () => {
    const { wood } = await world();
    const plan = await runInDurableObject(libraryStub(), (l: Library, state) => {
      const f = (l as unknown as { photoFilter: (o: unknown) => { photos: { where: string; args: SqlStorageValue[] } } }).photoFilter({ smart: [{ id: wood, view: "likely" }] });
      return state.storage.sql.exec(`EXPLAIN QUERY PLAN SELECT photos.id FROM photos WHERE ${f.photos.where}`, ...f.photos.args).toArray().map((r) => String(r.detail));
    });
    expect(plan.join("\n")).toContain("photo_tags_tag");
    expect(plan.join("\n")).toContain("smart_scores_rank");
    expect(plan.some((d) => /^(SCAN (photo_tags|smart_scores)|CORRELATED)/.test(d))).toBe(false);
  });

  const album = async (name: string, filter: string) => (await J(await call("POST", "/api/albums", { name, filter }, ed.cookie))) as Album;
  const read = async (id: number) => (await J(await call("GET", `/api/albums/${id}`, undefined, viewer.cookie))) as Album;
  const tv = async (id: number) => ((await J(await call("GET", `/api/tv/sources/${encodeURIComponent(`album:${id}`)}/photos`, undefined, viewer.cookie))) as { photos: { id: string }[] }).photos.map((p) => Number(p.id));

  it("is stored in an album's filter, with its view, and the album follows the answers and suggestions", async () => {
    const { wood, receipts, a, b, c, d, e } = await world();
    const made = await album("Shop", `smart=${receipts}:no&smart=${wood}:likely&smart=${wood}:likely&order=desc`);
    // Canonical: by smart tag, once each, sort and order dropped.
    expect(made.filter).toBe(`smart=${wood}%3Alikely&smart=${receipts}%3Ano`);
    const live = await album("Wood", `smart=${wood}:likely`);
    expect(live).toMatchObject({ simple: false, photos: 3, coverPhotoId: c });
    expect((await album("Yes", `smart=${wood}`)).filter).toBe(`smart=${wood}%3Ayes`);
    // Oldest first, as the client asks an album; suggestions marked, though the request names no smart tag.
    const listedIn = async () => (await page(`album=${live.id}&order=asc`)).photos.map((p) => [p.id, p.suggestedFor]);
    expect(await listedIn()).toEqual([[c, [wood]], [b, [wood]], [a, undefined]]);
    expect(await tv(live.id)).toEqual([a, b, c].sort((x, y) => x - y));

    // By hand: e is added (neither Yes nor a suggestion, so unmarked), b is taken out.
    await call("POST", `/api/albums/${live.id}/photos`, { add: [e], remove: [b] }, ed.cookie);
    expect(await listedIn()).toEqual([[e, undefined], [c, [wood]], [a, undefined]]);
    expect(await read(live.id)).toMatchObject({ photos: 3, coverPhotoId: e });

    // A No takes a suggestion out; a Yes on one that was out brings it in.
    await mark(wood, [c], "no");
    await mark(wood, [d], "yes");
    expect(await listedIn()).toEqual([[e, undefined], [d, undefined], [a, undefined]]);
    expect(await tv(live.id)).toEqual([a, d, e].sort((x, y) => x - y));
    // A suggestion that comes later is in it too.
    await mark(wood, [c], null);
    expect((await read(live.id)).photos).toBe(4);
  });

  it("an album of suggestions keeps the album's order, not the score's", async () => {
    const { wood, b, c } = await world();
    const live = await album("Guesses", `smart=${wood}:suggested`);
    expect(await ids(`album=${live.id}&order=asc`)).toEqual([c, b]);
    expect(await ids(`album=${live.id}`)).toEqual([b, c]);
  });

  it("an album keeps only what was added by hand once its smart tag is deleted, and no new one can name a missing one", async () => {
    const { wood, e } = await world();
    const live = await album("Wood", `smart=${wood}:likely`);
    await call("POST", `/api/albums/${live.id}/photos`, { add: [e] }, ed.cookie);
    expect((await remove(wood)).status).toBe(200);
    expect(await ids(`album=${live.id}`)).toEqual([e]);
    expect(await read(live.id)).toMatchObject({ filter: `smart=${wood}%3Alikely`, photos: 1, coverPhotoId: e });
    for (const res of [
      await call("POST", "/api/albums", { name: "Gone", filter: `smart=${wood}` }, ed.cookie),
      await call("PATCH", `/api/albums/${live.id}`, { filter: `smart=${wood}:yes` }, ed.cookie),
    ]) {
      expect(res.status).toBe(400);
      expect(((await J(res)) as { error: string }).error).toContain("no such smart tag");
    }
    expect((await call("PATCH", `/api/albums/${live.id}`, { name: "Wood 2" }, ed.cookie)).status).toBe(200);
  });
});
