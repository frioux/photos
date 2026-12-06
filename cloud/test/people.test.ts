import { beforeEach, describe, expect, it } from "vitest";
import type { PeopleResponse, PersonFacesResponse, PersonSummary, PhotosResponse } from "../src/shared/types";
import worker from "../src/worker/index";
import { call, libraryRows, ORIGIN, reset, signIn, workerEnv } from "./helpers";
import { face, findFaces, ok, seed } from "./runner-helpers";

beforeEach(reset);
const J = (r: Response) => r.json() as Promise<any>;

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
    expect(merged).toMatchObject({ id: mum.id, name: "Mummy Dearest", faces: 3 });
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
    expect(back).toMatchObject({ id: cluster, name: "Dad", faces: 6 });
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

  it("pages a person's faces by photo, leaving out photos removed from Dropbox", async () => {
    const { faces, photos } = await library();
    const ed = await signIn("Ed", "editor");
    const mum = (await J(await call("PATCH", "/api/faces", { ids: [faces.p1[0], faces.p2[0], faces.p3[0], faces.p5[0]], newPerson: "Mum" }, ed.cookie))).person;
    await libraryRows(`UPDATE photos SET deleted_at = '2026-01-01T00:00:00Z' WHERE id = ${photos.p2}`);
    const vi = await signIn("Vi", "viewer");
    const seen: number[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const r: PersonFacesResponse = await J(await call("GET", `/api/people/${mum.id}/faces${cursor ? `?cursor=${cursor}` : ""}`, undefined, vi.cookie));
      expect(r.person).toMatchObject({ id: mum.id, name: "Mum", faces: 3 });
      seen.push(...r.faces.map((f) => f.id));
      cursor = r.nextCursor;
      pages++;
    } while (cursor && pages < 10);
    expect(seen).toEqual([faces.p1[0], faces.p3[0], faces.p5[0]]);
    expect((await call("GET", "/api/people/9999/faces", undefined, vi.cookie)).status).toBe(404);
    expect((await call("GET", `/api/people/${mum.id}/faces?cursor=abc`, undefined, vi.cookie)).status).toBe(400);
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
    const res = await call("GET", "/api/people/99999/faces", undefined, cookie);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "person not found" });
    expect((await call("GET", "/api/photos?limit=0", undefined, cookie)).status).toBe(400);
  });
});
