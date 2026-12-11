import { beforeEach, describe, expect, it } from "vitest";
import type { MapResponse, PhotosResponse } from "../src/shared/types";
import { call, J, libraryRows, reset, signIn } from "./helpers";
import { seed } from "./runner-helpers";

let cookie: string;
beforeEach(async () => {
  await reset();
  cookie = (await signIn("Vi", "viewer")).cookie;
});

// A photo at a position (or with none), taken on `takenAt`.
async function at(name: string, lat: number | null, lon: number | null, takenAt = "2020-01-02T03:04:05Z", path?: string): Promise<number> {
  const id = await seed(name, { takenAt, path });
  await libraryRows("UPDATE photos SET lat = ?, lon = ? WHERE id = ?", lat, lon, id);
  return id;
}
const names = async (query: string) => ((await J(await call("GET", `/api/photos?${query}`, undefined, cookie))) as PhotosResponse).photos.map((p) => p.dropboxId.slice(3)).sort();
const map = async (query: string) => (await J(await call("GET", `/api/map?${query}`, undefined, cookie))) as MapResponse;

describe("the box filter", () => {
  beforeEach(async () => {
    await at("sf", 37.77, -122.42);
    await at("la", 34.05, -118.24);
    await at("tokyo", 35.68, 139.69);
    await at("fiji", -17.7, 178.1);
    await at("samoa", -13.8, -172.1);
    await at("nowhere", null, null);
  });

  it("keeps the photos inside it and never one without a position", async () => {
    expect(await names("box=-123,37,-122,38")).toEqual(["sf"]);
    expect(await names("box=-125,30,-110,40")).toEqual(["la", "sf"]);
    expect(await names("box=-180,-90,180,90")).toEqual(["fiji", "la", "samoa", "sf", "tokyo"]);
    expect(await names("")).toHaveLength(6);
  });

  it("treats a west greater than east as a box across the 180th meridian", async () => {
    expect(await names("box=170,-30,-170,0")).toEqual(["fiji", "samoa"]);
    expect(await names("box=170,-30,180,0")).toEqual(["fiji"]);
  });

  it("combines with the other filters", async () => {
    await at("sf-old", 37.7, -122.4, "2010-01-01T00:00:00Z");
    expect(await names("box=-125,30,-110,40&from=2015-01-01")).toEqual(["la", "sf"]);
    expect(await names("box=-125,30,-110,40&to=2015-01-01")).toEqual(["sf-old"]);
    expect(await names("box=-125,30,-110,40&prefix=/p/la.jpg")).toEqual(["la"]);
  });

  it("is refused unless it is a real box", async () => {
    for (const box of ["1,2,3", "1,2,3,4,5", "a,b,c,d", "1,2,3,", "-181,0,0,0", "0,0,181,0", "0,-91,0,0", "0,0,0,91", "0,10,5,5", "1e2,0,0,0", "NaN,0,0,0", "0,0,0,0,"]) {
      expect((await call("GET", `/api/photos?box=${box}`, undefined, cookie)).status, box).toBe(400);
    }
    expect((await call("GET", "/api/map?zoom=2&box=0,10,5,5", undefined, cookie)).status).toBe(400);
  });

  it("narrows faces and people as well", async () => {
    expect((await call("GET", "/api/faces?box=-125,30,-110,40", undefined, cookie)).status).toBe(200);
    expect((await call("GET", "/api/people?box=-125,30,-110,40", undefined, cookie)).status).toBe(200);
    expect((await call("GET", "/api/faces?box=1,2,3", undefined, cookie)).status).toBe(400);
  });
});

