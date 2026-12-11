import { beforeEach, describe, expect, it } from "vitest";
import type { Album, AlbumsResponse, FacesResponse, MapResponse, PeopleResponse, PhotoDetail, PhotosResponse } from "../src/shared/types";
import { ALBUM, apiQuery, browseUrl, filtersOf, noFilters, parseSearch, PHOTOS, storedFilter } from "../src/client/filters";
import { runInDurableObject } from "cloudflare:test";
import type { Library } from "../src/worker/library";
import { call, J, libraryRows, libraryStub, reset, signIn } from "./helpers";
import { face, findFaces, seed } from "./runner-helpers";

let ed: { cookie: string; id: string };
let viewer: { cookie: string; id: string };
beforeEach(async () => {
  await reset();
  ed = await signIn("Ed", "editor");
  viewer = await signIn("Vi", "viewer");
});

const make = async (body: Record<string, unknown>, cookie = ed.cookie) => (await call("POST", "/api/albums", body, cookie));
const made = async (body: Record<string, unknown>) => (await J(await make(body))) as Album;
const get = async (id: number) => (await J(await call("GET", `/api/albums/${id}`, undefined, viewer.cookie))) as Album;
const photos = async (query: string) => ((await J(await call("GET", `/api/photos?${query}`, undefined, viewer.cookie))) as PhotosResponse).photos.map((p) => p.id);
const trash = (ids: number[]) => libraryRows("UPDATE photos SET trashed_at = '2026-01-01T00:00:00Z' WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(ids));
const rows = (tag: string) => libraryRows<{ photo_id: number }>("SELECT photo_id FROM photo_tags WHERE tag = ? ORDER BY photo_id", tag).then((r) => r.map((x) => x.photo_id));
const day = (n: number) => `2020-01-${String(n).padStart(2, "0")}T00:00:00Z`;
// Photos a..e taken on January 1..5 (a is the oldest), the first three in /Trips.
async function five(): Promise<number[]> {
  const ids: number[] = [];
  for (const [i, n] of ["a", "b", "c", "d", "e"].entries()) ids.push(await seed(n, { takenAt: day(i + 1), path: `/${i < 3 ? "Trips" : "Home"}/${n}.jpg` }));
  return ids;
}

describe("creating albums", () => {
  it("makes a simple album with its own hidden tag, and puts photoIds in it", async () => {
    const [a, b, c] = await five();
    const album = await made({ name: "  Summer   trip ", description: " The long one ", photoIds: [a, c] });
    expect(album).toMatchObject({ name: "Summer trip", description: "The long one", filter: `tag=album_${album.id}`, simple: true, photos: 2, coverPhotoId: a });
    expect(album.coverThumb).toEqual({ dropboxId: "id:a", thumbVersion: expect.any(String) });
    expect(await rows(`album_${album.id}`)).toEqual([a, c]);
    expect(await photos(`album=${album.id}`)).toEqual([c, a]);
    expect(await get(album.id)).toEqual(album);
    // An empty one, with no cover.
    const empty = await made({ name: "Empty" });
    expect(empty).toMatchObject({ photos: 0, coverPhotoId: null, coverThumb: null, simple: true, description: null });
    expect(await photos(`album=${empty.id}`)).toEqual([]);
    expect(b).toBeGreaterThan(0);
  });

  it("makes a filter album with a canonical filter, live as photos come to match", async () => {
    const [a, b, c, d] = await five();
    const album = await made({ name: "Trips", filter: "to=2020-01-03&prefix=/Trips&sort=added&limit=5&cursor=x&person=3&faces=1&photo=2&in=tags&tag=b&tag=a&prefix=/Trips" });
    expect(album).toMatchObject({ simple: false, filter: "to=2020-01-03&prefix=%2FTrips&tag=a&tag=b" });
    expect(album.photos).toBe(0);
    const same = await made({ name: "Same", filter: "tag=b&tag=a&to=2020-01-03&prefix=%2FTrips" });
    expect(same.filter).toBe(album.filter);
    const trips = await made({ name: "In trips", filter: "prefix=/Trips" });
    expect(trips.photos).toBe(3);
    expect(await photos(`album=${trips.id}`)).toEqual([c, b, a]);
    // A new photo that matches appears on its own.
    const f = await seed("f", { takenAt: day(6), path: "/Trips/f.jpg" });
    expect((await get(trips.id)).photos).toBe(4);
    expect(await photos(`album=${trips.id}`)).toEqual([f, c, b, a]);
    expect(d).toBeGreaterThan(0);
  });

  it("refuses an empty filter, an album in a filter, bad filters, bad names and a viewer", async () => {
    for (const filter of ["", "sort=added&limit=3", "album=2", "tag=x&album=2", "people=a", "box=1,2", "mode=any", "q=%20", "from=junk", "q=%22%22"]) {
      expect((await make({ name: "x", filter })).status, filter).toBe(400);
    }
    expect((await make({ name: "x", filter: 5 })).status).toBe(400);
    for (const name of [undefined, "", "   ", 5, "x".repeat(101)]) expect((await make({ name })).status).toBe(400);
    expect((await make({ name: "x", description: "d".repeat(2001) })).status).toBe(400);
    expect((await make({ name: "x", description: 4 })).status).toBe(400);
    expect((await make({ name: "x", filter: "tag=a", photoIds: [1] })).status).toBe(400);
    expect((await make({ name: "x", photoIds: [0] })).status).toBe(400);
    expect((await make({ name: "x" }, viewer.cookie)).status).toBe(403);
    expect((await call("POST", "/api/albums", { name: "x" })).status).toBe(401);
    expect(((await J(await call("GET", "/api/albums", undefined, viewer.cookie))) as AlbumsResponse).albums).toEqual([]);
  });

  it("lists every album by name for any user", async () => {
    await made({ name: "beta" });
    await made({ name: "Alpha", filter: "tag=x" });
    const list = (await J(await call("GET", "/api/albums", undefined, viewer.cookie))) as AlbumsResponse;
    expect(list.albums.map((a) => a.name)).toEqual(["Alpha", "beta"]);
    expect(list.albums.map((a) => a.simple)).toEqual([false, true]);
    expect((await call("GET", "/api/albums/999", undefined, viewer.cookie)).status).toBe(404);
  });
});

describe("album as a filter", () => {
  it("joins the request's own filter, and an unknown album keeps nothing, on every list", async () => {
    const [a, b, c, d] = await five();
    const album = await made({ name: "Mixed", photoIds: [a, b, d] });
    expect(await photos(`album=${album.id}&prefix=/Trips`)).toEqual([b, a]);
    expect(await photos(`album=${album.id}&from=2020-01-02&to=2020-01-04`)).toEqual([b]);
    expect(await photos(`album=${album.id}&tag=album_${album.id}`)).toEqual([d, b, a]);
    expect(await photos(`album=${album.id}&tag=nothing`)).toEqual([]);
    const live = await made({ name: "Live", filter: "from=2020-01-02" });
    expect(await photos(`album=${live.id}&prefix=/Trips`)).toEqual([c, b]);
    expect(await photos("album=999")).toEqual([]);
    expect((await call("GET", "/api/photos?album=abc", undefined, viewer.cookie)).status).toBe(400);
    // Faces, the map and the people counts.
    await findFaces(a, [face(0)]);
    await findFaces(b, [face(1)]);
    await findFaces(c, [face(2)]);
    await libraryRows("UPDATE photos SET lat = 1, lon = 1 WHERE id IN (?, ?)", a, c);
    // One person on all three photos: counted on the album's two.
    const [person] = await libraryRows<{ id: number }>("INSERT INTO people (name) VALUES ('Pat') RETURNING id");
    await libraryRows("UPDATE faces SET person_id = ?, assigned_by = 'user'", person.id);
    const faces = (await J(await call("GET", `/api/faces?album=${album.id}`, undefined, viewer.cookie))) as FacesResponse;
    expect(faces.photos.map((p) => p.id)).toEqual([b, a]);
    expect(((await J(await call("GET", "/api/faces?album=999", undefined, viewer.cookie))) as FacesResponse).faces).toEqual([]);
    const map = (await J(await call("GET", `/api/map?zoom=2&album=${album.id}`, undefined, viewer.cookie))) as MapResponse;
    expect(map.total).toBe(1);
    expect(((await J(await call("GET", "/api/map?zoom=2&album=999", undefined, viewer.cookie))) as MapResponse).total).toBe(0);
    const people = (await J(await call("GET", `/api/people?album=${album.id}&hidden=1`, undefined, viewer.cookie))) as PeopleResponse;
    expect(people.people.reduce((n, p) => n + p.faces, 0)).toBe(2);
    expect(((await J(await call("GET", "/api/people?hidden=1", undefined, viewer.cookie))) as PeopleResponse).people[0].faces).toBe(3);
    expect(((await J(await call("GET", "/api/people?album=999&hidden=1", undefined, viewer.cookie))) as PeopleResponse).people).toEqual([]);
  });

  it("shows the photos under the search excludes only in an album that asks for them, or a simple one", async () => {
    const [a, b] = await five();
    await libraryRows("INSERT OR IGNORE INTO search_excludes (prefix) VALUES ('/trips')");
    const simple = await made({ name: "S", photoIds: [a, b] });
    const live = await made({ name: "L", filter: "from=2020-01-01" });
    const loud = await made({ name: "Loud", filter: "from=2020-01-01&excluded=1" });
    expect(await photos(`album=${simple.id}`)).toEqual([b, a]);
    expect((await photos(`album=${live.id}`)).includes(a)).toBe(false);
    expect((await photos(`album=${loud.id}`)).includes(a)).toBe(true);
    expect((await photos(`album=${live.id}&excluded=1`)).includes(a)).toBe(true);
  });
});

describe("oldest first", () => {
  it("lists ascending by every sort key, paging with the cursor through ties without gaps or duplicates", async () => {
    // Ties on the best date, and some photos with no EXIF date.
    const ids: number[] = [];
    for (let i = 0; i < 9; i++) ids.push(await seed(`p${i}`, { takenAt: day(1 + Math.floor(i / 3)) }));
    for (const sort of ["taken", "added", "media_info"]) {
      const all: number[] = [];
      let cursor = "";
      for (let page = 0; page < 10; page++) {
        const r = (await J(await call("GET", `/api/photos?order=asc&sort=${sort}&limit=4${cursor}`, undefined, viewer.cookie))) as PhotosResponse;
        all.push(...r.photos.map((p) => p.id));
        if (!r.nextCursor) break;
        cursor = `&cursor=${encodeURIComponent(r.nextCursor)}`;
      }
      const down = await photos(`sort=${sort}&limit=100`);
      expect(all, sort).toHaveLength(9);
      expect(new Set(all).size).toBe(9);
      expect(all, sort).toEqual((await photos(`order=asc&sort=${sort}&limit=100`)));
      expect(all, sort).toEqual([...down].reverse());
    }
    // The oldest are first.
    expect((await photos("order=asc&limit=3"))).toEqual(ids.slice(0, 3).sort((x, y) => x - y));
    expect(await photos("order=desc&limit=100")).toEqual(await photos("limit=100"));
    expect((await call("GET", "/api/photos?order=sideways", undefined, viewer.cookie)).status).toBe(400);
  });

  it("orders the faces the same way, a photo's faces together by face id", async () => {
    const [a, b, c] = await five();
    for (const p of [a, b, c]) await findFaces(p, [face(0), face(1)]);
    const walk = async (order: string) => {
      const all: number[] = [];
      let cursor = "";
      for (let page = 0; page < 10; page++) {
        const r = (await J(await call("GET", `/api/faces?${order}&limit=2${cursor}`, undefined, viewer.cookie))) as FacesResponse;
        all.push(...r.faces.map((f) => f.photoId));
        if (!r.nextCursor) break;
        cursor = `&cursor=${encodeURIComponent(r.nextCursor)}`;
      }
      return all;
    };
    expect(await walk("order=asc")).toEqual([a, a, b, b, c, c]);
    expect(await walk("")).toEqual([c, c, b, b, a, a]);
  });
});

describe("the cover", () => {
  it("is the chosen photo while it is shown and in the album, else the oldest", async () => {
    const [a, b, c, d] = await five();
    const album = await made({ name: "Cover", photoIds: [b, c] });
    expect((await get(album.id)).coverPhotoId).toBe(b);
    // A newer photo arriving does not change the fallback.
    await call("POST", `/api/albums/${album.id}/photos`, { add: [a] }, ed.cookie);
    expect((await get(album.id)).coverPhotoId).toBe(a);
    const patch = (body: Record<string, unknown>, cookie = ed.cookie) => call("PATCH", `/api/albums/${album.id}`, body, cookie);
    expect(((await J(await patch({ coverPhotoId: c }))) as Album).coverPhotoId).toBe(c);
    expect((await get(album.id)).coverPhotoId).toBe(c);
    // Not in the album, or not a photo: refused, and the cover stays.
    expect((await patch({ coverPhotoId: d })).status).toBe(400);
    expect((await patch({ coverPhotoId: 999 })).status).toBe(400);
    expect((await patch({ coverPhotoId: "x" })).status).toBe(400);
    expect((await get(album.id)).coverPhotoId).toBe(c);
    // Chosen, then trashed: the oldest again; and back when it is restored.
    await trash([c]);
    expect((await get(album.id)).coverPhotoId).toBe(a);
    expect((await patch({ coverPhotoId: c })).status).toBe(400);
    await libraryRows("UPDATE photos SET trashed_at = NULL WHERE id = ?", c);
    expect((await get(album.id)).coverPhotoId).toBe(c);
    // Chosen, then no longer in the album: the oldest.
    await call("POST", `/api/albums/${album.id}/photos`, { remove: [c] }, ed.cookie);
    expect((await get(album.id)).coverPhotoId).toBe(a);
    await call("POST", `/api/albums/${album.id}/photos`, { add: [c] }, ed.cookie);
    expect((await get(album.id)).coverPhotoId).toBe(c); // the choice was kept
    // Cleared.
    expect(((await J(await patch({ coverPhotoId: null }))) as Album).coverPhotoId).toBe(a);
    // A filter album's cover stops matching when its filter changes.
    const live = await made({ name: "Live", filter: "prefix=/Trips" });
    await call("PATCH", `/api/albums/${live.id}`, { coverPhotoId: b }, ed.cookie);
    expect((await get(live.id)).coverPhotoId).toBe(b);
    await call("PATCH", `/api/albums/${live.id}`, { filter: "prefix=/Home" }, ed.cookie);
    expect((await get(live.id)).coverPhotoId).toBe(d);
  });

  it("counts the shown photos only", async () => {
    const [a, b, c] = await five();
    const album = await made({ name: "Counted", photoIds: [a, b, c] });
    await trash([b]);
    expect((await get(album.id)).photos).toBe(2);
    await libraryRows("UPDATE photos SET deleted_at = '2026-01-01T00:00:00Z' WHERE id = ?", c);
    expect((await get(album.id)).photos).toBe(1);
    await trash([a]);
    expect(await get(album.id)).toMatchObject({ photos: 0, coverPhotoId: null });
  });
});

describe("changing albums", () => {
  it("renames, describes and re-filters, and keeps a simple album's filter fixed", async () => {
    const [a] = await five();
    const simple = await made({ name: "S", photoIds: [a] });
    const live = await made({ name: "L", filter: "tag=x" });
    const patch = (id: number, body: Record<string, unknown>, cookie = ed.cookie) => call("PATCH", `/api/albums/${id}`, body, cookie);
    expect(await J(await patch(simple.id, { name: " Renamed ", description: "" }))).toMatchObject({ name: "Renamed", description: null });
    expect(await J(await patch(live.id, { description: "About", filter: "tag=y&tag=x&sort=gps" }))).toMatchObject({ description: "About", filter: "tag=x&tag=y" });
    expect((await patch(simple.id, { filter: "tag=x" })).status).toBe(400);
    expect((await patch(live.id, { filter: "album=1" })).status).toBe(400);
    expect((await patch(live.id, { filter: "" })).status).toBe(400);
    expect((await patch(live.id, { filter: `tag=album_${live.id}` })).status).toBe(400);
    expect((await patch(live.id, { name: "" })).status).toBe(400);
    expect((await patch(999, { name: "x" })).status).toBe(404);
    expect((await patch(live.id, { name: "x" }, viewer.cookie)).status).toBe(403);
    expect((await get(live.id)).name).toBe("L");
  });

  it("adds and removes photos of a simple album, and tells which changed", async () => {
    const [a, b, c] = await five();
    const album = await made({ name: "S" });
    const photosOf = (body: Record<string, unknown>, cookie = ed.cookie, id = album.id) => call("POST", `/api/albums/${id}/photos`, body, cookie);
    expect(await J(await photosOf({ add: [a, b, 999] }))).toEqual({ added: [a, b], removed: [] });
    expect(await J(await photosOf({ add: [c], remove: [a, c] }))).toEqual({ added: [c], removed: [a, c] });
    expect(await rows(`album_${album.id}`)).toEqual([b]);
    await trash([b]);
    expect(await J(await photosOf({ remove: [b] }))).toEqual({ added: [], removed: [b] }); // a photo in the bin is still changed
    expect((await photosOf({}, ed.cookie)).status).toBe(400);
    expect((await photosOf({ add: [] })).status).toBe(400);
    expect((await photosOf({ add: Array.from({ length: 201 }, (_, i) => i + 1) })).status).toBe(400);
    expect((await photosOf({ add: [a] }, viewer.cookie)).status).toBe(403);
    expect((await photosOf({ add: [a] }, ed.cookie, 999)).status).toBe(404);
    // A simple album keeps no hiding row.
    await photosOf({ add: [a] });
    await photosOf({ remove: [a] });
    expect(await rows(`suppress_${album.id}`)).toEqual([]);
    expect(await J(await photosOf({ drop: [a, b] }))).toEqual({ added: [], removed: [a, b] });
  });

  it("deletes a simple album with its tag rows and never a photo, and a filter album without touching tags", async () => {
    const [a, b] = await five();
    const album = await made({ name: "S", photoIds: [a, b] });
    const other = await made({ name: "O", photoIds: [a] });
    expect((await call("DELETE", `/api/albums/${album.id}`, undefined, viewer.cookie)).status).toBe(403);
    expect(await rows(`album_${album.id}`)).toEqual([a, b]);
    expect(await J(await call("DELETE", `/api/albums/${album.id}`, undefined, ed.cookie))).toEqual({ ok: true });
    expect(await rows(`album_${album.id}`)).toEqual([]);
    expect(await rows(`album_${other.id}`)).toEqual([a]);
    expect((await call("GET", `/api/albums/${album.id}`, undefined, viewer.cookie)).status).toBe(404);
    expect((await call("DELETE", `/api/albums/${album.id}`, undefined, ed.cookie)).status).toBe(404);
    expect(await photos("limit=100")).toHaveLength(5);
    expect(await photos(`album=${album.id}`)).toEqual([]);
    const live = await made({ name: "L", filter: `tag=album_${other.id}` });
    await call("DELETE", `/api/albums/${live.id}`, undefined, ed.cookie);
    expect(await rows(`album_${other.id}`)).toEqual([a]);
  });
});

describe("hand changes to an album with a filter", () => {
  const photosOf = (id: number, body: Record<string, unknown>, cookie = ed.cookie) => call("POST", `/api/albums/${id}/photos`, body, cookie);
  const detail = async (id: number, query = "") => (await J(await call("GET", `/api/photos/${id}${query}`, undefined, viewer.cookie))) as PhotoDetail;

  it("shows a photo added by hand and hides a matching one, in the order, and brings it back", async () => {
    const [a, b, c, d, e] = await five();
    const live = await made({ name: "Trips", filter: "prefix=/Trips" });
    expect(await photos(`album=${live.id}`)).toEqual([c, b, a]);
    // Hand-add a photo the filter does not match.
    expect(await J(await photosOf(live.id, { add: [e] }))).toEqual({ added: [e], removed: [] });
    expect(await photos(`album=${live.id}`)).toEqual([e, c, b, a]);
    expect(await rows(`album_${live.id}`)).toEqual([e]);
    expect(await rows(`suppress_${live.id}`)).toEqual([]);
    // Taking it out again leaves a hiding row, which is harmless for a photo the filter never matched.
    expect(await J(await photosOf(live.id, { remove: [e, b] }))).toEqual({ added: [], removed: [b, e] });
    expect(await photos(`album=${live.id}`)).toEqual([c, a]);
    expect(await rows(`album_${live.id}`)).toEqual([]);
    expect(await rows(`suppress_${live.id}`)).toEqual([b, e]);
    // Add shows b again, and a photo hidden once and added is in.
    expect(await J(await photosOf(live.id, { add: [b, d] }))).toEqual({ added: [b, d], removed: [] });
    expect(await photos(`album=${live.id}`)).toEqual([d, c, b, a]);
    expect(await rows(`suppress_${live.id}`)).toEqual([e]);
    expect(await rows(`album_${live.id}`)).toEqual([b, d]);
    // A drop forgets an add without hiding what the filter matches.
    await photosOf(live.id, { drop: [b, d] });
    expect(await photos(`album=${live.id}`)).toEqual([c, b, a]);
    // The stored filter is untouched.
    expect((await get(live.id)).filter).toBe("prefix=%2FTrips");
  });

  it("counts, picks the cover and joins other filters under the same rule", async () => {
    const [a, b, c, d] = await five();
    const live = await made({ name: "Trips", filter: "prefix=/Trips" });
    await photosOf(live.id, { add: [d], remove: [a] });
    expect(await get(live.id)).toMatchObject({ photos: 3, coverPhotoId: b });
    expect(await photos(`album=${live.id}&from=2020-01-03`)).toEqual([d, c]);
    expect(await photos(`album=${live.id}&prefix=/Home`)).toEqual([d]);
    expect(await photos(`album=${live.id}&tag=suppress_${live.id}`)).toEqual([]);
    // The cover must be in the album as it now is.
    const patch = (cover: number) => call("PATCH", `/api/albums/${live.id}`, { coverPhotoId: cover }, ed.cookie);
    expect((await patch(a)).status).toBe(400);
    expect((await patch(d)).status).toBe(200);
    expect((await get(live.id)).coverPhotoId).toBe(d);
    // Hiding the chosen cover falls back to the oldest shown, and so does the bin.
    await photosOf(live.id, { remove: [d] });
    expect((await get(live.id)).coverPhotoId).toBe(b);
    await photosOf(live.id, { add: [d] });
    await trash([d]);
    expect(await get(live.id)).toMatchObject({ photos: 2, coverPhotoId: b });
    // Every list follows: faces, the map and the people counts.
    await findFaces(a, [face(0)]);
    await findFaces(b, [face(1)]);
    await findFaces(c, [face(2)]);
    const faces = (await J(await call("GET", `/api/faces?album=${live.id}`, undefined, viewer.cookie))) as FacesResponse;
    expect(faces.photos.map((p) => p.id)).toEqual([c, b]);
    await libraryRows("UPDATE photos SET lat = 1, lon = 1");
    expect(((await J(await call("GET", `/api/map?zoom=2&album=${live.id}`, undefined, viewer.cookie))) as MapResponse).total).toBe(2);
  });

  it("shows a photo added by hand under a search exclude, and a matching one keeps today's rule", async () => {
    const [a, b, , d, e] = await five();
    await libraryRows("INSERT OR IGNORE INTO search_excludes (prefix) VALUES ('/trips')");
    const live = await made({ name: "L", filter: "from=2020-01-01" });
    expect((await photos(`album=${live.id}`)).includes(a)).toBe(false);
    await photosOf(live.id, { add: [a] });
    expect((await photos(`album=${live.id}`)).includes(a)).toBe(true);
    expect((await photos(`album=${live.id}`)).includes(b)).toBe(false);
    expect((await get(live.id)).photos).toBe(3); // d, e and the hand-added a
    // A hidden one under an exclude stays hidden, and the request's other filters still apply.
    await photosOf(live.id, { remove: [e] });
    expect((await photos(`album=${live.id}`)).includes(e)).toBe(false);
    expect(await photos(`album=${live.id}&prefix=/Home`)).toEqual([d]);
    expect(await photos(`album=${live.id}&prefix=/Trips`)).toEqual([a]);
  });

  it("feeds a TV source the same photos", async () => {
    const [a, b, c, d] = await five();
    const live = await made({ name: "L", filter: "prefix=/Trips" });
    await photosOf(live.id, { add: [d], remove: [b] });
    await libraryRows("UPDATE photos SET thumb_state = 'done'");
    const res = await call("GET", `/api/tv/sources/${encodeURIComponent(`album:${live.id}`)}/photos`, undefined, viewer.cookie);
    expect(((await J(res)) as { photos: { id: string }[] }).photos.map((p) => p.id)).toEqual([a, c, d].map(String));
  });

  it("looks the tags up through the photo_tags index, not by scanning the table per photo", async () => {
    await five();
    const live = await made({ name: "L", filter: "prefix=/Trips" });
    const plan = await runInDurableObject(libraryStub(), (l: Library, state) => {
      const f = (l as unknown as { photoFilter: (o: unknown) => { photos: { where: string; args: SqlStorageValue[] } } }).photoFilter({ album: live.id });
      return state.storage.sql.exec(`EXPLAIN QUERY PLAN SELECT photos.id FROM photos WHERE ${f.photos.where}`, ...f.photos.args).toArray().map((r) => String(r.detail));
    });
    expect(plan.join("\n")).toContain("photo_tags_tag");
    expect(plan.some((d) => /^SCAN (photo_tags|t)\b/.test(d))).toBe(false);
  });

  it("clears both tags when the album is deleted", async () => {
    const [a, b] = await five();
    const live = await made({ name: "L", filter: "prefix=/Trips" });
    const other = await made({ name: "O", filter: "prefix=/Trips" });
    await photosOf(live.id, { add: [a], remove: [b] });
    await photosOf(other.id, { remove: [a] });
    expect(await J(await call("DELETE", `/api/albums/${live.id}`, undefined, ed.cookie))).toEqual({ ok: true });
    expect(await rows(`album_${live.id}`)).toEqual([]);
    expect(await rows(`suppress_${live.id}`)).toEqual([]);
    expect(await rows(`suppress_${other.id}`)).toEqual([a]);
  });

  it("lists in the photo's detail the albums it was added to and hidden from, and whether one shows it", async () => {
    const [a, b] = await five();
    const zed = await made({ name: "Zed", filter: "prefix=/Trips" });
    const amy = await made({ name: "Amy", filter: "prefix=/Trips" });
    await photosOf(zed.id, { remove: [a] });
    await photosOf(amy.id, { remove: [a] });
    await photosOf(zed.id, { add: [b] });
    expect(await detail(a)).toMatchObject({ albums: [], hiddenFrom: [{ id: amy.id, name: "Amy" }, { id: zed.id, name: "Zed" }], inAlbum: null });
    expect(await detail(b)).toMatchObject({ albums: [{ id: zed.id, name: "Zed" }], hiddenFrom: [] });
    expect((await detail(a, `?album=${zed.id}`)).inAlbum).toBe(false);
    expect((await detail(b, `?album=${zed.id}`)).inAlbum).toBe(true);
    expect((await detail(b, "?album=999")).inAlbum).toBeNull();
    expect((await call("GET", `/api/photos/${a}?album=x`, undefined, viewer.cookie)).status).toBe(400);
    await photosOf(zed.id, { add: [a] });
    expect((await detail(a)).hiddenFrom).toEqual([{ id: amy.id, name: "Amy" }]);
  });

  it("is for editors, and an album that is not there is 404", async () => {
    const [a] = await five();
    const live = await made({ name: "L", filter: "prefix=/Trips" });
    expect((await photosOf(live.id, { remove: [a] }, viewer.cookie)).status).toBe(403);
    expect((await photosOf(999, { add: [a] })).status).toBe(404);
    expect(await rows(`suppress_${live.id}`)).toEqual([]);
  });
});

describe("a photo's albums", () => {
  it("are the albums it was added to, by name, in the detail", async () => {
    const [a, b] = await five();
    const x = await made({ name: "Zed", photoIds: [a] });
    const y = await made({ name: "Amy", photoIds: [a, b] });
    await made({ name: "Live", filter: "from=2020-01-01" });
    const detail = async (id: number) => ((await J(await call("GET", `/api/photos/${id}`, undefined, viewer.cookie))) as PhotoDetail);
    expect((await detail(a)).albums).toEqual([{ id: y.id, name: "Amy" }, { id: x.id, name: "Zed" }]);
    expect((await detail(b)).albums).toEqual([{ id: y.id, name: "Amy" }]);
    expect((await detail(a)).tags).toEqual([]);
    await call("DELETE", `/api/albums/${x.id}`, undefined, ed.cookie);
    expect((await detail(a)).albums).toEqual([{ id: y.id, name: "Amy" }]);
  });
});

describe("the client's filters", () => {
  it("round-trip the album, the order and what is being edited, and send them to the API", () => {
    const f = { ...noFilters, album: 4, oldest: true, editing: 9 };
    const url = browseUrl("/", PHOTOS, f, false);
    expect(url).toBe("/?album=4&order=asc&editing=9");
    expect(parseSearch(url.split("?")[1], PHOTOS).filters).toEqual(f);
    expect(apiQuery(f)).toBe("limit=200&album=4&order=asc");
    // An album's screen is oldest first: only the other way is written.
    expect(browseUrl("/albums/4", ALBUM, { ...noFilters, oldest: true }, false)).toBe("/albums/4");
    expect(browseUrl("/albums/4", ALBUM, noFilters, false)).toBe("/albums/4?order=desc");
    expect(parseSearch("", ALBUM).filters.oldest).toBe(true);
    expect(parseSearch("?order=desc", ALBUM).filters.oldest).toBe(false);
    expect(parseSearch("?order=asc", PHOTOS).filters.oldest).toBe(true);
    expect(apiQuery(parseSearch("?order=desc", ALBUM).filters)).toBe("limit=200");
    expect(parseSearch("?album=0&editing=x", PHOTOS).filters).toMatchObject({ album: null, editing: null });
  });

  it("store a filter with the API's exclusive `to` and read it back as the inclusive day", () => {
    const f = { ...noFilters, from: "2019-01-01", to: "2019-12-31", prefixes: ["/trips"], tags: ["dog"], sort: "gps", oldest: true, album: 3, editing: 2 };
    const stored = storedFilter(f);
    expect(stored).toBe("from=2019-01-01&to=2020-01-01&prefix=%2Ftrips&tag=dog");
    expect(filtersOf(stored)).toEqual({ ...noFilters, from: "2019-01-01", to: "2019-12-31", prefixes: ["/trips"], tags: ["dog"] });
  });
});
