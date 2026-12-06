import { beforeEach, describe, expect, it } from "vitest";
import type { MergeSuggestion, MixedPerson, SimilarPerson } from "../src/shared/types";
import { call, libraryRows, reset, signIn } from "./helpers";
import { face, findFaces, ok, seed } from "./runner-helpers";

beforeEach(reset);
const J = (r: Response) => r.json() as Promise<any>;

let axis = 0;
// A photo with `n` faces; returns the photo id and the faces.
async function photoWith(n: number): Promise<{ photo: number; faces: number[] }> {
  const photo = await seed(`rb${axis}`);
  const boxes = Array.from({ length: n }, (_, i) => face(axis++ % 500, { x: 0.05 + i * 0.3 }));
  return { photo, faces: await findFaces(photo, boxes) };
}
// An unnamed group made by clustering the faces.
async function cluster(faces: number[]): Promise<number> {
  return (await ok("Clusters", { groups: [faces] })).created[0].person_id;
}
// A group of `photos` photos with two faces each (so `photos` photos with the person twice).
async function twins(photos: number): Promise<{ id: number; faces: number[] }> {
  const faces: number[] = [];
  for (let i = 0; i < photos; i++) faces.push(...(await photoWith(2)).faces);
  return { id: await cluster(faces), faces };
}
const pull = async () => (await ok("PullFaces", { since: "", embeddings: false })).faces as any[];
const reassignSeq = async () => ((await libraryRows("SELECT value FROM sync_state WHERE key = 'reassign_seq'"))[0] as { value: string } | undefined)?.value ?? "0";
const rebuild = (id: number, cookie: string) => call("POST", `/api/people/${id}/rebuild`, {}, cookie);

