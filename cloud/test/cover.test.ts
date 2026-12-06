import { beforeEach, describe, expect, it } from "vitest";
import type { PersonPictures } from "../src/shared/types";
import { call, libraryRows, reset, signIn } from "./helpers";
import { err, face, findFaces, ok, seed } from "./runner-helpers";

beforeEach(reset);
const J = (r: Response) => r.json() as Promise<any>;

let axis = 0;
// An unnamed group of `n` faces made by clustering, the faces' detection scores rising with their order.
async function group(n = 5): Promise<{ id: number; faces: number[] }> {
  const faces: number[] = [];
  for (let i = 0; i < n; i++) faces.push(...(await findFaces(await seed(`c${axis}`), [face(axis++ % 500)])));
  const { created } = await ok("Clusters", { groups: [faces] });
  return { id: created[0].person_id, faces };
}
const person = async (id: number, cookie: string) => J(await call("GET", `/api/people/${id}`, undefined, cookie));
const pictures = async (id: number, cookie: string) => J(await call("GET", `/api/people/${id}/pictures`, undefined, cookie)) as Promise<PersonPictures>;
const setCover = (id: number, face: number, cookie: string) => call("PATCH", `/api/people/${id}`, { coverFaceId: face }, cookie);
const stored = async (id: number) => (await libraryRows(`SELECT representatives, core_faces FROM people WHERE id = ${id}`))[0] as { representatives: string; core_faces: string };

describe("Representatives", () => {
  it("stores the live faces of each existing person, in order, and skips the unknown", async () => {
    const a = await group(), b = await group();
    const r = await ok("Representatives", {
      people: [
        { person_id: a.id, faces: [a.faces[3], b.faces[0], a.faces[1], a.faces[3], 99999], core: [a.faces[1], b.faces[1]] },
        { person_id: 99999, faces: [], core: [] },
        { person_id: b.id, faces: [], core: [] },
      ],
    });
    expect(r).toEqual({ stored: 2, skipped: 1 });
    expect(await stored(a.id)).toEqual({ representatives: JSON.stringify([a.faces[3], a.faces[1]]), core_faces: JSON.stringify([a.faces[1]]) });
    expect(await stored(b.id)).toEqual({ representatives: "[]", core_faces: "[]" });
    // A later call replaces them.
    await ok("Representatives", { people: [{ person_id: a.id, faces: [a.faces[0]], core: [] }] });
    expect((await stored(a.id)).representatives).toBe(JSON.stringify([a.faces[0]]));
  });

  it("refuses malformed arguments", async () => {
    const a = await group();
    await err("Representatives", {}, "invalid");
    await err("Representatives", { people: [{ person_id: a.id, faces: Array(13).fill(1), core: [] }] }, "invalid");
    await err("Representatives", { people: [{ person_id: a.id, faces: [], core: Array(6).fill(1) }] }, "invalid");
    await err("Representatives", { people: [{ person_id: a.id, faces: ["x"], core: [] }] }, "invalid");
    await err("Representatives", { people: [{ faces: [], core: [] }] }, "invalid");
    await err("Representatives", { people: Array(501).fill({ person_id: 1, faces: [], core: [] }) }, "invalid");
  });
});

describe("choosing the picture", () => {
  it("makes the face the cover, places it as the user's, and keeps it", async () => {
    const ed = await signIn("Ed", "editor");
    const a = await group(), b = await group();
    const pick = a.faces[2];
    await libraryRows(`INSERT INTO face_rejections (face_id, person_id) VALUES (${pick}, ${a.id})`);
    const before = ((await libraryRows("SELECT MAX(rev) AS r FROM faces"))[0] as any).r;
    expect((await setCover(a.id, pick, ed.cookie)).status).toBe(200);
    expect(await person(a.id, ed.cookie)).toMatchObject({ coverFaceId: pick, faces: 5 });
    expect(await libraryRows(`SELECT assigned_by, rev FROM faces WHERE id = ${pick}`)).toEqual([{ assigned_by: "user", rev: expect.any(Number) }]);
    expect(((await libraryRows(`SELECT rev FROM faces WHERE id = ${pick}`))[0] as any).rev).toBeGreaterThan(before);
    expect(await libraryRows("SELECT COUNT(*) AS n FROM face_rejections")).toEqual([{ n: 0 }]);
    expect(await libraryRows(`SELECT cover_chosen FROM people WHERE id = ${a.id}`)).toEqual([{ cover_chosen: 1 }]);
    // Not a face of that person, not a face, a viewer.
    expect((await setCover(a.id, b.faces[0], ed.cookie)).status).toBe(400);
    expect((await setCover(a.id, 99999, ed.cookie)).status).toBe(400);
    expect((await call("PATCH", `/api/people/${a.id}`, { coverFaceId: "x" }, ed.cookie)).status).toBe(400);
    expect((await setCover(99999, pick, ed.cookie)).status).toBe(404);
    const viewer = await signIn("Vi", "viewer");
    expect((await setCover(a.id, a.faces[0], viewer.cookie)).status).toBe(403);
    expect((await person(a.id, ed.cookie)).coverFaceId).toBe(pick);
    // When the face leaves the person, the cover is picked again and is no longer a chosen one.
    await call("PATCH", "/api/faces", { ids: [pick], reject: true }, ed.cookie);
    const now = await person(a.id, ed.cookie);
    expect(now.coverFaceId).not.toBe(pick);
    expect(await libraryRows(`SELECT cover_chosen FROM people WHERE id = ${a.id}`)).toEqual([{ cover_chosen: 0 }]);
  });

  it("picks an automatic cover from the runner's faces first, then by detection score", async () => {
    const ed = await signIn("Ed", "editor");
    const a = await group();
    await ok("Representatives", { people: [{ person_id: a.id, faces: [a.faces[4], a.faces[1]], core: [] }] });
    // Drop the cover: the first stored face that is still the person's takes over.
    await call("PATCH", "/api/faces", { ids: [(await person(a.id, ed.cookie)).coverFaceId], reject: true }, ed.cookie);
    expect((await person(a.id, ed.cookie)).coverFaceId).toBe(a.faces[4]);
    await call("PATCH", "/api/faces", { ids: [a.faces[4]], reject: true }, ed.cookie);
    expect((await person(a.id, ed.cookie)).coverFaceId).toBe(a.faces[1]);
    await call("PATCH", "/api/faces", { ids: [a.faces[1]], reject: true }, ed.cookie);
    const best = ((await libraryRows(`SELECT id FROM faces WHERE person_id = ${a.id} ORDER BY det_score DESC LIMIT 1`))[0] as any).id;
    expect((await person(a.id, ed.cookie)).coverFaceId).toBe(best);
  });
});

