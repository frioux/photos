import { beforeEach, describe, expect, it } from "vitest";
import type { FacesResponse, PeopleResponse, PersonSummary, PhotosResponse } from "../src/shared/types";
import worker from "../src/worker/index";
import { call, J, libraryRows, ORIGIN, reset, signIn, workerEnv } from "./helpers";
import { face, findFaces, ok, seed } from "./runner-helpers";

beforeEach(reset);

// Photos with faces, by name: [name, taken_at, path, [axis of each face]]
async function library() {
  const spec: [string, string, string, number[]][] = [
    ["p1", "2019-03-15T10:00:00Z", "/Trips/2019/p1.jpg", [0, 1]],
    ["p2", "2019-03-15T11:00:00Z", "/Trips/2019/p2.jpg", [0]],
    ["p3", "2020-01-31T23:59:59Z", "/Trips/2020/p3.jpg", [0, 1, 2]],
    ["p4", "2020-02-01T00:00:00Z", "/Home/p4.jpg", [1]],
    ["p5", "2021-06-01T08:00:00Z", "/Trips/2021/p5.jpg", [0, 1]],
    ["p6", "2021-06-02T08:00:00Z", "/Home/p6.jpg", []],
  ];
  const photos: Record<string, number> = {};
  const faces: Record<string, number[]> = {};
  for (const [name, takenAt, path] of spec) photos[name] = await seed(name, { takenAt, path });
  for (const [name, , , axes] of spec) {
    faces[name] = await findFaces(photos[name], axes.map((a, i) => face(a, { x: 0.1 + 0.3 * i })));
  }
  return { photos, faces };
}

