import { beforeEach, describe, expect, it } from "vitest";
import type { Change, MergeSuggestion, PersonSummary, SimilarPerson } from "../src/shared/types";
import { call, libraryRows, reset, signIn } from "./helpers";
import { err, face, findFaces, ok, seed } from "./runner-helpers";

beforeEach(reset);
const J = (r: Response) => r.json() as Promise<any>;

let axis = 0;
// An unnamed group of `n` faces made by clustering (each face its own photo and its own axis). Returns the person and faces.
async function group(n = 5): Promise<{ id: number; faces: number[] }> {
  const faces: number[] = [];
  for (let i = 0; i < n; i++) faces.push(...(await findFaces(await seed(`g${axis}`), [face(axis++ % 500)])));
  const { created } = await ok("Clusters", { groups: [faces] });
  return { id: created[0].person_id, faces };
}

// A named person whose `n` faces a user placed.
async function named(name: string, cookie: string, n = 1): Promise<{ id: number; faces: number[] }> {
  const faces: number[] = [];
  for (let i = 0; i < n; i++) faces.push(...(await findFaces(await seed(`n${axis}`), [face(axis++ % 500)])));
  const r = await J(await call("PATCH", "/api/faces", { ids: faces, newPerson: name }, cookie));
  return { id: r.person.id, faces };
}

const pair = (a: number, b: number, score: number, facesA: number[] = [], facesB: number[] = []) => ({ person_a: a, person_b: b, score, faces_a: facesA, faces_b: facesB });
let generation = 0;
const replace = (pairs: unknown[], final = true, g = ++generation) => ok("SimilarityReplace", { generation: g, pairs, final });
const personCount = async (id: number) => ((await libraryRows(`SELECT COUNT(*) AS n FROM people WHERE id = ${id}`))[0] as { n: number }).n;
const owner = () => signIn("Own", "owner");

describe("SimilarityReplace", () => {
  it("stores pairs in order, keeps what shows the match, and swaps a whole generation in at once", async () => {
    const ed = await signIn("Ed", "editor");
    const a = await group(), b = await group(), c = await group();
    const g1 = ++generation;
    // Higher id first and a face of the wrong person: both are put right or dropped.
    expect(await replace([pair(b.id, a.id, 0.8, [b.faces[0], a.faces[1]], [a.faces[0]]), pair(a.id, 9999, 0.7), pair(a.id, a.id, 0.9)], true, g1)).toEqual({ stored: 1, skipped: 2, live: true });
    let similar = (await J(await call("GET", `/api/people/${a.id}/similar`, undefined, ed.cookie))).similar as SimilarPerson[];
    expect(similar).toHaveLength(1);
    expect(similar[0]).toMatchObject({ person: { id: b.id }, score: 0.8, mine: [{ id: a.faces[0], photoId: expect.any(Number) }], theirs: [{ id: b.faces[0] }] });
    similar = (await J(await call("GET", `/api/people/${b.id}/similar`, undefined, ed.cookie))).similar;
    expect(similar[0]).toMatchObject({ person: { id: a.id }, mine: [{ id: b.faces[0] }], theirs: [{ id: a.faces[0] }] });

    // A new generation is staged over several calls and invisible until the last one.
    const g2 = ++generation;
    await replace([pair(a.id, c.id, 0.6)], false, g2);
    await replace([pair(b.id, c.id, 0.5)], false, g2);
    expect((await J(await call("GET", `/api/people/${a.id}/similar`, undefined, ed.cookie))).similar.map((s: SimilarPerson) => s.person.id)).toEqual([b.id]);
    expect(await replace([], true, g2)).toEqual({ stored: 0, skipped: 0, live: true });
    expect((await J(await call("GET", `/api/people/${a.id}/similar`, undefined, ed.cookie))).similar.map((s: SimilarPerson) => s.person.id)).toEqual([c.id]);
    expect(await libraryRows("SELECT DISTINCT generation FROM person_similarity")).toEqual([{ generation: g2 }]);
    // The live generation is not added to; an unfinished one is dropped when another starts.
    await err("SimilarityReplace", { generation: g2, pairs: [] }, "conflict");
    await replace([pair(a.id, b.id, 0.4)], false, 900);
    await replace([pair(a.id, b.id, 0.4)], false, 901);
    expect(await libraryRows("SELECT DISTINCT generation FROM person_similarity ORDER BY 1")).toEqual([{ generation: g2 }, { generation: 901 }]);
    // An empty final list is a result: nobody is similar.
    await replace([], true, 902);
    expect(await libraryRows("SELECT COUNT(*) AS n FROM person_similarity")).toEqual([{ n: 0 }]);
  });

  it("clears the other generations once, when a generation starts, not at every chunk of it", async () => {
    const a = await group(), b = await group();
    const g = ++generation;
    await replace([pair(a.id, b.id, 0.4)], false, 800);
    await replace([pair(a.id, b.id, 0.5)], false, g);
    expect(await libraryRows("SELECT DISTINCT generation FROM person_similarity")).toEqual([{ generation: g }]);
    await libraryRows("INSERT INTO person_similarity (generation, person_a, person_b, score, faces_a, faces_b) VALUES (801, ?, ?, 0.1, '[]', '[]')", a.id, b.id);
    await replace([], false, g);
    expect(await libraryRows("SELECT DISTINCT generation FROM person_similarity ORDER BY 1")).toEqual([{ generation: g }, { generation: 801 }]);
    await replace([], true, g);
    expect(await libraryRows("SELECT DISTINCT generation FROM person_similarity")).toEqual([{ generation: g }]);
  });

  it("refuses bad arguments and more pairs than a call may carry", async () => {
    const a = await group();
    await err("SimilarityReplace", { pairs: [] }, "invalid");
    await err("SimilarityReplace", { generation: 0, pairs: [] }, "invalid");
    await err("SimilarityReplace", { generation: 1 }, "invalid");
    await err("SimilarityReplace", { generation: 1, pairs: [pair(a.id, 2, 1.5)] }, "invalid");
    await err("SimilarityReplace", { generation: 1, pairs: [pair(a.id, 2, 0.5, [1, 2, 3, 4, 5, 6, 7, 8, 9])] }, "invalid");
    await err("SimilarityReplace", { generation: 1, pairs: Array.from({ length: 501 }, () => pair(1, 2, 0.5)) }, "invalid");
    expect(await libraryRows("SELECT COUNT(*) AS n FROM person_similarity")).toEqual([{ n: 0 }]);
  });
});