describe("GET /api/people/:id/pictures", () => {
  it("lists the runner's faces that are still the person's, or else the sharpest, with the cover", async () => {
    const ed = await signIn("Ed", "editor");
    const a = await group(10);
    const fallback = await pictures(a.id, ed.cookie);
    expect(fallback.fromRunner).toBe(false);
    expect(fallback.faces).toHaveLength(8);
    expect(fallback.cover).toEqual(fallback.faces[0]);
    expect(fallback.faces[0]).toEqual({ id: expect.any(Number), photoId: expect.any(Number) });
    await ok("Representatives", { people: [{ person_id: a.id, faces: [a.faces[5], a.faces[2], a.faces[7]], core: [] }] });
    await call("PATCH", "/api/faces", { ids: [a.faces[2]], reject: true }, ed.cookie);
    const p = await pictures(a.id, ed.cookie);
    expect(p.fromRunner).toBe(true);
    expect(p.faces.map((f) => f.id)).toEqual([a.faces[5], a.faces[7]]);
    expect(p.cover?.id).toBe((await person(a.id, ed.cookie)).coverFaceId);
    expect((await call("GET", "/api/people/99999/pictures", undefined, ed.cookie)).status).toBe(404);
    const viewer = await signIn("Vi", "viewer");
    expect((await call("GET", `/api/people/${a.id}/pictures`, undefined, viewer.cookie)).status).toBe(403);
  });
});

describe("rebuilding around the core faces", () => {
  it("keeps the stored core faces that are still the person's as seeds, else the cover", async () => {
    const ed = await signIn("Ed", "editor");
    const a = await group(8);
    await call("PATCH", `/api/people/${a.id}`, { name: "Kid" }, ed.cookie);
    await ok("Representatives", { people: [{ person_id: a.id, faces: [], core: [a.faces[6], a.faces[3], a.faces[1]] }] });
    await call("PATCH", "/api/faces", { ids: [a.faces[3]], reject: true }, ed.cookie);
    const r = await J(await call("POST", `/api/people/${a.id}/rebuild`, {}, ed.cookie));
    expect(r).toEqual({ released: 5, kept: 2, gone: false, entries: [expect.any(Number)] });
    expect(((await libraryRows(`SELECT id FROM faces WHERE person_id = ${a.id} ORDER BY id`)) as any[]).map((x) => x.id)).toEqual([a.faces[1], a.faces[6]]);
    // The log holds only the released faces, so Undo brings those back.
    const logged = JSON.parse(((await libraryRows("SELECT face_ids FROM change_log"))[0] as any).face_ids) as number[];
    expect(logged.sort()).toEqual(a.faces.filter((f) => ![a.faces[1], a.faces[6], a.faces[3]].includes(f)).sort());
  });

  it("keeps a face the user chose as the picture, and no core faces then", async () => {
    const ed = await signIn("Ed", "editor");
    const a = await group(8);
    await call("PATCH", `/api/people/${a.id}`, { name: "Kid" }, ed.cookie);
    await ok("Representatives", { people: [{ person_id: a.id, faces: [], core: [a.faces[6]] }] });
    await setCover(a.id, a.faces[2], ed.cookie);
    expect(await J(await call("POST", `/api/people/${a.id}/rebuild`, {}, ed.cookie))).toMatchObject({ released: 7, kept: 1 });
    expect(await libraryRows(`SELECT id FROM faces WHERE person_id = ${a.id}`)).toEqual([{ id: a.faces[2] }]);
    expect((await person(a.id, ed.cookie)).coverFaceId).toBe(a.faces[2]);
  });
});
