import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { FacesResponse, MapResponse, PeopleResponse, PhotoDetail, PhotosResponse, TagsResponse } from "../src/shared/types";
import { cleanTag, hiddenTag } from "../src/shared/types";
import type { Env } from "../src/worker/http";
import { Library } from "../src/worker/library";
import { call, J, libraryRows, libraryStub, reset, signIn, workerEnv } from "./helpers";
import { face, findFaces, seed } from "./runner-helpers";

let ed: { cookie: string; id: string };
let viewer: { cookie: string; id: string };
beforeEach(async () => {
  await reset();
  ed = await signIn("Ed", "editor");
  viewer = await signIn("Vi", "viewer");
});

const tag = (ids: number[], body: { add?: string[]; remove?: string[] }, cookie = ed.cookie) => call("POST", "/api/photos/tags", { ids, ...body }, cookie);
const rows = (id: number) => libraryRows<{ tag: string; source: string; removed: number }>("SELECT tag, source, removed FROM photo_tags WHERE photo_id = ? ORDER BY tag", id);
const cache = async (id: number) => ((await libraryRows("SELECT tags FROM photos WHERE id = ?", id))[0] as { tags: string | null }).tags;
const listed = async (query: string) => ((await J(await call("GET", `/api/photos?${query}`, undefined, viewer.cookie))) as PhotosResponse).photos.map((p) => p.id);
const tags = async (q: string) => ((await J(await call("GET", `/api/tags?q=${encodeURIComponent(q)}`, undefined, viewer.cookie))) as TagsResponse).tags;
// What the model said of a photo, as the caption stage leaves it.
const modelSaid = (id: number, said: string[]) =>
  libraryRows(`INSERT INTO photo_tags (photo_id, tag, source) SELECT ?, value, 'model' FROM json_each(?)`, id, JSON.stringify(said)).then(() =>
    libraryRows("UPDATE photos SET tags = ? WHERE id = ?", JSON.stringify(said), id));

describe("tag names", () => {
  it("are cleaned as the model's are, and an underscore never survives", () => {
    expect(cleanTag("  Beach, Golden  Retriever!")).toBe("beach golden retriever");
    expect(cleanTag("album_12")).toBe("album 12");
    expect(hiddenTag("album_12")).toBe(true);
    expect(hiddenTag("beach")).toBe(false);
  });
});

describe("POST /api/photos/tags", () => {
  it("adds a tag as the person's, takes one off as a remembered removal, and keeps photos.tags in step", async () => {
    const a = await seed("a");
    const b = await seed("b");
    await modelSaid(a, ["dog", "beach"]);
    expect(await (await tag([a, b], { add: ["  Sun-Set! "] })).json()).toEqual({ ids: [a, b] });
    expect(await rows(a)).toEqual([{ tag: "beach", source: "model", removed: 0 }, { tag: "dog", source: "model", removed: 0 }, { tag: "sun-set", source: "user", removed: 0 }]);
    expect(await cache(a)).toBe('["beach","dog","sun-set"]');
    expect(await cache(b)).toBe('["sun-set"]');
    // Taking off a tag the model made keeps a row saying a person did; one the photo lacks leaves no row.
    await tag([a, b], { remove: ["dog"] });
    expect(await rows(a)).toContainEqual({ tag: "dog", source: "model", removed: 1 });
    expect(await rows(b)).toEqual([{ tag: "sun-set", source: "user", removed: 0 }]);
    expect(await cache(a)).toBe('["beach","sun-set"]');
    // Adding it again brings it back, as the person's.
    await tag([a], { add: ["dog"] });
    expect(await rows(a)).toContainEqual({ tag: "dog", source: "user", removed: 0 });
    expect(await cache(a)).toBe('["beach","dog","sun-set"]');
    // The text index follows the cache.
    expect(await listed("q=sun&in=tags")).toEqual([b, a].sort((x, y) => y - x));
    await tag([a, b], { remove: ["sun-set"] });
    expect(await cache(b)).toBeNull();
    expect(await listed("q=sun&in=tags")).toEqual([]);
    // The detail reads the cache.
    expect(((await J(await call("GET", `/api/photos/${a}`, undefined, viewer.cookie))) as PhotoDetail).tags).toEqual(["beach", "dog"]);
  });

  it("answers for the photos it found, leaves out those gone from Dropbox, and takes bin photos too", async () => {
    const a = await seed("a");
    const gone = await seed("gone");
    const binned = await seed("binned");
    await libraryRows("UPDATE photos SET deleted_at = '2026-01-01T00:00:00Z' WHERE id = ?", gone);
    await libraryRows("UPDATE photos SET trashed_at = '2026-01-01T00:00:00Z' WHERE id = ?", binned);
    expect(await (await tag([a, gone, binned, 99999], { add: ["x"] })).json()).toEqual({ ids: [a, binned] });
    expect(await rows(gone)).toEqual([]);
  });

  it("is for editors, and refuses what is not a tag change", async () => {
    const a = await seed("a");
    expect((await tag([a], { add: ["x"] }, viewer.cookie)).status).toBe(403);
    expect((await call("POST", "/api/photos/tags", { ids: [a], add: ["x"] })).status).toBe(401);
    expect(await rows(a)).toEqual([]);
    for (const body of [{ add: [] }, {}, { add: [""] }, { add: ["!!!"] }, { add: ["___"] }, { remove: ["a", " "] }, { add: "x" }, { add: [7] }, { add: Array.from({ length: 21 }, (_, i) => `t${i}`) }]) {
      expect((await tag([a], body as never)).status).toBe(400);
    }
    for (const ids of [[], "1", [0], [1.5], Array.from({ length: 201 }, (_, i) => i + 1)]) {
      expect((await call("POST", "/api/photos/tags", { ids, add: ["x"] }, ed.cookie)).status).toBe(400);
    }
    // An underscore is cleaned away: it cannot make a hidden tag.
    await tag([a], { add: ["album_9"] });
    expect(await rows(a)).toEqual([{ tag: "album 9", source: "user", removed: 0 }]);
  });
});