describe("the map", () => {
  it("needs a user and a zoom from 0 to 22", async () => {
    expect((await call("GET", "/api/map?zoom=3")).status).toBe(401);
    for (const zoom of ["", "-1", "23", "1.5", "x", "100"]) expect((await call("GET", `/api/map?zoom=${zoom}`, undefined, cookie)).status, zoom).toBe(400);
    expect((await call("GET", "/api/map", undefined, cookie)).status).toBe(400);
    expect((await call("GET", "/api/map?zoom=22", undefined, cookie)).status).toBe(200);
  });

  it("is empty for a library without positions and for a search that matches nothing", async () => {
    await at("nowhere", null, null);
    expect(await map("zoom=3")).toEqual({ cells: [], total: 0, truncated: false, bounds: null });
    await at("sf", 37.77, -122.42);
    expect(await map("zoom=3&q=%21%21")).toEqual({ cells: [], total: 0, truncated: false, bounds: null });
  });

  it("gathers photos into squares with their count, mean position and newest photo", async () => {
    const old = await at("sf-old", 37.70, -122.50, "2010-01-01T00:00:00Z");
    const mid = await at("sf-mid", 37.74, -122.46, "2015-01-01T00:00:00Z");
    const newest = await at("sf-new", 37.78, -122.42, "2020-01-01T00:00:00Z");
    const la = await at("la", 34.05, -118.24, "2005-01-01T00:00:00Z");
    await at("nowhere", null, null);
    // Zoom 0: squares of 90 degrees; San Francisco and Los Angeles share one, Tokyo is in another.
    await at("tokyo", 35.68, 139.69);
    const world = await map("zoom=0");
    expect(world.total).toBe(5);
    expect(world.truncated).toBe(false);
    expect(world.cells.map((c) => c.count)).toEqual([4, 1]);
    expect(world.cells[0]).toMatchObject({ photoId: newest, dropboxId: "id:sf-new", thumbVersion: "h-sf-new" });
    expect(world.cells[0].lat).toBeCloseTo((37.70 + 37.74 + 37.78 + 34.05) / 4);
    expect(world.cells[0].lon).toBeCloseTo((-122.50 - 122.46 - 122.42 - 118.24) / 4);
    expect(world.bounds).toEqual([-122.5, 34.05, 139.69, 37.78]);
    // Zoom 8: squares of 360/1024 degrees; the three San Francisco photos are about 0.3 degrees apart.
    const fine = await map("zoom=12");
    expect(fine.cells).toHaveLength(5);
    expect(fine.cells.map((c) => c.count)).toEqual([1, 1, 1, 1, 1]);
    expect(fine.total).toBe(5);
    expect([old, mid, la].length).toBe(3);
    const city = await map("zoom=6");
    expect(city.cells[0]).toMatchObject({ count: 3, photoId: newest });
  });

  it("breaks a tie for the cover by id, and keeps squares apart across zero", async () => {
    await at("a", -0.001, -0.001, "2020-01-01T00:00:00Z");
    await at("b", 0.001, 0.001, "2020-01-01T00:00:00Z");
    const c = await at("c", 0.002, 0.002, "2020-01-01T00:00:00Z");
    // The equator and the prime meridian are the edges of squares: a and b are apart at every zoom.
    expect((await map("zoom=0")).cells.map((x) => x.count)).toEqual([2, 1]);
    expect((await map("zoom=10")).cells.map((x) => x.count)).toEqual([2, 1]);
    // Same time: the higher id is the cover.
    expect((await map("zoom=0")).cells[0]).toMatchObject({ count: 2, photoId: c });
    expect((await map("zoom=22")).cells).toHaveLength(3);
  });

  it("gives the box's photos only, and no bounds when there is a box", async () => {
    await at("sf", 37.77, -122.42);
    await at("la", 34.05, -118.24);
    await at("tokyo", 35.68, 139.69);
    const inBox = await map("zoom=0&box=-125,30,-110,40");
    expect(inBox.total).toBe(2);
    expect(inBox.bounds).toBeNull();
    expect(inBox.cells).toHaveLength(1);
    expect((await map("zoom=0&box=170,-30,-170,0")).total).toBe(0);
    expect((await map("zoom=0")).bounds).toEqual([-122.42, 34.05, 139.69, 37.77]);
  });

  it("respects the other filters and leaves out the photos in the bin", async () => {
    const gone = await at("gone", 37.7, -122.4);
    await libraryRows("UPDATE photos SET trashed_at = '2024-01-01T00:00:00.000Z' WHERE id = ?", gone);
    await at("sf", 37.77, -122.42, "2020-06-01T00:00:00Z");
    await at("la", 34.05, -118.24, "2010-06-01T00:00:00Z");
    expect((await map("zoom=0")).total).toBe(2);
    const recent = await map("zoom=0&from=2015-01-01");
    expect(recent.total).toBe(1);
    expect(recent.bounds).toEqual([-122.42, 37.77, -122.42, 37.77]);
  });

  it("lists the fullest 500 squares and says when there were more", async () => {
    await libraryRows(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 599)
       INSERT INTO photos (dropbox_id, path_lower, path_display, rev, content_hash, size, server_modified, taken_at, kind, thumb_state, meta_state, lat, lon)
       SELECT 'id:m' || i, '/m/' || i, '/m/' || i, 'r', 'h' || i, 1, '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z', 'photo', 'done', 'done', 0.5, -179 + i * 0.5 FROM n`,
    );
    // The first square gets a second photo: it is the fullest and must be listed.
    await libraryRows("INSERT INTO photos (dropbox_id, path_lower, path_display, rev, size, server_modified, kind, lat, lon) VALUES ('id:extra', '/x', '/x', 'r', 1, '2020-01-01T00:00:00Z', 'photo', 0.5, -179)");
    const m = await map("zoom=14");
    expect(m.cells).toHaveLength(500);
    expect(m.truncated).toBe(true);
    expect(m.total).toBe(601);
    expect(m.cells[0].count).toBe(2);
  });
});