describe("corrections", () => {
  it("names a new person, moves faces, rejects, and keeps user decisions sticky", async () => {
    const { faces } = await library();
    const ed = await signIn("Ed", "editor");
    const created = await J(await call("PATCH", `/api/faces/${faces.p1[0]}`, { newPerson: "  Mum  " }, ed.cookie));
    expect(created).toMatchObject({ changed: 1, person: { name: "Mum", faces: 1, coverFaceId: faces.p1[0] } });
    const mum = created.person.id;
    // Bulk: the other axis-0 faces.
    const moved = await J(await call("PATCH", "/api/faces", { ids: [faces.p2[0], faces.p3[0], faces.p5[0], 987654], personId: mum }, ed.cookie));
    expect(moved).toMatchObject({ changed: 3, person: { faces: 4 } });
    expect(await J(await call("PATCH", "/api/faces", { ids: [faces.p2[0]], personId: mum }, ed.cookie))).toMatchObject({ changed: 0 });
    expect(await libraryRows(`SELECT DISTINCT assigned_by FROM faces WHERE person_id = ${mum}`)).toEqual([{ assigned_by: "user" }]);

    // Reject: person cleared, marked user, the pairing recorded; a user's decision is not undone by auto assignment.
    await call("PATCH", `/api/faces/${faces.p5[0]}`, { reject: true }, ed.cookie);
    expect(await libraryRows(`SELECT person_id, assigned_by FROM faces WHERE id = ${faces.p5[0]}`)).toEqual([{ person_id: null, assigned_by: "user" }]);
    expect(await libraryRows(`SELECT * FROM face_rejections`)).toEqual([{ face_id: faces.p5[0], person_id: mum }]);
    expect(await J(await call("PATCH", `/api/faces/${faces.p5[0]}`, { reject: true }, ed.cookie))).toMatchObject({ changed: 0 }); // nothing to reject
    // Assigning again clears the rejection.
    await call("PATCH", `/api/faces/${faces.p5[0]}`, { personId: mum }, ed.cookie);
    expect(await libraryRows("SELECT COUNT(*) AS n FROM face_rejections")).toEqual([{ n: 0 }]);
  });

  it("lists where the faces are on the photos asked about", async () => {
    const { photos } = await library();
    const vi = await signIn("Vi", "viewer");
    const want = await libraryRows<{ photo_id: number; x: number; y: number; w: number; h: number }>("SELECT photo_id, x, y, w, h FROM faces WHERE photo_id IN (?, ?) AND gone = 0 ORDER BY photo_id, id", photos.p1, photos.p3);
    const byPhoto: Record<string, unknown[]> = {};
    for (const { photo_id, ...box } of want) (byPhoto[photo_id] ??= []).push(box);
    expect(Object.keys(byPhoto)).toHaveLength(2);
    expect(await J(await call("GET", `/api/faces/boxes?photos=${photos.p1},${photos.p3},999999`, undefined, vi.cookie))).toEqual(byPhoto);
    // A face that is gone is not listed, and a photo left with none is left out.
    await libraryRows("UPDATE faces SET gone = 1 WHERE photo_id = ?", photos.p1);
    expect(Object.keys(await J(await call("GET", `/api/faces/boxes?photos=${photos.p1},${photos.p3}`, undefined, vi.cookie)))).toEqual([String(photos.p3)]);
    expect((await call("GET", `/api/faces/boxes?photos=${photos.p1}`)).status).toBe(401);
    for (const bad of ["", "photos=", "photos=a", "photos=1,", `photos=${Array(301).fill(1).join(",")}`]) {
      expect((await call("GET", `/api/faces/boxes?${bad}`, undefined, vi.cookie)).status, bad).toBe(400);
    }
  });

  it("creates no person when none of the faces named is still there", async () => {
    const { faces } = await library();
    const ed = await signIn("Ed", "editor");
    const before = await libraryRows("SELECT COUNT(*) AS n FROM people");
    expect(await J(await call("PATCH", "/api/faces", { ids: [999999], newPerson: "Ghost" }, ed.cookie))).toEqual({ changed: 0, person: null });
    await libraryRows("UPDATE faces SET gone = 1 WHERE id = ?", faces.p1[0]);
    expect(await J(await call("PATCH", "/api/faces", { ids: [faces.p1[0]], newPerson: "Ghost" }, ed.cookie))).toEqual({ changed: 0, person: null });
    expect(await libraryRows("SELECT COUNT(*) AS n FROM people")).toEqual(before);
  });

  it("counts only the faces of live photos on the status screen", async () => {
    const { photos } = await library();
    const ed = await signIn("Ed", "editor");
    const people = async () => ((await J(await call("GET", "/api/status", undefined, ed.cookie))).people) as { faces: number; unassigned: number };
    const all = await people();
    expect(all.faces).toBeGreaterThan(0);
    expect(all.unassigned).toBe(all.faces);
    await libraryRows("UPDATE photos SET deleted_at = '2022-01-01T00:00:00Z' WHERE id = ?", photos.p3);
    expect(await people()).toMatchObject({ faces: all.faces - 3, unassigned: all.unassigned - 3 });
  });

  it("refuses bad bodies, unknown people and viewers", async () => {
    const { faces } = await library();
    const ed = await signIn("Ed", "editor");
    const vi = await signIn("Vi", "viewer");
    const f = faces.p1[0];
    expect((await call("PATCH", `/api/faces/${f}`, { newPerson: "X" }, vi.cookie)).status).toBe(403);
    expect((await call("PATCH", `/api/faces/${f}`, { newPerson: "X" })).status).toBe(401);
    expect((await call("PATCH", `/api/faces/${f}`, { newPerson: "X" }, ed.cookie, "https://evil.test")).status).toBe(403);
    for (const body of [{}, { personId: 1, reject: true }, { newPerson: "  " }, { newPerson: "x".repeat(101) }, { personId: "1" }, { reject: false }]) {
      expect((await call("PATCH", `/api/faces/${f}`, body, ed.cookie)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await call("PATCH", `/api/faces/${f}`, { personId: 4242 }, ed.cookie)).status).toBe(404);
    expect((await call("PATCH", "/api/faces", { ids: [], personId: 1 }, ed.cookie)).status).toBe(400);
    expect((await call("PATCH", "/api/faces", { ids: Array.from({ length: 501 }, (_, i) => i + 1), reject: true }, ed.cookie)).status).toBe(400);
    expect(await libraryRows("SELECT COUNT(*) AS n FROM people")).toEqual([{ n: 0 }]);
  });

  it("renames, hides, and merges people, an unnamed target taking the source's name", async () => {
    const { faces } = await library();
    const ed = await signIn("Ed", "editor");
    const vi = await signIn("Vi", "viewer");
    const mk = async (ids: number[], name: string): Promise<PersonSummary> => (await J(await call("PATCH", "/api/faces", { ids, newPerson: name }, ed.cookie))).person;
    const mum = await mk([faces.p1[0], faces.p2[0]], "Mum");
    const dad = await mk([faces.p1[1]], "Dad");
    const other = await mk([faces.p3[1]], "Mum two");
    expect((await call("PATCH", `/api/people/${mum.id}`, { name: "Mummy" }, vi.cookie)).status).toBe(403);
    expect(await J(await call("PATCH", `/api/people/${mum.id}`, { name: "  Mummy  Dearest " }, ed.cookie))).toMatchObject({ name: "Mummy Dearest" });
    expect(await J(await call("PATCH", `/api/people/${dad.id}`, { hidden: true }, ed.cookie))).toMatchObject({ hidden: true });
    expect((await call("PATCH", `/api/people/${dad.id}`, { hidden: "yes" }, ed.cookie)).status).toBe(400);
    expect((await call("PATCH", `/api/people/9999`, { name: "x" }, ed.cookie)).status).toBe(404);
    expect(await J(await call("PATCH", `/api/people/${dad.id}`, { name: "" }, ed.cookie))).toMatchObject({ name: null });
    await call("PATCH", `/api/people/${dad.id}`, { name: "Dad", hidden: false }, ed.cookie);

    // A rejection of "Mum two" follows the merge onto Mum.
    await call("PATCH", `/api/faces/${faces.p4[0]}`, { personId: other.id }, ed.cookie);
    await call("PATCH", `/api/faces/${faces.p4[0]}`, { reject: true }, ed.cookie);
    expect((await call("POST", `/api/people/${mum.id}/merge`, { from: mum.id }, ed.cookie)).status).toBe(400);
    expect((await call("POST", `/api/people/${mum.id}/merge`, { from: 9999 }, ed.cookie)).status).toBe(404);
    expect((await call("POST", `/api/people/${mum.id}/merge`, { from: [other.id] }, vi.cookie)).status).toBe(403);
    const merged = await J(await call("POST", `/api/people/${mum.id}/merge`, { from: [other.id] }, ed.cookie));
    expect(merged.person).toMatchObject({ id: mum.id, name: "Mummy Dearest", faces: 3 });
    expect(await libraryRows(`SELECT COUNT(*) AS n FROM people WHERE id = ${other.id}`)).toEqual([{ n: 0 }]);
    expect(await libraryRows("SELECT * FROM face_rejections")).toEqual([{ face_id: faces.p4[0], person_id: mum.id }]);
    // Faces keep who decided: a user's stay the user's.
    expect(await libraryRows(`SELECT DISTINCT assigned_by FROM faces WHERE person_id = ${mum.id}`)).toEqual([{ assigned_by: "user" }]);

    // An unnamed (cluster) person merged into a named one; an unnamed target takes the name.
    const ids: number[] = [];
    for (let i = 0; i < 5; i++) ids.push(...(await findFaces(await seed(`c${i}`), [face(100 + i)])));
    const { created } = await ok("Clusters", { groups: [ids] });
    const cluster = created[0].person_id;
    const back = await J(await call("POST", `/api/people/${cluster}/merge`, { from: dad.id }, ed.cookie));
    expect(back.person).toMatchObject({ id: cluster, name: "Dad", faces: 6 });
  });

  it("asks the runner for a reassign pass after corrections and after a rename, naming or hiding (who is named is what the runner anchors on)", async () => {
    const { faces } = await library();
    const ed = await signIn("Ed", "editor");
    const p = (await J(await call("PATCH", `/api/faces/${faces.p1[0]}`, { newPerson: "A" }, ed.cookie))).person;
    expect(await libraryRows("SELECT value FROM sync_state WHERE key = 'reassign_seq'")).toEqual([{ value: "1" }]);
    await call("PATCH", `/api/people/${p.id}`, { name: "B" }, ed.cookie);
    expect(await libraryRows("SELECT value FROM sync_state WHERE key = 'reassign_seq'")).toEqual([{ value: "2" }]);
  });
});

describe("confirming faces", () => {
  it("marks automatically placed faces as the user's, keeps them in the person and asks for a reassign pass", async () => {
    const { faces } = await library();
    const ed = await signIn("Ed", "editor");
    const mum = (await J(await call("PATCH", `/api/faces/${faces.p1[0]}`, { newPerson: "Mum" }, ed.cookie))).person.id;
    const auto = [faces.p2[0], faces.p3[0]];
    await libraryRows(`UPDATE faces SET person_id = ${mum}, assigned_by = 'auto' WHERE id IN (${auto.join(",")})`);
    const before = await libraryRows("SELECT value FROM sync_state WHERE key = 'reassign_seq'");
    const r = await J(await call("PATCH", "/api/faces", { ids: auto, personId: mum }, ed.cookie));
    expect(r).toMatchObject({ changed: 2, person: { id: mum, faces: 3 } });
    expect(await libraryRows(`SELECT id, person_id, assigned_by FROM faces WHERE id IN (${auto.join(",")}) ORDER BY id`)).toEqual(
      auto.map((id) => ({ id, person_id: mum, assigned_by: "user" })),
    );
    const after = await libraryRows("SELECT value FROM sync_state WHERE key = 'reassign_seq'");
    expect(Number(after[0].value)).toBe(Number(before[0].value) + 1);
  });
});

describe("GET /api/people", () => {
  it("lists named people by name, then suggestions by size, without hidden ones unless asked", async () => {
    const { faces } = await library();
    const ed = await signIn("Ed", "editor");
    const vi = await signIn("Vi", "viewer");
    expect(await J(await call("GET", "/api/people", undefined, vi.cookie))).toEqual({ people: [], truncated: false });
    const mk = async (ids: number[], name: string) => (await J(await call("PATCH", "/api/faces", { ids, newPerson: name }, ed.cookie))).person as PersonSummary;
    const zed = await mk([faces.p1[0], faces.p2[0], faces.p3[0]], "zed");
    const amy = await mk([faces.p1[1], faces.p4[0]], "Amy");
    const stranger = await mk([faces.p3[2]], "Stranger");
    await call("PATCH", `/api/people/${stranger.id}`, { hidden: true }, ed.cookie);
    // Two suggestions of five and six faces.
    const mkCluster = async (n: number, base: number) => {
      const ids: number[] = [];
      for (let i = 0; i < n; i++) ids.push(...(await findFaces(await seed(`s${base}-${i}`), [face(base + i)])));
      return (await ok("Clusters", { groups: [ids] })).created[0].person_id as number;
    };
    const five = await mkCluster(5, 200);
    const six = await mkCluster(6, 300);
    const list = (await J(await call("GET", "/api/people", undefined, vi.cookie))) as PeopleResponse;
    expect(list.people.map((p) => [p.id, p.name, p.faces])).toEqual([[amy.id, "Amy", 2], [zed.id, "zed", 3], [six, null, 6], [five, null, 5]]);
    expect(list.people[0].coverFaceId).toBe(faces.p1[1]);
    expect(list.people[2].coverFaceId).toEqual(expect.any(Number));
    const all = (await J(await call("GET", "/api/people?hidden=1", undefined, vi.cookie))) as PeopleResponse;
    expect(all.people.map((p) => p.name)).toEqual(["Amy", "Stranger", "zed", null, null]);
    expect(all.people.find((p) => p.name === "Stranger")).toMatchObject({ hidden: true });
    expect((await call("GET", "/api/people")).status).toBe(401);
  });

  it("gives one person, and 404 when there is none", async () => {
    const { faces } = await library();
    const ed = await signIn("Ed", "editor");
    const mum = (await J(await call("PATCH", "/api/faces", { ids: [faces.p1[0], faces.p2[0]], newPerson: "Mum" }, ed.cookie))).person;
    const vi = await signIn("Vi", "viewer");
    expect(await J(await call("GET", `/api/people/${mum.id}`, undefined, vi.cookie))).toEqual({ id: mum.id, name: "Mum", hidden: false, faces: 2, coverFaceId: expect.any(Number) });
    expect((await call("GET", "/api/people/9999", undefined, vi.cookie)).status).toBe(404);
    expect((await call("GET", `/api/people/${mum.id}`)).status).toBe(401);
    // The old list of one person's faces is gone: /api/faces?person= replaces it.
    expect((await call("GET", `/api/people/${mum.id}/faces`, undefined, vi.cookie)).status).toBe(404);
  });
});

describe("GET /api/photos with people", () => {
  async function named() {
    const { photos, faces } = await library();
    const ed = await signIn("Ed", "editor");
    const mk = async (ids: number[], name: string) => (await J(await call("PATCH", "/api/faces", { ids, newPerson: name }, ed.cookie))).person.id as number;
    // axis 0 = Ann, 1 = Bob, 2 = Cy
    const ann = await mk([faces.p1[0], faces.p2[0], faces.p3[0], faces.p5[0]], "Ann");
    const bob = await mk([faces.p1[1], faces.p3[1], faces.p4[0], faces.p5[1]], "Bob");
    const cy = await mk([faces.p3[2]], "Cy");
    return { ann, bob, cy, photos, vi: (await signIn("Vi", "viewer")).cookie };
  }
  const names = async (q: string, cookie: string) => ((await J(await call("GET", `/api/photos?${q}`, undefined, cookie))) as PhotosResponse).photos.map((p) => p.dropboxId.slice(3));

  it("finds photos with all of the people, or any of them, newest first", async () => {
    const { ann, bob, cy, vi } = await named();
    expect(await names(`people=${ann}`, vi)).toEqual(["p5", "p3", "p2", "p1"]);
    expect(await names(`people=${ann},${bob}`, vi)).toEqual(["p5", "p3", "p1"]);
    expect(await names(`people=${ann},${bob}&mode=all`, vi)).toEqual(["p5", "p3", "p1"]);
    expect(await names(`people=${ann},${bob}&mode=any`, vi)).toEqual(["p5", "p4", "p3", "p2", "p1"]);
    expect(await names(`people=${ann},${bob},${cy}`, vi)).toEqual(["p3"]);
    expect(await names(`people=${ann},${ann}`, vi)).toEqual(["p5", "p3", "p2", "p1"]); // the same person twice is one
    expect(await names("", vi)).toHaveLength(6);
  });

  it("combines with date, prefix and keyset paging", async () => {
    const { ann, bob, vi } = await named();
    expect(await names(`people=${ann},${bob}&from=2019-01-01&to=2021-01-01`, vi)).toEqual(["p3", "p1"]);
    expect(await names(`people=${ann}&prefix=/trips/2019`, vi)).toEqual(["p2", "p1"]);
    expect(await names(`people=${ann},${bob}&mode=any&prefix=/home`, vi)).toEqual(["p4"]);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const r: PhotosResponse = await J(await call("GET", `/api/photos?people=${ann},${bob}&mode=any&prefix=/trips&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, undefined, vi));
      seen.push(...r.photos.map((p) => p.dropboxId.slice(3)));
      cursor = r.nextCursor;
    } while (cursor);
    expect(seen).toEqual(["p5", "p3", "p2", "p1"]);
  });

  it("leaves out faces that were replaced and photos that were removed, and refuses bad parameters", async () => {
    const { ann, vi, photos } = await named();
    await libraryRows(`UPDATE photos SET deleted_at = '2026-01-01T00:00:00Z' WHERE id = ${photos.p5}`);
    await libraryRows(`UPDATE faces SET gone = 1 WHERE photo_id = ${photos.p2}`);
    expect(await names(`people=${ann}`, vi)).toEqual(["p3", "p1"]);
    for (const q of ["people=abc", "people=1,,2", "people=1&mode=some", `people=${Array.from({ length: 11 }, (_, i) => i + 1).join(",")}`, "people=0"]) {
      expect((await call("GET", `/api/photos?${q}`, undefined, vi)).status, q).toBe(400);
    }
  });

  it("returns a photo's faces with boxes and people", async () => {
    const { ann, bob, photos, vi } = await named();
    const detail = await J(await call("GET", `/api/photos/${photos.p1}`, undefined, vi));
    expect(detail.faces).toMatchObject([
      { x: 0.1, w: 0.2, personId: ann, personName: "Ann", assignedBy: "user" },
      { x: 0.4, personId: bob, personName: "Bob", assignedBy: "user" },
    ]);
  });

  it("uses the people index for the lookup", async () => {
    const { ann, bob } = await named();
    const { runInDurableObject } = await import("cloudflare:test");
    const { libraryStub } = await import("./helpers");
    const plan = await runInDurableObject(libraryStub(), (_l, state) =>
      state.storage.sql.exec(
        "EXPLAIN QUERY PLAN SELECT id FROM photos WHERE deleted_at IS NULL AND id IN (SELECT photo_id FROM faces WHERE gone = 0 AND person_id IN (SELECT value FROM json_each(?)) GROUP BY photo_id HAVING COUNT(DISTINCT person_id) = 2)",
        JSON.stringify([ann, bob]),
      ).toArray().map((r) => String(r.detail)).join("\n"),
    );
    expect(plan).toContain("faces_person");
    expect(plan).not.toMatch(/SCAN faces\b/);
  });
});

describe("filters on people and faces", () => {
  // Mum: p1 p2 p3 p5. Bob: p1 p3 p4 p5. Cy: p3. Photos by date, newest first: p6 (no faces) p5 p4 p3 p2 p1.
  async function named() {
    const { photos, faces } = await library();
    const ed = await signIn("Ed", "editor");
    const mk = async (ids: number[], name: string) => (await J(await call("PATCH", "/api/faces", { ids, newPerson: name }, ed.cookie))).person.id as number;
    const mum = await mk([faces.p1[0], faces.p2[0], faces.p3[0], faces.p5[0]], "Mum");
    const bob = await mk([faces.p1[1], faces.p3[1], faces.p4[0], faces.p5[1]], "Bob");
    const cy = await mk([faces.p3[2]], "Cy");
    const vi = await signIn("Vi", "viewer");
    const get = async (path: string) => (await J(await call("GET", path, undefined, vi.cookie))) as FacesResponse;
    const list = async (query: string) => (await get(`/api/faces?${query}`)).faces.map((f) => f.id);
    return { photos, faces, mum, bob, cy, vi, get, list };
  }

  it("lists every face, assigned or not, in the photos' order and then by face id", async () => {
    const { photos, faces, get } = await named();
    await libraryRows(`UPDATE faces SET person_id = NULL, assigned_by = NULL WHERE id = ${faces.p4[0]}`);
    const r = await get("/api/faces");
    expect(r.faces.map((f) => f.id)).toEqual([...faces.p5, ...faces.p4, ...faces.p3, ...faces.p2, ...faces.p1]);
    expect(r.photos.map((p) => p.id)).toEqual([photos.p5, photos.p4, photos.p3, photos.p2, photos.p1]); // p6 has no face
    expect(r.faces.map((f) => f.photoId)).toEqual([photos.p5, photos.p5, photos.p4, photos.p3, photos.p3, photos.p3, photos.p2, photos.p1, photos.p1]);
    expect(r.faces.find((f) => f.id === faces.p4[0])).toEqual({ id: faces.p4[0], photoId: photos.p4, personId: null, assignedBy: null, score: null });
    expect(r.faces.find((f) => f.id === faces.p1[0])).toMatchObject({ personId: expect.any(Number), assignedBy: "user", score: null });
    expect(r.photos[0]).toMatchObject({ id: photos.p5, sortAt: "2021-06-01T08:00:00Z", path: "/Trips/2021/p5.jpg" });
    expect(r.nextCursor).toBeNull();
  });

  it("keeps the person's faces with `person`, the faces of any of `people` with `people`, and every face with neither", async () => {
    const { photos, faces, mum, bob, cy, list, get } = await named();
    expect(await list(`person=${mum}`)).toEqual([faces.p5[0], faces.p3[0], faces.p2[0], faces.p1[0]]);
    expect((await get(`/api/faces?person=${mum}`)).faces.every((f) => f.personId === mum)).toBe(true);
    expect((await get(`/api/faces?person=${mum}`)).photos.map((p) => p.id)).toEqual([photos.p5, photos.p3, photos.p2, photos.p1]);
    // Photos with both, and on them the faces of either.
    expect(await list(`people=${mum},${bob}`)).toEqual([...faces.p5, faces.p3[0], faces.p3[1], ...faces.p1]);
    expect(await list(`people=${mum},${bob}&mode=any`)).toEqual([...faces.p5, faces.p4[0], faces.p3[0], faces.p3[1], faces.p2[0], ...faces.p1]);
    expect(await list(`people=${cy}`)).toEqual([faces.p3[2]]);
    // `person` wins over `people` for the faces; the photos must still meet both.
    expect(await list(`person=${bob}&people=${mum}`)).toEqual([faces.p5[1], faces.p3[1], faces.p1[1]]);
    expect(await list(`person=${cy}&people=${bob}`)).toEqual([faces.p3[2]]);
    expect(await list(`person=${cy}&people=${bob}&from=2021-01-01`)).toEqual([]);
    expect(await list("person=999")).toEqual([]);
  });

  it("keeps the photos with `person` on /api/photos, whatever `people` and `mode` say", async () => {
    const { photos, mum, bob, cy, vi } = await named();
    const ids = async (query: string) => ((await J(await call("GET", `/api/photos?${query}`, undefined, vi.cookie))) as PhotosResponse).photos.map((p) => p.id);
    expect(await ids(`person=${mum}`)).toEqual([photos.p5, photos.p3, photos.p2, photos.p1]);
    expect(await ids(`person=${cy}`)).toEqual([photos.p3]);
    expect(await ids(`person=${bob}&people=${mum}`)).toEqual([photos.p5, photos.p3, photos.p1]); // both
    expect(await ids(`person=${bob}&people=${mum},${cy}&mode=any`)).toEqual([photos.p5, photos.p3, photos.p1]);
    expect(await ids("person=999")).toEqual([]);
    expect(await ids(`person=${mum}&from=2020-01-01&q=p3`)).toEqual([photos.p3]);
  });

  it("follows the sort: taken, added, or one source of the date", async () => {
    const { photos, faces, list } = await named();
    const ids = (...names: string[]) => names.flatMap((n) => faces[n]);
    expect(await list("sort=taken")).toEqual(ids("p5", "p4", "p3", "p2", "p1"));
    // Added: p1 came last, then p3, p5; the rest share a time and fall back to id, newest first.
    await libraryRows(`UPDATE photos SET server_modified = '2022-01-01T00:00:00Z' WHERE id = ${photos.p1}`);
    await libraryRows(`UPDATE photos SET server_modified = '2021-01-01T00:00:00Z' WHERE id = ${photos.p3}`);
    await libraryRows(`UPDATE photos SET server_modified = '2020-06-01T00:00:00Z' WHERE id = ${photos.p5}`);
    expect(await list("sort=added")).toEqual(ids("p1", "p3", "p5", "p4", "p2"));
    expect(await list("sort=added&from=2020-06-01&to=2022-01-01")).toEqual(ids("p3", "p5"));
    // A source: only photos that have it, in its order.
    await libraryRows(`UPDATE photos SET date_filename = '2000-01-01T00:00:00Z' WHERE id IN (${photos.p5}, ${photos.p2})`);
    await libraryRows(`UPDATE photos SET date_filename = '2001-01-01T00:00:00Z' WHERE id = ${photos.p2}`);
    expect(await list("sort=filename")).toEqual(ids("p2", "p5"));
    expect((await call("GET", "/api/faces?sort=nope", undefined, (await signIn("X", "viewer")).cookie)).status).toBe(400);
  });

  it("pages by a cursor, carrying a photo on both pages when its faces straddle them", async () => {
    const { photos, faces, mum, bob, get } = await named();
    const all = [...faces.p5, ...faces.p4, ...faces.p3, ...faces.p2, ...faces.p1];
    const seen: number[] = [];
    const pages: FacesResponse[] = [];
    let cursor: string | null = null;
    do {
      const r: FacesResponse = await get(`/api/faces?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      pages.push(r);
      seen.push(...r.faces.map((f) => f.id));
      cursor = r.nextCursor;
    } while (cursor && pages.length < 20);
    expect(seen).toEqual(all);
    expect(pages.map((r) => r.faces.length)).toEqual([2, 2, 2, 2, 1]);
    expect(pages[3 - 1].nextCursor).not.toBeNull();
    expect(pages[4].nextCursor).toBeNull();
    // p3 has three faces: the second page ends with one and the third has the other two. Each page lists a photo once.
    expect(pages.map((r) => r.photos.map((p) => p.id))).toEqual([[photos.p5], [photos.p4, photos.p3], [photos.p3], [photos.p2, photos.p1], [photos.p1]]);
    // Paging holds under a filter, too.
    const some: number[] = [];
    cursor = null;
    do {
      const r: FacesResponse = await get(`/api/faces?limit=1&people=${mum},${bob}&mode=any${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      some.push(...r.faces.map((f) => f.id));
      cursor = r.nextCursor;
    } while (cursor && some.length < 20);
    expect(some).toEqual([...faces.p5, faces.p4[0], faces.p3[0], faces.p3[1], faces.p2[0], ...faces.p1]);
  });

  it("refuses a bad limit, cursor, person, in or sort, and a signed-out request", async () => {
    const { vi } = await named();
    const status = async (path: string) => (await call("GET", path, undefined, vi.cookie)).status;
    for (const bad of ["limit=0", "limit=501", "limit=x", "cursor=abc", "cursor=2020~1", "cursor=2020-01-01~1~x", "person=0", "person=-1", "person=x", "person=1.5", "person=1,2", "person=", "in=body", "sort=nope", "mode=some&people=1,2", "people=x"]) {
      expect(await status(`/api/faces?${bad}`), bad).toBe(400);
    }
    for (const bad of ["person=0", "person=x", "in=body"]) expect(await status(`/api/photos?${bad}`), bad).toBe(400);
    expect((await call("GET", "/api/faces")).status).toBe(401);
    expect((await call("GET", "/api/people?person=1")).status).toBe(401);
  });

  it("leaves out gone faces, faces of photos removed from Dropbox, and unknown people", async () => {
    const { photos, faces, mum, list, get } = await named();
    await libraryRows(`UPDATE faces SET gone = 1, gone_at = 1 WHERE id = ${faces.p3[0]}`);
    await libraryRows(`UPDATE photos SET deleted_at = '2026-01-01T00:00:00Z' WHERE id = ${photos.p2}`);
    expect(await list(`person=${mum}`)).toEqual([faces.p5[0], faces.p1[0]]);
    const all = await get("/api/faces");
    expect(all.faces.map((f) => f.id)).toEqual([...faces.p5, ...faces.p4, faces.p3[1], faces.p3[2], ...faces.p1]);
    expect(all.photos.map((p) => p.id)).toEqual([photos.p5, photos.p4, photos.p3, photos.p1]);
    // A photo whose only face is gone is not listed.
    await libraryRows(`UPDATE faces SET gone = 1, gone_at = 1 WHERE id = ${faces.p4[0]}`);
    expect((await get("/api/faces")).photos.map((p) => p.id)).toEqual([photos.p5, photos.p3, photos.p1]);
  });

  it("keeps the photos a date, a folder or a text search keeps", async () => {
    const { photos, faces, mum, list } = await named();
    expect(await list("from=2020-01-01")).toEqual([...faces.p5, ...faces.p4, ...faces.p3]);
    expect(await list("from=2020-01-01&to=2021-01-01")).toEqual([...faces.p4, ...faces.p3]);
    expect(await list(`from=2020-01-01&to=2021-01-01&person=${mum}`)).toEqual([faces.p3[0]]);
    expect(await list("prefix=/Home")).toEqual(faces.p4);
    expect(await list("prefix=/trips/2019")).toEqual([...faces.p2, ...faces.p1]);
    await libraryRows(`UPDATE photos SET caption = 'a dog on the beach', tags = '["dog"]' WHERE id = ${photos.p1}`);
    await libraryRows(`UPDATE photos SET caption = 'a sofa', tags = '["cat","dog"]' WHERE id = ${photos.p4}`);
    expect(await list("q=dog")).toEqual([...faces.p4, ...faces.p1]);
    expect(await list("q=dog&in=caption")).toEqual(faces.p1);
    expect(await list("q=dog&in=tags")).toEqual([...faces.p4, ...faces.p1]);
    expect(await list("q=cat&in=caption")).toEqual([]);
    expect(await list("q=cat&in=tags")).toEqual(faces.p4);
    expect(await list("q=sofa&in=caption")).toEqual(faces.p4);
    expect(await list("q=home&in=path")).toEqual(faces.p4);
    expect(await list(`q=dog&person=${mum}`)).toEqual([faces.p1[0]]);
    expect(await list("q=!!!")).toEqual([]);
    expect(await list("q=zebra")).toEqual([]);
  });

  it("counts people on the photos a filter keeps, and leaves out those with none", async () => {
    const { mum, bob, cy, vi, get } = await named();
    const people = async (query: string) => ((await J(await call("GET", `/api/people?${query}`, undefined, vi.cookie))) as PeopleResponse).people.map((p) => [p.name, p.faces]);
    expect(await people("")).toEqual([["Bob", 4], ["Cy", 1], ["Mum", 4]]);
    expect(await people("from=2020-01-01")).toEqual([["Bob", 3], ["Cy", 1], ["Mum", 2]]);
    expect(await people("from=2021-01-01")).toEqual([["Bob", 1], ["Mum", 1]]);
    expect(await people("to=2019-12-31")).toEqual([["Bob", 1], ["Mum", 2]]);
    expect(await people("prefix=/Home")).toEqual([["Bob", 1]]); // only p4
    expect(await people(`person=${cy}`)).toEqual([["Bob", 1], ["Cy", 1], ["Mum", 1]]); // those with Cy: p3
    expect(await people(`person=${bob}`)).toEqual([["Bob", 4], ["Cy", 1], ["Mum", 3]]); // p1 p3 p4 p5; Mum is not on p4
    expect(await people(`people=${cy},${mum}`)).toEqual([["Bob", 1], ["Cy", 1], ["Mum", 1]]);
    expect(await people(`people=${bob},${mum}&mode=any&to=2019-12-31`)).toEqual([["Bob", 1], ["Mum", 2]]);
    expect(await people("q=zebra")).toEqual([]);
    expect(await people("q=!!!")).toEqual([]);
    expect(await people(`person=${cy}&from=2021-01-01`)).toEqual([]);
    // `mode`, `in` and `sort` alone narrow nothing.
    expect(await people("mode=any&in=tags&sort=added")).toEqual([["Bob", 4], ["Cy", 1], ["Mum", 4]]);
    // The counts leave out gone faces and removed photos, filtered or not.
    await libraryRows("UPDATE faces SET gone = 1, gone_at = 1 WHERE person_id = " + bob + " AND photo_id IN (SELECT id FROM photos WHERE path_lower LIKE '/trips/2019/p1%')");
    expect(await people("to=2019-12-31")).toEqual([["Mum", 2]]);
    expect(await people("hidden=1&from=2021-01-01")).toEqual([["Bob", 1], ["Mum", 1]]);
    expect((await get("/api/faces?prefix=/trips/2019")).faces).toHaveLength(2);
  });

  it("keeps the order and the cap on unnamed people, and hidden ones only when asked", async () => {
    const { faces } = await library();
    const ed = await signIn("Ed", "editor");
    const mk = async (ids: number[], name?: string) => (await J(await call("PATCH", "/api/faces", name ? { ids, newPerson: name } : { ids, newPerson: "tmp" }, ed.cookie))).person.id as number;
    const named = await mk([faces.p1[0], faces.p3[0]], "Zed");
    const anon = await mk([faces.p1[1], faces.p3[1], faces.p4[0]]);
    await call("PATCH", `/api/people/${anon}`, { name: null }, ed.cookie);
    const hid = await mk([faces.p5[0]], "Hid");
    await call("PATCH", `/api/people/${hid}`, { hidden: true }, ed.cookie);
    const vi = await signIn("Vi", "viewer");
    const people = async (query: string) => ((await J(await call("GET", `/api/people?${query}`, undefined, vi.cookie))) as PeopleResponse).people.map((p) => [p.id, p.faces]);
    // Named first, then the unnamed by size; the filter changes counts, not the order.
    expect(await people("from=2019-01-01")).toEqual([[named, 2], [anon, 3]]);
    expect(await people("to=2020-01-01")).toEqual([[named, 1], [anon, 1]]);
    expect(await people("from=2021-01-01")).toEqual([]);
    expect(await people("from=2021-01-01&hidden=1")).toEqual([[hid, 1]]);
  });
});

describe("errors from the Library", () => {
  // The Library is replaced by one that throws what its methods throw, so every route is held to the same mapping.
  const failing = (message: string) => ({
    ...workerEnv,
    LIBRARY: { idFromName: () => "x", get: () => ({ listPeople: () => { throw new Error(message); } }) },
  }) as unknown as typeof workerEnv;
  const get = async (message: string, cookie: string) => {
    return worker.fetch(new Request(`${ORIGIN}/api/people`, { headers: { Cookie: cookie } }), failing(message));
  };

  it("maps invalid, not found and anything else the same way on every route, including those that never had a catch", async () => {
    const { cookie } = await signIn("Vi", "viewer");
    const bad = await get("invalid: nope", cookie);
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "invalid: nope" });
    expect((await get("not found: nothing", cookie)).status).toBe(404);
    const other = await get("boom", cookie);
    expect(other.status).toBe(500);
    expect(await other.json()).toEqual({ error: "internal error" });
  });

  it("lets a thrown response through unchanged", async () => {
    const { cookie } = await signIn("Vi", "viewer");
    const res = await call("GET", "/api/people/99999", undefined, cookie);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "person not found" });
    expect((await call("GET", "/api/photos?limit=0", undefined, cookie)).status).toBe(400);
  });
});