describe("rebuilding a person", () => {
  it("releases the guessed faces as unassigned with a new rev, keeps the user's, and asks for a reassign pass", async () => {
    const ed = await signIn("Ed", "editor");
    const t = await twins(3);
    const placed = t.faces.slice(0, 2);
    await call("PATCH", "/api/faces", { ids: placed, personId: t.id }, ed.cookie);
    await call("PATCH", `/api/people/${t.id}`, { name: "Kids" }, ed.cookie);
    const before = Object.fromEntries((await pull()).map((f) => [f.id, f.rev ?? null]));
    const seq = Number(await reassignSeq());
    const r = await J(await rebuild(t.id, ed.cookie));
    expect(r).toEqual({ released: 4, kept: 2, gone: false, entries: [expect.any(Number)] });
    const after = await pull();
    for (const f of after.filter((f) => t.faces.includes(f.id))) {
      const user = placed.includes(f.id);
      expect([f.person_id, f.assigned_by]).toEqual(user ? [t.id, "user"] : [null, null]);
    }
    // Only the released faces come again after the watermark taken before.
    const mark = await libraryRows("SELECT MAX(rev) AS r FROM faces");
    expect(Number((mark[0] as any).r)).toBeGreaterThan(Math.max(...Object.values(before).map(Number)));
    expect(await libraryRows(`SELECT COUNT(*) AS n FROM faces WHERE rev = ${(mark[0] as any).r}`)).toEqual([{ n: 4 }]);
    expect(await libraryRows(`SELECT assign_score FROM faces WHERE id IN (${t.faces.join(",")}) AND person_id IS NULL`)).toEqual(Array(4).fill({ assign_score: null }));
    // The person keeps its name, has a valid cover and no rejection was added.
    expect(await J(await call("GET", `/api/people/${t.id}`, undefined, ed.cookie))).toMatchObject({ name: "Kids", faces: 2, coverFaceId: expect.any(Number) });
    expect(placed).toContain((await J(await call("GET", `/api/people/${t.id}`, undefined, ed.cookie))).coverFaceId);
    expect(await libraryRows("SELECT COUNT(*) AS n FROM face_rejections")).toEqual([{ n: 0 }]);
    expect(Number(await reassignSeq())).toBeGreaterThan(seq);
  });

  it("keeps a named person with no placed faces: its cover face stays as the seed, and its pairing and log stay", async () => {
    const ed = await signIn("Ed", "editor");
    const t = await twins(3);
    const other = await cluster((await photoWith(1)).faces.concat((await photoWith(1)).faces, (await photoWith(1)).faces, (await photoWith(1)).faces, (await photoWith(1)).faces));
    await call("PATCH", `/api/people/${t.id}`, { name: "Kids" }, ed.cookie);
    const [a, b] = t.faces;
    await libraryRows(`INSERT INTO face_rejections (face_id, person_id) VALUES (${other}, ${t.id})`);
    await ok("SimilarityReplace", { generation: 1, final: true, pairs: [{ person_a: t.id, person_b: other, score: 0.5, faces_a: [a], faces_b: [] }] });
    await call("POST", `/api/people/${other}/different`, { other: t.id }, ed.cookie);
    const cover = (await J(await call("GET", `/api/people/${t.id}`, undefined, ed.cookie))).coverFaceId;
    const mark = (await ok("PullPeople", { since: "", limit: 1000 })).next;
    expect(await J(await rebuild(t.id, ed.cookie))).toEqual({ released: 5, kept: 1, gone: false, entries: [expect.any(Number)] });
    expect(await J(await call("GET", `/api/people/${t.id}`, undefined, ed.cookie))).toMatchObject({ name: "Kids", faces: 1, coverFaceId: cover });
    expect(await libraryRows(`SELECT id, assigned_by FROM faces WHERE person_id = ${t.id}`)).toEqual([{ id: cover, assigned_by: "auto" }]);
    expect((await ok("PullPeople", { since: mark })).people).toEqual([]);
    expect(await libraryRows(`SELECT COUNT(*) AS n FROM person_similarity WHERE person_a = ${t.id} OR person_b = ${t.id}`)).toEqual([{ n: 1 }]);
    expect(await libraryRows(`SELECT COUNT(*) AS n FROM person_different WHERE person_a = ${t.id} OR person_b = ${t.id}`)).toEqual([{ n: 1 }]);
    expect(b).toBeDefined();
  });

  it("deletes an unnamed person left with no faces, and the merges logged into it, but keeps its rebuild entry", async () => {
    const ed = await signIn("Ed", "editor");
    const t = await twins(3);
    const other = await cluster((await photoWith(1)).faces.concat((await photoWith(1)).faces, (await photoWith(1)).faces, (await photoWith(1)).faces, (await photoWith(1)).faces));
    const [a, b] = t.faces;
    await libraryRows(`INSERT INTO face_rejections (face_id, person_id) VALUES (${other}, ${t.id})`);
    await ok("SimilarityReplace", { generation: 1, final: true, pairs: [{ person_a: t.id, person_b: other, score: 0.5, faces_a: [a], faces_b: [] }] });
    await call("POST", `/api/people/${other}/different`, { other: t.id }, ed.cookie);
    await libraryRows(`INSERT INTO change_log (kind, at, person_id, source_id, score, faces, face_ids) VALUES ('auto_merge', 1, ${t.id}, 99, 0.9, 1, '[${b}]')`);
    const mark = (await ok("PullPeople", { since: "", limit: 1000 })).next;
    expect(await J(await rebuild(t.id, ed.cookie))).toEqual({ released: 6, kept: 0, gone: true, entries: [expect.any(Number)] });
    expect((await call("GET", `/api/people/${t.id}`, undefined, ed.cookie)).status).toBe(404);
    expect((await ok("PullPeople", { since: mark })).people).toEqual([{ id: t.id, gone: true }]);
    expect(await libraryRows(`SELECT COUNT(*) AS n FROM face_rejections WHERE person_id = ${t.id}`)).toEqual([{ n: 0 }]);
    expect(await libraryRows(`SELECT kind FROM change_log WHERE person_id = ${t.id}`)).toEqual([{ kind: "rebuild" }]);
    expect(await libraryRows(`SELECT COUNT(*) AS n FROM person_similarity WHERE person_a = ${t.id} OR person_b = ${t.id}`)).toEqual([{ n: 0 }]);
    expect(await libraryRows(`SELECT COUNT(*) AS n FROM person_different WHERE person_a = ${t.id} OR person_b = ${t.id}`)).toEqual([{ n: 0 }]);
    expect((await pull()).filter((f) => t.faces.includes(f.id)).every((f) => f.person_id === null && f.assigned_by === null)).toBe(true);
  });

  it("rebuilds a person with thousands of guessed faces and one placed face through the route, and undoes it", async () => {
    const ed = await signIn("Ed", "editor");
    const t = await twins(3);
    const photo = (await libraryRows<{ photo_id: number }>(`SELECT photo_id FROM faces WHERE id = ${t.faces[0]}`))[0].photo_id;
    await call("PATCH", `/api/people/${t.id}`, { name: "Big" }, ed.cookie);
    const N = 5000;
    await libraryRows(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${N})
       INSERT INTO faces (photo_id, x, y, w, h, det_score, embedding, person_id, assigned_by, rev) SELECT ${photo}, 0.1, 0.1, 0.1, 0.1, 0.5, zeroblob(2048), ${t.id}, 'auto', 1 FROM n`,
    );
    const placed = (await libraryRows<{ id: number }>(`SELECT id FROM faces WHERE person_id = ${t.id} ORDER BY id DESC LIMIT 1`))[0].id;
    await call("PATCH", "/api/faces", { ids: [placed], personId: t.id }, ed.cookie);
    const res = await rebuild(t.id, ed.cookie);
    expect(res.status).toBe(200);
    const r = await J(res);
    expect(r).toMatchObject({ released: N + 5, kept: 1, gone: false });
    expect(await J(await call("GET", `/api/people/${t.id}`, undefined, ed.cookie))).toMatchObject({ name: "Big", faces: 1 });
    const [c] = (await J(await call("GET", "/api/changes", undefined, ed.cookie))).changes;
    expect(c).toMatchObject({ id: r.entries[0], kind: "rebuild", faces: N + 5, name: "Big", person: { id: t.id } });
    const undone = await J(await call("POST", `/api/changes/${r.entries[0]}/undo`, {}, ed.cookie));
    expect(undone.person).toMatchObject({ id: t.id, name: "Big", faces: N + 6 });
    expect((await call("POST", `/api/changes/${r.entries[0]}/undo`, {}, ed.cookie)).status).toBe(400);
  });

  it("undoes a rebuild: faces go back as automatic where they are now, except one a user placed since, and a deleted person is made again", async () => {
    const ed = await signIn("Ed", "editor");
    const v = await signIn("Vi", "viewer");
    const t = await twins(3);
    await call("PATCH", `/api/people/${t.id}`, { hidden: true }, ed.cookie);
    const r = await J(await rebuild(t.id, ed.cookie));
    expect(r.gone).toBe(true);
    // The runner puts two faces into a new group, a user places another, and one stays unassigned.
    const grp = await cluster(t.faces.slice(0, 5));
    await call("PATCH", `/api/faces/${t.faces[0]}`, { newPerson: "Placed" }, ed.cookie);
    expect((await call("POST", `/api/changes/${r.entries[0]}/undo`, {}, v.cookie)).status).toBe(403);
    const reqSeq = await reassignSeq();
    const back = (await J(await call("POST", `/api/changes/${r.entries[0]}/undo`, {}, ed.cookie))).person;
    expect(back).toMatchObject({ name: null, hidden: true, faces: 5 });
    expect(back.id).not.toBe(t.id);
    expect(await libraryRows(`SELECT COUNT(*) AS n FROM people WHERE id = ${grp}`)).toEqual([{ n: 0 }]); // emptied, so deleted
    expect(await libraryRows(`SELECT person_id FROM faces WHERE id = ${t.faces[0]}`)).not.toEqual([{ person_id: back.id }]);
    expect(await libraryRows(`SELECT DISTINCT assigned_by FROM faces WHERE person_id = ${back.id}`)).toEqual([{ assigned_by: "auto" }]);
    expect(Number(await reassignSeq())).toBeGreaterThan(Number(reqSeq));
    expect((await J(await call("GET", "/api/changes", undefined, ed.cookie))).changes).toEqual([]);
  });

  it("rebuilds a list of people in one call, is for editors, and refuses bad lists", async () => {
    const ed = await signIn("Ed", "editor");
    const v = await signIn("Vi", "viewer");
    const [a, b] = [await twins(3), await twins(3)];
    expect((await rebuild(a.id, v.cookie)).status).toBe(403);
    expect((await call("POST", "/api/people/rebuild", { ids: [a.id] }, v.cookie)).status).toBe(403);
    expect((await rebuild(9999, ed.cookie)).status).toBe(404);
    for (const ids of [[], "x", [0], Array.from({ length: 201 }, (_, i) => i + 1)]) expect((await call("POST", "/api/people/rebuild", { ids }, ed.cookie)).status).toBe(400);
    expect(await J(await call("POST", "/api/people/rebuild", { ids: [a.id, b.id, 9999, a.id] }, ed.cookie))).toEqual({ people: 2, released: 12, kept: 0, gone: 2, entries: [expect.any(Number), expect.any(Number)] });
  });
});

describe("people who look mixed up", () => {
  it("lists those with two faces in many photos, most first, and leaves out the hidden and the honest few", async () => {
    const ed = await signIn("Ed", "editor");
    const big = await twins(4);
    const mid = await twins(3);
    const hidden = await twins(3);
    await call("PATCH", `/api/people/${hidden.id}`, { hidden: true }, ed.cookie);
    // Two doubles only: under the minimum.
    await cluster([...(await photoWith(2)).faces, ...(await photoWith(2)).faces, ...(await photoWith(1)).faces]);
    const r = (await J(await call("GET", "/api/people/mixed", undefined, ed.cookie))).people as MixedPerson[];
    expect(r.map((m) => [m.person.id, m.twice, m.photos])).toEqual([[big.id, 4, 4], [mid.id, 3, 3]]);
    expect(r[0].person).toMatchObject({ id: big.id, faces: 8 });
    expect((await call("GET", "/api/people/mixed", undefined, (await signIn("Vi", "viewer")).cookie)).status).toBe(403);
  });

  it("does not count a person with few doubles among many photos", async () => {
    const ed = await signIn("Ed", "editor");
    const faces: number[] = [];
    for (let i = 0; i < 3; i++) faces.push(...(await photoWith(2)).faces);
    for (let i = 0; i < 150; i++) faces.push(...(await photoWith(1)).faces);
    await cluster(faces);
    expect((await J(await call("GET", "/api/people/mixed", undefined, ed.cookie))).people).toEqual([]);
  }, 20_000);
});

describe("people who are together", () => {
  // Two groups that share `shared` photos, each also with `own` photos of their own (>= 5 faces each).
  async function siblings(shared: number, own: number) {
    const a: number[] = [], b: number[] = [];
    for (let i = 0; i < shared; i++) {
      const p = await photoWith(2);
      a.push(p.faces[0]);
      b.push(p.faces[1]);
    }
    for (let i = 0; i < own; i++) {
      a.push(...(await photoWith(1)).faces);
      b.push(...(await photoWith(1)).faces);
    }
    return { a: await cluster(a), b: await cluster(b) };
  }
  const merges = (a: number, b: number) => ok("ProposeMerges", { merges: [{ person_a: a, person_b: b, score: 0.9 }] });

  it("refuses an automatic merge of people often in the same photo, but merges those sharing only one or two", async () => {
    const ed = await signIn("Ed", "editor");
    const sib = await siblings(3, 5);
    expect((await merges(sib.a, sib.b)).refused).toEqual([{ index: 0, reason: "together" }]);
    const few = await siblings(2, 5);
    expect((await merges(few.a, few.b)).applied).toHaveLength(1);
    // Three shared photos among a hundred is under the share: honest overlap, merged.
    const many = await siblings(3, 70);
    expect((await merges(many.a, many.b)).applied).toHaveLength(1);
    // A user's own merge is never refused for it.
    const sib2 = await siblings(4, 4);
    expect((await call("POST", `/api/people/${sib2.a}/merge`, { from: sib2.b }, ed.cookie)).status).toBe(200);
  }, 20_000);

  it("leaves them out of similar people and suggestions, and paging still reaches later pairs", async () => {
    const ed = await signIn("Ed", "editor");
    const sib = await siblings(3, 5);
    const c = await siblings(0, 5);
    await ok("SimilarityReplace", {
      generation: 1, final: true,
      pairs: [{ person_a: sib.a, person_b: sib.b, score: 0.95, faces_a: [], faces_b: [] }, { person_a: sib.a, person_b: c.a, score: 0.9, faces_a: [], faces_b: [] }, { person_a: sib.b, person_b: c.b, score: 0.8, faces_a: [], faces_b: [] }],
    });
    const similar = (await J(await call("GET", `/api/people/${sib.a}/similar`, undefined, ed.cookie))).similar as SimilarPerson[];
    expect(similar.map((s) => s.person.id)).toEqual([c.a]);
    const seen: number[][] = [];
    let cursor: string | null = null;
    for (let pages = 0; pages < 5; pages++) {
      const r: { suggestions: MergeSuggestion[]; nextCursor: string | null } = await J(await call("GET", `/api/merge-suggestions?limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, undefined, ed.cookie));
      seen.push(...r.suggestions.map((s) => [s.a.id, s.b.id]));
      cursor = r.nextCursor;
      if (!cursor) break;
    }
    const key = (x: number, y: number) => (x < y ? [x, y] : [y, x]);
    expect(seen).toEqual([key(sib.a, c.a), key(sib.b, c.b)]);
    expect(cursor).toBeNull();
  });
});