describe("hidden tags", () => {
  it("are added and removed by the Library, stay out of photos.tags, the detail and /api/tags, and work in the filter", async () => {
    const a = await seed("a");
    const b = await seed("b");
    await modelSaid(a, ["dog"]);
    const lib = <T>(f: (l: Library) => T) => runInDurableObject(libraryStub(), (l: Library) => f(l));
    expect(await lib((l) => l.tagPhotos([a, b], ["album_1", "party"], []))).toEqual({ ids: [a, b] });
    expect(await rows(a)).toContainEqual({ tag: "album_1", source: "user", removed: 0 });
    expect(await cache(a)).toBe('["dog","party"]');
    expect(((await J(await call("GET", `/api/photos/${a}`, undefined, viewer.cookie))) as PhotoDetail).tags).toEqual(["dog", "party"]);
    expect(await tags("album")).toEqual([]);
    expect((await tags("")).length).toBe(0);
    expect(await listed("tag=album_1")).toEqual([b, a]);
    expect(await listed("tag=album_1&tag=dog")).toEqual([a]);
    expect(await listed("q=album&in=tags")).toEqual([]); // not in the text index
    // Removing a hidden tag deletes its row; a removal is not remembered.
    await lib((l) => l.tagPhotos([a], [], ["album_1"]));
    expect((await rows(a)).map((r) => r.tag)).toEqual(["dog", "party"]);
    expect(await listed("tag=album_1")).toEqual([b]);
    // The Library refuses what is too long or too many.
    await expect(lib((l) => l.tagPhotos([a], ["x".repeat(81)], []))).rejects.toThrow(/invalid tags/);
    await expect(lib((l) => l.tagPhotos([], ["x"], []))).rejects.toThrow(/invalid ids/);
  });
});

