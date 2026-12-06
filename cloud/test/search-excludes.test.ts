import { beforeEach, describe, expect, it } from "vitest";
import { call, libraryRows, reset, signIn } from "./helpers";
import { face, findFaces, seed } from "./runner-helpers";

let owner: { cookie: string };
beforeEach(async () => {
  await reset();
  owner = await signIn("Owner", "owner");
});
const J = (r: Response) => r.json() as Promise<any>;

// Photos by path; the ones under /Pics/Private and /Pics/Private/Deep, each with one face.
async function library() {
  const ids: Record<string, number> = {};
  const faces: Record<string, number> = {};
  const spec: [string, string, number][] = [
    ["a", "/Pics/a.jpg", 0], ["b", "/Pics/Trip/b.jpg", 1], ["c", "/Pics/Private/c.jpg", 2],
    ["d", "/Pics/Private/Deep/d.jpg", 2], ["e", "/Pics/Trip/Private/e.jpg", 1], ["f", "/Pics/Privateer/f.jpg", 0],
  ];
  for (const [name, path, axis] of spec) {
    ids[name] = await seed(name, { path });
    faces[name] = (await findFaces(ids[name], [face(axis)]))[0];
  }
  return { ids, faces };
}

const put = (prefixes: unknown) => call("PUT", "/api/search-excludes", { prefixes }, owner.cookie);
const get = async (path: string, query = "") => J(await call("GET", `${path}${query}`, undefined, owner.cookie));
const names = (photos: { path: string }[]) => photos.map((p) => p.path.split("/").pop()).sort();

describe("search excludes", () => {
  it("validates the list, owner only", async () => {
    expect((await put([3])).status).toBe(400);
    expect((await put(["/"])).status).toBe(400);
    expect((await call("PUT", "/api/search-excludes", {}, owner.cookie)).status).toBe(400);
    const ed = await signIn("Ed", "editor");
    expect((await call("PUT", "/api/search-excludes", { prefixes: [] }, ed.cookie)).status).toBe(403);
    expect((await call("GET", "/api/search-excludes", undefined, ed.cookie)).status).toBe(403);
  });

  it("counts each prefix and, once, the photos under any of them", async () => {
    await library();
    expect(await get("/api/search-excludes")).toEqual({ excludes: [], photos: 0 });
    const res = await J(await put(["/Pics/Private/", "/pics/private/deep", "/Pics/Private"]));
    expect(res).toEqual({
      excludes: [{ path: "/pics/private", photos: 2 }, { path: "/pics/private/deep", photos: 1 }],
      photos: 2,
    });
    expect(await get("/api/search-excludes")).toEqual(res);
  });

  it("leaves the photos indexed but out of every list unless asked", async () => {
    const { faces } = await library();
    await put(["/Pics/Private", "/Pics/Trip/Private"]);
    expect(await libraryRows("SELECT COUNT(*) AS n FROM photos WHERE deleted_at IS NULL")).toEqual([{ n: 6 }]);
    expect(names((await get("/api/photos")).photos)).toEqual(["a.jpg", "b.jpg", "f.jpg"]);
    expect(names((await get("/api/photos", "?excluded=1")).photos)).toEqual(["a.jpg", "b.jpg", "c.jpg", "d.jpg", "e.jpg", "f.jpg"]);
    expect(names((await get("/api/photos", "?prefix=/Pics/Private")).photos)).toEqual([]);
    expect((await get("/api/faces")).faces).toHaveLength(3);
    expect((await get("/api/faces", "?excluded=1")).faces.map((f: any) => f.id).sort()).toEqual(Object.values(faces).sort());
    // Text search too.
    expect(names((await get("/api/photos", "?q=private")).photos)).toEqual(["f.jpg"]);
    expect(names((await get("/api/photos", "?q=private&excluded=1")).photos)).toEqual(["c.jpg", "d.jpg", "e.jpg", "f.jpg"]);
  });

  it("lists only the people with a visible face, counted on visible photos", async () => {
    const { faces } = await library();
    const ed = await signIn("Ed", "editor");
    const mk = async (face: number, name: string) => (await J(await call("PATCH", `/api/faces/${face}`, { newPerson: name }, ed.cookie))).person.id;
    const mum = await mk(faces.a, "Mum");
    await call("PATCH", "/api/faces", { ids: [faces.f], personId: mum }, ed.cookie);
    const ghost = await mk(faces.c, "Ghost");
    await call("PATCH", "/api/faces", { ids: [faces.d], personId: ghost }, ed.cookie);
    const dad = await mk(faces.b, "Dad");
    await call("PATCH", "/api/faces", { ids: [faces.e], personId: dad }, ed.cookie);
    const people = async (query = "") => Object.fromEntries((await get("/api/people", query)).people.map((p: any) => [p.name, p.faces]));

    expect(await people()).toEqual({ Mum: 2, Ghost: 2, Dad: 2 });
    await put(["/Pics/Private", "/Pics/Trip/Private"]);
    expect(await people()).toEqual({ Mum: 2, Dad: 1 });
    expect(await people("?prefix=/Pics")).toEqual({ Mum: 2, Dad: 1 });
    expect(await people("?excluded=1")).toEqual({ Mum: 2, Ghost: 2, Dad: 2 });
    expect(await people("?prefix=/Pics&excluded=1")).toEqual({ Mum: 2, Ghost: 2, Dad: 2 });
    await put([]);
    expect(await people()).toEqual({ Mum: 2, Ghost: 2, Dad: 2 });
  });

  it("counts folders without the excluded photos, and omits the ones left empty", async () => {
    await library();
    await put(["/Pics/Private", "/Pics/Trip/Private"]);
    const folder = (r: any) => Object.fromEntries(r.folders.map((f: any) => [f.name, f.photos]));
    const root = await get("/api/folders");
    expect(root).toMatchObject({ prefix: "", photos: 3 });
    expect(folder(root)).toEqual({ Pics: 3 });
    const pics = await get("/api/folders", "?prefix=/Pics");
    expect(pics.photos).toBe(3);
    expect(folder(pics)).toEqual({ Privateer: 1, Trip: 1 });
    expect(await get("/api/folders", "?prefix=/Pics/Private")).toMatchObject({ photos: 0, folders: [] });
    expect(await get("/api/folders", "?prefix=/Pics/Trip")).toMatchObject({ photos: 1, folders: [] });

    const all = await get("/api/folders", "?excluded=1");
    expect(all.photos).toBe(6);
    const picsAll = await get("/api/folders", "?prefix=/Pics&excluded=1");
    expect(picsAll.photos).toBe(6);
    expect(folder(picsAll)).toEqual({ Private: 2, Privateer: 1, Trip: 2 });
  });

  it("brings everything back when the prefix is removed", async () => {
    await library();
    await put(["/Pics"]);
    expect((await get("/api/photos")).photos).toEqual([]);
    expect(await get("/api/folders")).toMatchObject({ photos: 0, folders: [] });
    await put([]);
    expect((await get("/api/photos")).photos).toHaveLength(6);
    expect(await get("/api/folders")).toMatchObject({ photos: 6 });
  });
});