describe("reading similar people and merge suggestions", () => {
  it("ranks others by score and leaves out the hidden and the ones decided different", async () => {
    const ed = await signIn("Ed", "editor");
    const me = await named("Me", ed.cookie);
    const [hi, mid, hid, no] = [await group(), await group(), await group(), await group()];
    await call("PATCH", `/api/people/${hid.id}`, { hidden: true }, ed.cookie);
    await replace([pair(me.id, mid.id, 0.6), pair(hi.id, me.id, 0.9), pair(me.id, hid.id, 0.95), pair(me.id, no.id, 0.8), pair(mid.id, hi.id, 0.7)]);
    expect((await call("POST", `/api/people/${me.id}/different`, { other: no.id }, ed.cookie)).status).toBe(200);
    const r = await J(await call("GET", `/api/people/${me.id}/similar`, undefined, ed.cookie));
    expect(r.similar.map((s: SimilarPerson) => [s.person.id, s.score])).toEqual([[hi.id, 0.9], [mid.id, 0.6]]);
    expect(r.similar[0].person).toMatchObject({ faces: 5, name: null, coverFaceId: expect.any(Number) });
    // With no face given for a side, the cover stands for it.
    expect(r.similar[0].theirs).toEqual([{ id: r.similar[0].person.coverFaceId, photoId: expect.any(Number) }]);
    expect((await J(await call("GET", `/api/people/${me.id}/similar?limit=1`, undefined, ed.cookie))).similar).toHaveLength(1);
    expect((await call("GET", "/api/people/9999/similar", undefined, ed.cookie)).status).toBe(404);
  });

  it("lists the best pairs of the library with named people first, in pages, and drops pairs once decided", async () => {
    const ed = await signIn("Ed", "editor");
    const ann = await named("Ann", ed.cookie);
    const [u1, u2, u3] = [await group(), await group(), await group()];
    await replace([pair(u1.id, u2.id, 0.95), pair(u2.id, u3.id, 0.9), pair(ann.id, u3.id, 0.55), pair(ann.id, u1.id, 0.5), pair(u1.id, u3.id, 0.85)]);
    const page = async (cursor: string | null) => J(await call("GET", `/api/merge-suggestions?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, undefined, ed.cookie));
    const seen: [number, number][] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const r: { suggestions: MergeSuggestion[]; nextCursor: string | null } = await page(cursor);
      for (const s of r.suggestions) seen.push([s.a.id, s.b.id]);
      cursor = r.nextCursor;
      pages++;
    } while (cursor && pages < 10);
    expect(pages).toBe(3);
    const key = (x: number, y: number): [number, number] => (x < y ? [x, y] : [y, x]);
    expect(seen).toEqual([key(ann.id, u3.id), key(ann.id, u1.id), key(u1.id, u2.id), key(u2.id, u3.id), key(u1.id, u3.id)]);
    expect((await page(null)).suggestions[0]).toMatchObject({ score: 0.55, facesA: [{ id: expect.any(Number), photoId: expect.any(Number) }], facesB: [{ id: expect.any(Number), photoId: expect.any(Number) }] });
    // Decided and hidden pairs are gone from the list.
    await call("POST", `/api/people/${u1.id}/different`, { other: u2.id }, ed.cookie);
    await call("PATCH", `/api/people/${u3.id}`, { hidden: true }, ed.cookie);
    expect((await J(await call("GET", "/api/merge-suggestions", undefined, ed.cookie))).suggestions.map((s: MergeSuggestion) => [s.a.id, s.b.id])).toEqual([key(ann.id, u1.id)]);
    expect((await call("GET", "/api/merge-suggestions?cursor=abc", undefined, ed.cookie)).status).toBe(400);
  });

  it("is for editors and the owner, not viewers or the signed out", async () => {
    const vi = await signIn("Vi", "viewer");
    const ed = await signIn("Ed", "editor");
    const a = await group(), b = await group();
    for (const [method, path, body] of [
      ["GET", `/api/people/${a.id}/similar`], ["GET", "/api/merge-suggestions"], ["GET", "/api/changes"],
      ["POST", `/api/people/${a.id}/different`, { other: b.id }], ["POST", "/api/changes/1/undo", {}], ["PUT", "/api/auto-merge", { enabled: false }],
    ] as [string, string, unknown?][]) {
      expect((await call(method, path, body, vi.cookie)).status, `${method} ${path} viewer`).toBe(403);
      expect((await call(method, path, body)).status, `${method} ${path} signed out`).toBe(401);
    }
    expect((await call("PUT", "/api/auto-merge", { enabled: false }, ed.cookie)).status).toBe(403); // the owner's switch
    expect((await call("POST", `/api/people/${a.id}/different`, { other: b.id }, ed.cookie, "https://evil.test")).status).toBe(403);
    for (const body of [{}, { other: a.id }, { other: "x" }]) expect((await call("POST", `/api/people/${a.id}/different`, body, ed.cookie)).status).toBe(400);
    expect((await call("POST", `/api/people/${a.id}/different`, { other: 9999 }, ed.cookie)).status).toBe(404);
  });
});

describe("different people", () => {
  it("is recorded once, learned by the runner in pages, and carried to the person a merge leaves", async () => {
    const ed = await signIn("Ed", "editor");
    const [a, b, c, d] = [await group(), await group(), await group(), await group()];
    await call("POST", `/api/people/${b.id}/different`, { other: a.id }, ed.cookie);
    await call("POST", `/api/people/${a.id}/different`, { other: b.id }, ed.cookie); // the same pair again
    await call("POST", `/api/people/${a.id}/different`, { other: d.id }, ed.cookie);
    expect(await libraryRows("SELECT person_a, person_b, by_user FROM person_different ORDER BY id")).toEqual([
      { person_a: a.id, person_b: b.id, by_user: ed.id }, { person_a: a.id, person_b: d.id, by_user: ed.id },
    ]);
    const first = await ok("PullDifferent", { limit: 1 });
    expect(first).toEqual({ pairs: [{ person_a: a.id, person_b: b.id }], next: expect.any(String), more: true });
    const rest = await ok("PullDifferent", { since: first.next, limit: 1 });
    expect(rest).toMatchObject({ pairs: [{ person_a: a.id, person_b: d.id }], more: false });
    expect(await ok("PullDifferent", { since: rest.next })).toEqual({ pairs: [], next: rest.next, more: false });
    await err("PullDifferent", { since: "x" }, "invalid");

    // A is merged into C (a user's merge): A's decisions pass to C, and the runner hears of them again.
    await call("POST", `/api/people/${c.id}/different`, { other: a.id }, ed.cookie); // the pair the merge makes one
    await call("POST", `/api/people/${c.id}/merge`, { from: a.id }, ed.cookie);
    expect(await libraryRows("SELECT person_a, person_b FROM person_different ORDER BY person_a, person_b")).toEqual([
      { person_a: b.id, person_b: c.id }, { person_a: c.id, person_b: d.id },
    ]);
    const heard = await ok("PullDifferent", { since: rest.next });
    expect(heard.pairs).toEqual(expect.arrayContaining([{ person_a: b.id, person_b: c.id }, { person_a: c.id, person_b: d.id }]));
    // ...and holds for the automatic merge: C and B are never merged by the runner.
    expect((await ok("ProposeMerges", { merges: [{ person_a: c.id, person_b: b.id, score: 0.9 }] })).refused).toEqual([{ index: 0, reason: "different" }]);
    // A person who is gone leaves no decisions behind.
    await call("PATCH", "/api/faces", { ids: b.faces, personId: d.id }, ed.cookie);
    expect(await personCount(b.id)).toBe(0);
    expect(await libraryRows(`SELECT COUNT(*) AS n FROM person_different WHERE person_a = ${b.id} OR person_b = ${b.id}`)).toEqual([{ n: 0 }]);
  });

  it("passes a merged-away person's similarity pairs to the survivor, drops an emptied person's, and asks for a reassign pass", async () => {
    const ed = await signIn("Ed", "editor");
    const [a, b, c, d] = [await group(), await group(), await group(), await group()];
    await replace([pair(a.id, b.id, 0.9), pair(a.id, c.id, 0.6, [a.faces[0]], [c.faces[0]]), pair(b.id, c.id, 0.7, [b.faces[1]], [c.faces[1]]), pair(b.id, d.id, 0.5), pair(a.id, d.id, 0.65)]);
    await call("POST", `/api/people/${a.id}/merge`, { from: b.id }, ed.cookie);
    // The survivor still has someone to be compared with: its own pairs and the other's, the higher score of the two.
    expect(await libraryRows("SELECT person_a, person_b, score FROM person_similarity ORDER BY score DESC")).toEqual([
      { person_a: a.id, person_b: c.id, score: 0.7 },
      { person_a: a.id, person_b: d.id, score: 0.65 },
    ]);
    const similar: SimilarPerson[] = (await J(await call("GET", `/api/people/${a.id}/similar`, undefined, ed.cookie))).similar;
    expect(similar[0]).toMatchObject({ person: { id: c.id }, score: 0.7, mine: [{ id: b.faces[1] }], theirs: [{ id: c.faces[1] }] });
    expect(await libraryRows("SELECT value FROM sync_state WHERE key = 'reassign_seq'")).toEqual([{ value: "1" }]);
    await replace([pair(a.id, c.id, 0.8)]);
    await call("PATCH", "/api/faces", { ids: c.faces, newPerson: "Cee" }, ed.cookie); // the group empties and goes
    expect(await personCount(c.id)).toBe(0);
    expect(await libraryRows("SELECT COUNT(*) AS n FROM person_similarity")).toEqual([{ n: 0 }]);
  });
});

describe("ProposeMerges", () => {
  const propose = (...ps: [number, number, number][]) => ok("ProposeMerges", { merges: ps.map(([a, b, s]) => ({ person_a: a, person_b: b, score: s })) });

  it("merges an unnamed group into a named person, keeping the faces automatic, and refuses two named people", async () => {
    const ed = await signIn("Ed", "editor");
    const mum = await named("Mum", ed.cookie, 2);
    const dad = await named("Dad", ed.cookie);
    const g = await group();
    const seq = () => libraryRows("SELECT value FROM sync_state WHERE key = 'reassign_seq'");
    const wanted = await seq();
    const r = await propose([dad.id, mum.id, 0.99], [g.id, mum.id, 0.8]);
    expect(r).toEqual({ enabled: true, applied: [{ from: g.id, into: mum.id, faces: 5 }], refused: [{ index: 0, reason: "both_named" }] });
    expect(await personCount(g.id)).toBe(0);
    expect(await personCount(dad.id)).toBe(1);
    const mine = await libraryRows(`SELECT assigned_by, COUNT(*) AS n FROM faces WHERE person_id = ${mum.id} GROUP BY assigned_by ORDER BY 1`);
    expect(mine).toEqual([{ assigned_by: "auto", n: 5 }, { assigned_by: "user", n: 2 }]); // the group's faces stay automatic
    // The runner hears of the moved faces; no reassign pass is asked for by a merge it proposed.
    expect((await ok("PullFaces", { since: "", embeddings: false })).faces.filter((f: any) => g.faces.includes(f.id)).map((f: any) => [f.person_id, f.assigned_by])).toEqual(g.faces.map(() => [mum.id, "auto"]));
    expect(await seq()).toEqual(wanted);
    const log = await libraryRows("SELECT kind, source_id, person_id, score, faces, face_ids, by_user FROM change_log");
    expect(log).toEqual([{ kind: "auto_merge", source_id: g.id, person_id: mum.id, score: 0.8, faces: 5, face_ids: JSON.stringify(g.faces), by_user: null }]);
  });

  it("merges two unnamed groups with the larger surviving, the lower id on a tie", async () => {
    const [small, big, same1, same2] = [await group(5), await group(7), await group(5), await group(5)];
    const r = await propose([small.id, big.id, 0.7], [same2.id, same1.id, 0.7]);
    expect(r.applied).toEqual([{ from: small.id, into: big.id, faces: 5 }, { from: same2.id, into: same1.id, faces: 5 }]);
    expect(await libraryRows(`SELECT COUNT(*) AS n FROM faces WHERE person_id = ${big.id}`)).toEqual([{ n: 12 }]);
    expect(await libraryRows(`SELECT COUNT(*) AS n FROM faces WHERE person_id = ${same1.id}`)).toEqual([{ n: 10 }]);
  });

  it("refuses hidden people, a person who is gone, the same person, a face a user rejected, and bad arguments", async () => {
    const ed = await signIn("Ed", "editor");
    const mum = await named("Mum", ed.cookie);
    const [hid, ok1, ok2, rej] = [await group(), await group(), await group(), await group()];
    await call("PATCH", `/api/people/${hid.id}`, { hidden: true }, ed.cookie);
    // A user said one face of `rej` is not Mum.
    await libraryRows(`INSERT OR IGNORE INTO face_rejections (face_id, person_id) VALUES (${rej.faces[1]}, ${mum.id})`);
    const r = await propose([hid.id, mum.id, 0.9], [ok1.id, 99999, 0.9], [ok1.id, ok1.id, 0.9], [rej.id, mum.id, 0.9], [ok1.id, ok2.id, 0.9]);
    expect(r.refused).toEqual([
      { index: 0, reason: "hidden" }, { index: 1, reason: "no_such_person" }, { index: 2, reason: "same" }, { index: 3, reason: "rejected" },
    ]);
    expect(r.applied).toHaveLength(1);
    await err("ProposeMerges", { merges: [{ person_a: 1, person_b: 2, score: 2 }] }, "invalid");
    await err("ProposeMerges", {}, "invalid");
    await err("ProposeMerges", { merges: Array.from({ length: 101 }, () => ({ person_a: 1, person_b: 2, score: 0.5 })) }, "invalid");
  });

  it("can be switched off by the owner, and the runner is told with Claim and Report", async () => {
    const own = await owner();
    const a = await group(), b = await group();
    expect((await ok("Claim", { kinds: ["faces"] })).auto_merge).toBe(true);
    expect(await J(await call("GET", "/api/changes", undefined, own.cookie))).toEqual({ enabled: true, changes: [] });
    expect(await J(await call("PUT", "/api/auto-merge", { enabled: false }, own.cookie))).toEqual({ enabled: false });
    expect((await call("PUT", "/api/auto-merge", { enabled: "no" }, own.cookie)).status).toBe(400);
    expect((await ok("Claim", { kinds: ["faces"] })).auto_merge).toBe(false);
    expect(await ok("Report", { kinds: [] })).toMatchObject({ auto_merge: false });
    expect(await propose([a.id, b.id, 0.9])).toEqual({ enabled: false, applied: [], refused: [{ index: 0, reason: "disabled" }] });
    expect(await personCount(a.id)).toBe(1);
    await call("PUT", "/api/auto-merge", { enabled: true }, own.cookie);
    expect(await ok("Report", { kinds: [] })).toMatchObject({ auto_merge: true });
    expect((await propose([a.id, b.id, 0.9])).applied).toHaveLength(1);
  });

  it("logs each merge and undoes exactly those faces into a fresh unnamed group that is never merged back", async () => {
    const ed = await signIn("Ed", "editor");
    const mum = await named("Mum", ed.cookie);
    const g = await group();
    await propose([g.id, mum.id, 0.8]);
    // One face has since gone elsewhere (a user's decision), one is confirmed by a user.
    const other = await named("Other", ed.cookie);
    await call("PATCH", `/api/faces/${g.faces[0]}`, { personId: other.id }, ed.cookie);
    await call("PATCH", `/api/faces/${g.faces[1]}`, { personId: mum.id }, ed.cookie);
    const { changes: merges, enabled } = await J(await call("GET", "/api/changes", undefined, ed.cookie));
    expect(enabled).toBe(true);
    expect(merges as Change[]).toMatchObject([{ faces: 5, score: 0.8, person: { id: mum.id, name: "Mum" } }]);
    // The faces that moved and are still there, to judge the merge by: not the one that went elsewhere.
    expect((merges as Change[])[0].moved.map((f) => f.id).sort((x, y) => x - y)).toEqual(g.faces.slice(1));
    expect((merges as Change[])[0].moved[0].photoId).toEqual(expect.any(Number));
    expect((await call("POST", "/api/changes/9999/undo", {}, ed.cookie)).status).toBe(404);

    const undone = await J(await call("POST", `/api/changes/${merges[0].id}/undo`, {}, ed.cookie));
    const fresh: PersonSummary = undone.person;
    expect(fresh).toMatchObject({ name: null, faces: 4 });
    expect(fresh.id).not.toBe(g.id);
    expect((await libraryRows(`SELECT id FROM faces WHERE person_id = ${fresh.id} ORDER BY id`)).map((r) => r.id)).toEqual(g.faces.slice(1));
    expect(await libraryRows(`SELECT assigned_by FROM faces WHERE id = ${g.faces[0]}`)).toEqual([{ assigned_by: "user" }]); // not touched
    // The automatic faces are "not Mum" now; the user's face keeps its decision and is not rejected.
    expect((await libraryRows(`SELECT face_id FROM face_rejections WHERE person_id = ${mum.id} ORDER BY face_id`)).map((r) => r.face_id)).toEqual(g.faces.slice(2));
    expect(await libraryRows(`SELECT assigned_by, COUNT(*) AS n FROM faces WHERE person_id = ${fresh.id} GROUP BY 1`)).toEqual([{ assigned_by: "auto", n: 3 }, { assigned_by: "user", n: 1 }]);
    // Different people, so it does not happen again; the runner may not put the faces back either.
    expect((await propose([fresh.id, mum.id, 0.95])).refused).toEqual([{ index: 0, reason: "different" }]);
    expect((await ok("Assign", { assignments: [{ face_id: g.faces[2], person_id: mum.id, score: 0.9 }] })).skipped).toEqual([{ face_id: g.faces[2], reason: "rejected" }]);
    expect(await J(await call("GET", "/api/changes", undefined, ed.cookie))).toMatchObject({ changes: [] });
    expect((await call("POST", `/api/changes/${merges[0].id}/undo`, {}, ed.cookie)).status).toBe(400); // once
    expect(await libraryRows("SELECT value FROM sync_state WHERE key = 'reassign_seq'")).toEqual([{ value: expect.any(String) }]);
  });

  it("follows a merged-into person to whoever they are merged into, and cannot undo once the faces left", async () => {
    const ed = await signIn("Ed", "editor");
    const mum = await named("Mum", ed.cookie);
    const mama = await named("Mama", ed.cookie);
    const g = await group();
    await propose([g.id, mum.id, 0.8]);
    await call("POST", `/api/people/${mama.id}/merge`, { from: mum.id }, ed.cookie);
    const m = ((await J(await call("GET", "/api/changes", undefined, ed.cookie))).changes as Change[]).find((c) => c.kind === "auto_merge")!;
    expect(m.person!.id).toBe(mama.id);
    await call("PATCH", "/api/faces", { ids: g.faces, personId: mama.id }, ed.cookie); // all confirmed, still in Mama: undo moves them
    const fresh = (await J(await call("POST", `/api/changes/${m.id}/undo`, {}, ed.cookie))).person;
    expect(fresh.faces).toBe(5);
    // A second group merged, then every face moved away: nothing to undo.
    const g2 = await group();
    await propose([g2.id, mama.id, 0.8]);
    const [m2] = (await J(await call("GET", "/api/changes", undefined, ed.cookie))).changes as Change[];
    await call("PATCH", "/api/faces", { ids: g2.faces, personId: fresh.id }, ed.cookie);
    expect((await call("POST", `/api/changes/${m2.id}/undo`, {}, ed.cookie)).status).toBe(400);
  });
});

describe("Assign and provisional groups", () => {
  it("lets the runner move an automatic face out of an unnamed group into a named person, and removes the emptied group", async () => {
    const ed = await signIn("Ed", "editor");
    const mum = await named("Mum", ed.cookie);
    const g = await group(5);
    const r = await ok("Assign", { assignments: g.faces.slice(0, 4).map((f) => ({ face_id: f, person_id: mum.id, score: 0.7 })) });
    expect(r).toEqual({ applied: 4, skipped: [] });
    expect(await personCount(g.id)).toBe(1); // one face left in it
    expect(await libraryRows(`SELECT assigned_by, assign_score FROM faces WHERE person_id = ${mum.id} AND id = ${g.faces[0]}`)).toEqual([{ assigned_by: "auto", assign_score: 0.7 }]);
    await ok("Assign", { assignments: [{ face_id: g.faces[4], person_id: mum.id, score: 0.6 }] });
    expect(await personCount(g.id)).toBe(0); // empty and unnamed: removed
    expect(await libraryRows(`SELECT COUNT(*) AS n FROM faces WHERE person_id = ${mum.id} AND assigned_by = 'auto'`)).toEqual([{ n: 5 }]);
  });

  it("never moves a face a user decided about, and keeps an emptied named person", async () => {
    const ed = await signIn("Ed", "editor");
    const mum = await named("Mum", ed.cookie);
    const dad = await named("Dad", ed.cookie);
    const g = await group(5);
    await call("PATCH", `/api/faces/${g.faces[0]}`, { personId: g.id }, ed.cookie); // a user's face in the group
    const r = await ok("Assign", { assignments: [{ face_id: g.faces[0], person_id: mum.id, score: 0.9 }, { face_id: dad.faces[0], person_id: mum.id, score: 0.9 }] });
    expect(r.skipped).toEqual([{ face_id: g.faces[0], reason: "user_assigned" }, { face_id: dad.faces[0], reason: "user_assigned" }]);
    // Named people are not deleted when they run out of faces.
    await ok("Assign", { assignments: g.faces.slice(1).map((f) => ({ face_id: f, person_id: dad.id, score: 0.5 })) });
    expect(await personCount(g.id)).toBe(1);
    expect((await ok("Assign", { assignments: [{ face_id: g.faces[1], person_id: mum.id, score: 0.5 }] })).applied).toBe(1); // auto in a named person may move
  });
});

describe("Release and Extend", () => {
  const claimFaces = async (n: number) => {
    const ids = [];
    for (let i = 0; i < n; i++) ids.push(await seed(`r${i}`));
    return { ids, items: (await ok("Claim", { kinds: ["faces"], limit: n, lease_s: 60 })).items as any[] };
  };
  const ref = (i: any) => ({ kind: i.kind, photo_id: i.photo_id, attempt: i.attempt, version: i.version });

  it("gives items back without counting a try, validating each against the claim", async () => {
    const { ids, items } = await claimFaces(3);
    expect(items).toHaveLength(3);
    const stale = { ...ref(items[1]), attempt: 2 };
    const wrongVersion = { ...ref(items[2]), version: "old" };
    const r = await ok("Release", { items: [ref(items[0]), stale, wrongVersion] });
    expect(r).toEqual({ released: 1, stale: [{ index: 1, message: expect.stringContaining("claimed again") }, { index: 2, message: expect.stringContaining("new content") }] });
    expect(await libraryRows(`SELECT id, face_tries, face_after FROM photos ORDER BY id`)).toEqual([
      { id: ids[0], face_tries: 0, face_after: 0 }, { id: ids[1], face_tries: 1, face_after: expect.any(Number) }, { id: ids[2], face_tries: 1, face_after: expect.any(Number) },
    ]);
    const again = (await ok("Claim", { kinds: ["faces"], limit: 5 })).items;
    expect(again).toMatchObject([{ photo_id: ids[0], attempt: 1 }]); // claimable at once, and still the first attempt
    // The old claim is not good any more for a second release.
    expect((await ok("Release", { items: [ref(items[0])] })).released).toBe(1); // same identity as the new claim (attempt 1)
    expect((await ok("Release", { items: [ref(items[0])] })).stale).toHaveLength(1);
    await err("Release", { items: [{ kind: "faces", photo_id: ids[0], attempt: 1 }] }, "invalid");
    await err("Release", { items: [{ kind: "nonsense", attempt: 1 }] }, "invalid");
    await err("Release", { items: [] }, "invalid");
    await err("Release", {}, "invalid");
  });

  it("gives back the reassign pass without counting it", async () => {
    const [f] = await findFaces(await seed("a"), [face(0)]);
    const ed = await signIn("Ed", "editor");
    await call("PATCH", `/api/faces/${f}`, { newPerson: "Mum" }, ed.cookie);
    await libraryRows("UPDATE sync_state SET value = '0' WHERE key = 'reassign_after'");
    expect((await ok("Claim", { kinds: ["reassign"] })).items[0].attempt).toBe(1);
    expect((await ok("Release", { items: [{ kind: "reassign", attempt: 1 }] })).released).toBe(1);
    expect((await ok("Claim", { kinds: ["reassign"] })).items[0].attempt).toBe(1);
    expect((await ok("Release", { items: [{ kind: "reassign", attempt: 7 }] })).stale).toHaveLength(1);
  });

  it("extends the lease of what is still held, and never shortens it", async () => {
    const { ids, items } = await claimFaces(2);
    const before = items[0].lease_until;
    const r = await ok("Extend", { items: [ref(items[0]), { ...ref(items[1]), attempt: 3 }], lease_s: 3600 });
    expect(r.extended).toEqual([{ index: 0, lease_until: expect.any(Number) }]);
    expect(r.extended[0].lease_until).toBeGreaterThan(before + 3_000_000);
    expect(r.stale).toMatchObject([{ index: 1 }]);
    expect(await libraryRows(`SELECT face_after FROM photos WHERE id = ${ids[0]}`)).toEqual([{ face_after: r.extended[0].lease_until }]);
    const shorter = await ok("Extend", { items: [ref(items[0])], lease_s: 60 });
    expect(shorter.extended[0].lease_until).toBe(r.extended[0].lease_until);
    await err("Extend", { items: [ref(items[0])], lease_s: 5 }, "invalid");
    expect((await ok("Claim", { kinds: ["faces"], limit: 5 })).items).toEqual([]); // still leased
    // A reassign lease.
    const [f] = await findFaces(await seed("z"), [face(1)]);
    const ed = await signIn("Ed", "editor");
    await call("PATCH", `/api/faces/${f}`, { newPerson: "Zed" }, ed.cookie);
    await libraryRows("UPDATE sync_state SET value = '0' WHERE key = 'reassign_after'");
    const [pass] = (await ok("Claim", { kinds: ["reassign"], lease_s: 60 })).items;
    const e = await ok("Extend", { items: [{ kind: "reassign", attempt: pass.attempt }], lease_s: 3600 });
    expect(e.extended[0].lease_until).toBeGreaterThan(pass.lease_until + 3_000_000);
  });
});

describe("what the runner can learn cheaply", () => {
  it("is told with Claim and Report whether a reassign pass could be claimed now", async () => {
    const [f] = await findFaces(await seed("a"), [face(0)]);
    expect((await ok("Claim", { kinds: ["faces"] })).reassign_ready).toBe(false);
    const ed = await signIn("Ed", "editor");
    await call("PATCH", `/api/faces/${f}`, { newPerson: "Mum" }, ed.cookie);
    expect((await ok("Claim", { kinds: ["faces"] })).reassign_ready).toBe(false); // wanted, but corrections are still coming
    expect(await ok("Report", { kinds: [] })).toMatchObject({ reassign_ready: false });
    await libraryRows("UPDATE sync_state SET value = '0' WHERE key = 'reassign_after'");
    expect((await ok("Claim", { kinds: ["faces"] })).reassign_ready).toBe(true);
    expect(await ok("Report", { kinds: [] })).toMatchObject({ reassign_ready: true });
    expect((await ok("Claim", { kinds: ["reassign"] })).items).toHaveLength(1);
    expect((await ok("Claim", { kinds: ["faces"] })).reassign_ready).toBe(false); // leased
  });

  it("says in PullFaces which model made each face, also for faces made before the model was kept", async () => {
    const photo = await seed("a");
    const [f] = await findFaces(photo, [face(0)], "buffalo_l@1");
    expect((await ok("PullFaces", {})).faces[0]).toMatchObject({ id: f, model: "buffalo_l@1" });
    // An older row has no model of its own: its photo's model stands in.
    await libraryRows(`UPDATE faces SET model = NULL WHERE id = ${f}`);
    expect((await ok("PullFaces", { embeddings: false })).faces[0]).toMatchObject({ id: f, model: "buffalo_l@1" });
    // A re-run with a new model: new faces say so while the photo still names the old one.
    await ok("RequeueFaces", { model: "buffalo_l@2" });
    const claimed = (await ok("Claim", { kinds: ["faces"] })).items[0];
    await ok("StoreFaces", { photo_id: photo, attempt: claimed.attempt, version: claimed.version, model: "buffalo_l@2", faces: [face(3)] });
    const pulled = (await ok("PullFaces", { embeddings: false })).faces;
    expect(pulled.filter((x: any) => !x.gone).map((x: any) => x.model)).toEqual(["buffalo_l@2"]);
    expect(pulled.find((x: any) => x.id === f)).toEqual({ id: f, gone: true });
  });
});

describe("a user's merge and Undo", () => {
  const changes = async (cookie: string) => (await J(await call("GET", "/api/changes", undefined, cookie))).changes as Change[];
  const undo = (id: number, cookie: string) => call("POST", `/api/changes/${id}/undo`, {}, cookie);

  it("logs one entry per source and takes each back: the name, the hidden flag, the faces and 'different people'", async () => {
    const ed = await signIn("Ed", "editor");
    const vi = await signIn("Vi", "viewer");
    const bob = await named("Bob", ed.cookie, 2);
    await call("PATCH", `/api/people/${bob.id}`, { hidden: true }, ed.cookie);
    const g = await group();
    const alice = await group(6); // unnamed: takes the name of the first named source
    const r = await J(await call("POST", `/api/people/${alice.id}/merge`, { from: [bob.id, g.id] }, ed.cookie));
    expect(r.person).toMatchObject({ id: alice.id, name: "Bob", hidden: true, faces: 13 });
    expect(r.entries).toHaveLength(2);
    expect((await changes(ed.cookie)).map((c) => [c.kind, c.name, c.faces])).toEqual([["merge", null, 5], ["merge", "Bob", 2]]);
    expect((await call("GET", "/api/changes", undefined, vi.cookie)).status).toBe(403);
    expect((await undo(r.entries[1], vi.cookie)).status).toBe(403);

    // The source that gave its name: it comes back named and hidden, and the target is nameless and shown again.
    const back = (await J(await undo(r.entries[0], ed.cookie))).person as PersonSummary;
    expect(back).toMatchObject({ name: "Bob", hidden: true, faces: 2 });
    expect(await J(await call("GET", `/api/people/${alice.id}`, undefined, ed.cookie))).toMatchObject({ name: null, hidden: false, faces: 11 });
    expect(await libraryRows(`SELECT assigned_by FROM faces WHERE person_id = ${back.id}`)).toEqual([{ assigned_by: "user" }, { assigned_by: "user" }]);
    expect(await libraryRows("SELECT person_a, person_b FROM person_different")).toEqual([{ person_a: alice.id, person_b: back.id }]);
    expect((await undo(r.entries[0], ed.cookie)).status).toBe(400); // once
    expect((await undo(9999, ed.cookie)).status).toBe(404);

    // The other entry is still there and undoable on its own; automatic faces are "not the target" afterwards.
    expect((await changes(ed.cookie)).map((c) => c.id)).toEqual([r.entries[1]]);
    const back2 = (await J(await undo(r.entries[1], ed.cookie))).person as PersonSummary;
    expect(back2).toMatchObject({ name: null, faces: 5 });
    expect((await libraryRows(`SELECT face_id FROM face_rejections WHERE person_id = ${alice.id} ORDER BY face_id`)).map((x) => x.face_id)).toEqual(g.faces);
    expect(await changes(ed.cookie)).toEqual([]);
  });

  it("follows a merged-into person, fails cleanly when nothing can go back, and drops entries older than 30 days", async () => {
    const ed = await signIn("Ed", "editor");
    const [a, b, c] = [await named("A", ed.cookie), await named("B", ed.cookie), await named("C", ed.cookie)];
    const first = (await J(await call("POST", `/api/people/${b.id}/merge`, { from: a.id }, ed.cookie))).entries[0];
    await call("POST", `/api/people/${c.id}/merge`, { from: b.id }, ed.cookie); // B, with A's face, goes into C
    expect((await changes(ed.cookie)).map((x) => x.person?.id)).toEqual([c.id, c.id]);
    // A's face is in C now, so the first merge can be undone; then it cannot be undone again, and the second one has nothing
    // left of B but its own face.
    expect((await undo(first, ed.cookie)).status).toBe(200);
    await call("PATCH", "/api/faces", { ids: c.faces, reject: true }, ed.cookie);
    const d = await named("D", ed.cookie);
    const e1 = (await J(await call("POST", `/api/people/${d.id}/merge`, { from: c.id }, ed.cookie))).entries[0];
    await call("PATCH", "/api/faces", { ids: [...c.faces, ...b.faces], personId: (await named("Z", ed.cookie)).id }, ed.cookie);
    expect((await undo(e1, ed.cookie)).status).toBe(400);
    await libraryRows("UPDATE change_log SET at = 1");
    await call("POST", `/api/people/${(await named("P", ed.cookie)).id}/merge`, { from: (await named("Q", ed.cookie)).id }, ed.cookie);
    expect(await libraryRows("SELECT COUNT(*) AS n FROM change_log WHERE at = 1")).toEqual([{ n: 0 }]);
  });
});