describe("the exact tag filter", () => {
  async function library() {
    const id: Record<string, number> = {};
    for (const [n, t] of [["a", "2020-01-01"], ["b", "2020-01-02"], ["c", "2020-01-03"], ["d", "2020-01-04"]]) id[n] = await seed(n, { takenAt: `${t}T00:00:00Z`, path: `/Trips/${n}.jpg` });
    await modelSaid(id.a, ["dog", "beach"]);
    await modelSaid(id.b, ["dog"]);
    await modelSaid(id.c, ["dog park", "beach"]);
    await tag([id.d], { add: ["dog", "beach"] });
    return id;
  }

  it("is exact, ANDs repeated tags, and does not count what a person took off", async () => {
    const id = await library();
    expect(await listed("tag=dog")).toEqual([id.d, id.b, id.a]); // "dog park" is another tag
    expect(await listed("tag=do")).toEqual([]);
    expect(await listed("tag=dog%20park")).toEqual([id.c]);
    expect(await listed("tag=dog&tag=beach")).toEqual([id.d, id.a]);
    expect(await listed("tag=dog&tag=beach&tag=nothing")).toEqual([]);
    expect(await listed("tag=dog&tag=dog")).toEqual([id.d, id.b, id.a]);
    expect(await listed("tag=")).toHaveLength(4); // an empty one asks for nothing
    await tag([id.a], { remove: ["dog"] });
    expect(await listed("tag=dog")).toEqual([id.d, id.b]);
    expect(await listed("tag=dog&tag=beach")).toEqual([id.d]);
    // Besides the other filters, and the text search still works as it did.
    expect(await listed("tag=beach&from=2020-01-02")).toEqual([id.d, id.c]);
    expect(await listed("q=dog&in=tags")).toEqual([id.d, id.c, id.b]);
    // At most ten tags are taken; more are dropped, as prefixes are.
    expect(await listed(`tag=beach&${Array.from({ length: 12 }, () => "tag=beach").join("&")}`)).toEqual([id.d, id.c, id.a]);
    expect((await call("GET", `/api/photos?${Array.from({ length: 12 }, (_, i) => `tag=t${i}`).join("&")}`, undefined, viewer.cookie)).status).toBe(200);
    expect((await call("GET", `/api/photos?tag=${"x".repeat(81)}`, undefined, viewer.cookie)).status).toBe(400);
  });

  it("applies to the faces, the map and the people too", async () => {
    const id = await library();
    await libraryRows("UPDATE photos SET lat = 10, lon = 20 WHERE id IN (?, ?)", id.a, id.c);
    const f = { a: (await findFaces(id.a, [face(0)]))[0], b: (await findFaces(id.b, [face(1)]))[0] };
    const mum = (await J(await call("PATCH", "/api/faces", { ids: [f.a], newPerson: "Mum" }, ed.cookie))).person.id as number;
    await call("PATCH", "/api/faces", { ids: [f.b], newPerson: "Dad" }, ed.cookie);
    const faces = (await J(await call("GET", "/api/faces?tag=beach", undefined, viewer.cookie))) as FacesResponse;
    expect(faces.faces.map((x) => x.id)).toEqual([f.a]);
    const map = (await J(await call("GET", "/api/map?zoom=3&tag=dog", undefined, viewer.cookie))) as MapResponse;
    expect(map.total).toBe(1);
    expect(((await J(await call("GET", "/api/map?zoom=3&tag=beach", undefined, viewer.cookie))) as MapResponse).total).toBe(2);
    const people = (await J(await call("GET", "/api/people?tag=beach", undefined, viewer.cookie))) as PeopleResponse;
    expect(people.people.map((p) => [p.name, p.faces])).toEqual([["Mum", 1]]);
    expect(people.people[0].id).toBe(mum);
  });
});

describe("GET /api/tags", () => {
  it("lists visible tags by prefix with the photos that have them, most used first, shown photos only", async () => {
    const [a, b, c, d] = [await seed("a"), await seed("b"), await seed("c"), await seed("d")];
    await modelSaid(a, ["dog", "dog park"]);
    await modelSaid(b, ["dog", "dolphin"]);
    await tag([c, d], { add: ["dog", "dolphin", "dolphin"] });
    await tag([c], { add: ["dolphin"] });
    expect(await tags("do")).toEqual([{ tag: "dog", photos: 4 }, { tag: "dolphin", photos: 3 }, { tag: "dog park", photos: 1 }]);
    expect(await tags("DOG ")).toEqual([{ tag: "dog", photos: 4 }, { tag: "dog park", photos: 1 }]);
    expect(await tags("dog p")).toEqual([{ tag: "dog park", photos: 1 }]);
    expect(await tags("zebra")).toEqual([]);
    // A removal, a photo in the bin and a photo gone from Dropbox do not count.
    await tag([a], { remove: ["dog"] });
    await libraryRows("UPDATE photos SET trashed_at = '2026-01-01T00:00:00Z' WHERE id = ?", c);
    await libraryRows("UPDATE photos SET deleted_at = '2026-01-01T00:00:00Z' WHERE id = ?", d);
    expect(await tags("dog")).toEqual([{ tag: "dog", photos: 1 }, { tag: "dog park", photos: 1 }]);
    // Anyone signed in may read it.
    expect((await call("GET", "/api/tags?q=dog")).status).toBe(401);
  });

  it("lists at most fifty, and wildcards in the prefix are only characters", async () => {
    const a = await seed("a");
    await tag([a], { add: Array.from({ length: 20 }, (_, i) => `x${i}`) });
    await tag([a], { add: Array.from({ length: 20 }, (_, i) => `x${i + 20}`) });
    await tag([a], { add: Array.from({ length: 20 }, (_, i) => `x${i + 40}`) });
    expect(await tags("x")).toHaveLength(50);
    expect(await tags("%")).toEqual([]);
  });
});

describe("a photo that is purged", () => {
  it("takes its tags with it", async () => {
    const a = await seed("a");
    const b = await seed("b");
    await tag([a, b], { add: ["x"] });
    await libraryRows("DELETE FROM photos WHERE id = ?", a);
    expect(await libraryRows("SELECT photo_id FROM photo_tags")).toEqual([{ photo_id: b }]);
  });
});

describe("tags made before the table", () => {
  const env = workerEnv as Env;
  // The Library as a database from before photo_tags would be: the tags are only the JSON in the photos' column.
  async function old(f: (lib: Library, state: DurableObjectState) => Promise<void>) {
    await runInDurableObject(libraryStub(), async (_l: Library, state) => {
      const sql = state.storage.sql;
      await state.storage.deleteAlarm();
      sql.exec("DROP TRIGGER photo_tags_delete");
      sql.exec("DROP TABLE photo_tags");
      const lib = new Library(state, env);
      await f(lib, state);
      await state.storage.deleteAlarm();
    });
  }
  const migrated = (state: DurableObjectState) => state.storage.sql.exec("SELECT 1 FROM sync_state WHERE key = 'tags_backfill'").toArray().length === 0;
  const wait = async (state: DurableObjectState) => {
    for (let i = 0; i < 200 && !migrated(state); i++) await new Promise((r) => setTimeout(r, 20));
  };

  it("become the model's tags, a unit of photos at a time, by the alarm", async () => {
    const a = await seed("a");
    const b = await seed("b");
    const c = await seed("c");
    await libraryRows("UPDATE photos SET tags = ? WHERE id = ?", '["dog","birthday cake"]', a);
    await libraryRows("UPDATE photos SET tags = ? WHERE id = ?", '[]', b);
    await old(async (lib, state) => {
      await new Promise((r) => setTimeout(r, 20)); // the constructor's migration runs behind blockConcurrencyWhile
      await lib.alarm(); // the copy is the alarm's work, a unit at a time; the constructor only asks for it
      await wait(state);
      expect(migrated(state)).toBe(true);
    });
    expect(await rows(a)).toEqual([{ tag: "birthday cake", source: "model", removed: 0 }, { tag: "dog", source: "model", removed: 0 }]);
    expect(await rows(b)).toEqual([]);
    expect(await rows(c)).toEqual([]);
    expect(await cache(a)).toBe('["dog","birthday cake"]'); // the old column is not rewritten by the copy
    expect(await listed("tag=dog")).toEqual([a]);
    expect(await tags("birth")).toEqual([{ tag: "birthday cake", photos: 1 }]);
    // Starting again asks for nothing more.
    await runInDurableObject(libraryStub(), async (_l: Library, state) => {
      new Library(state, env);
      await new Promise((r) => setTimeout(r, 20));
      expect(migrated(state)).toBe(true);
      await state.storage.deleteAlarm();
    });
  });

  it("are not lost from a photo a person edits before the alarm has copied them", async () => {
    const a = await seed("a");
    await libraryRows("UPDATE photos SET tags = ? WHERE id = ?", '["dog"]', a);
    await old(async (lib, state) => {
      await new Promise((r) => setTimeout(r, 20));
      // Back to before the alarm's copy.
      state.storage.sql.exec("DELETE FROM photo_tags");
      state.storage.sql.exec("INSERT OR REPLACE INTO sync_state (key, value) VALUES ('tags_backfill', '{\"at\":0,\"max\":1000000}')");
      expect(lib.tagPhotos([a], ["puppy"], []).ids).toEqual([a]);
      expect(state.storage.sql.exec("SELECT tags FROM photos WHERE id = ?", a).one().tags).toBe('["dog","puppy"]');
      await lib.alarm();
      await wait(state);
    });
    expect(await rows(a)).toEqual([{ tag: "dog", source: "model", removed: 0 }, { tag: "puppy", source: "user", removed: 0 }]);
  });
});
