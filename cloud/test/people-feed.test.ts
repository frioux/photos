import { beforeEach, describe, expect, it } from "vitest";
import { call, libraryRows, reset, signIn } from "./helpers";
import { err, face, findFaces, ok, seed } from "./runner-helpers";

beforeEach(reset);
const J = (r: Response) => r.json() as Promise<any>;

let axis = 0;
async function faces(n: number): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push(...(await findFaces(await seed(`pf${axis}`), [face(axis++ % 500)])));
  return out;
}
// An unnamed group made by clustering.
async function group(n = 5): Promise<{ id: number; faces: number[] }> {
  const f = await faces(n);
  return { id: (await ok("Clusters", { groups: [f] })).created[0].person_id, faces: f };
}
async function named(name: string, cookie: string): Promise<{ id: number; faces: number[] }> {
  const f = await faces(1);
  return { id: (await J(await call("PATCH", "/api/faces", { ids: f, newPerson: name }, cookie))).person.id, faces: f };
}
const pull = (since = "") => ok("PullPeople", { since, limit: 1000 });
// The newest state the feed gives of each person, from an empty watermark.
const state = async () => new Map<number, any>((await pull()).people.map((p: any) => [p.id, p]));
const reassignSeq = async () => ((await libraryRows("SELECT value FROM sync_state WHERE key = 'reassign_seq'"))[0] as { value: string } | undefined)?.value ?? "0";

describe("PullPeople", () => {
  it("pages by watermark, and never sends a name", async () => {
    const ed = await signIn("Ed", "editor");
    expect(await pull()).toEqual({ people: [], next: "", more: false });
    const mum = await named("Mum", ed.cookie);
    const g = await group();
    const first = await ok("PullPeople", { limit: 1 });
    expect(first).toEqual({ people: [{ id: mum.id, named: true, hidden: false }], next: expect.any(String), more: true });
    const rest = await ok("PullPeople", { since: first.next, limit: 1 });
    expect(rest).toEqual({ people: [{ id: g.id, named: false, hidden: false }], next: expect.any(String), more: false });
    expect(await ok("PullPeople", { since: rest.next })).toEqual({ people: [], next: rest.next, more: false });
    await err("PullPeople", { since: "x" }, "invalid");
    await err("PullPeople", { limit: 0 }, "invalid");
    expect(JSON.stringify(first)).not.toContain("Mum");
  });

  it("reports naming, un-naming, renaming, hiding and un-hiding, and asks for a reassign pass for each", async () => {
    const ed = await signIn("Ed", "editor");
    const g = await group();
    const patch = (body: unknown) => call("PATCH", `/api/people/${g.id}`, body, ed.cookie);
    let mark = (await pull()).next;
    let seq = await reassignSeq();
    const step = async (body: unknown, expected: object) => {
      expect((await patch(body)).status).toBe(200);
      const r = await ok("PullPeople", { since: mark });
      expect(r.people).toEqual([{ id: g.id, ...expected }]);
      mark = r.next;
      expect(Number(await reassignSeq())).toBe(Number(seq) + 1);
      seq = await reassignSeq();
    };
    await step({ name: "Gran" }, { named: true, hidden: false });
    await step({ name: "Grandma" }, { named: true, hidden: false });
    await step({ hidden: true }, { named: true, hidden: true });
    await step({ hidden: false }, { named: true, hidden: false });
    await step({ name: "" }, { named: false, hidden: false });
    await step({ hidden: true }, { named: false, hidden: true });
    // Saying what is already so is no change.
    expect((await patch({ hidden: true })).status).toBe(200);
    expect((await ok("PullPeople", { since: mark })).people).toEqual([]);
    expect(await reassignSeq()).toBe(seq);
  });

  it("reports one entry per person, the latest state, and the people a merge or an emptied group removes as gone", async () => {
    const ed = await signIn("Ed", "editor");
    const mum = await named("Mum", ed.cookie);
    const [a, b, c] = [await group(), await group(), await group()];
    const mark = (await pull()).next;
    await call("PATCH", `/api/people/${a.id}`, { name: "A" }, ed.cookie);
    await call("PATCH", `/api/people/${a.id}`, { hidden: true }, ed.cookie);
    await call("POST", `/api/people/${mum.id}/merge`, { from: b.id }, ed.cookie); // a user's merge
    await call("PATCH", "/api/faces", { ids: c.faces, personId: mum.id }, ed.cookie); // c empties and is deleted
    const r = await ok("PullPeople", { since: mark });
    expect(r.people).toEqual([{ id: a.id, named: true, hidden: true }, { id: b.id, gone: true }, { id: c.id, gone: true }]);
    expect((await state()).get(b.id)).toEqual({ id: b.id, gone: true });
    expect([...(await state()).keys()]).toEqual(expect.arrayContaining([mum.id, a.id, b.id, c.id]));
  });

  it("reports an automatic merge, its undo, and the name a merge hands on", async () => {
    const ed = await signIn("Ed", "editor");
    const mum = await named("Mum", ed.cookie);
    const g = await group();
    const mark = (await pull()).next;
    const seq = await reassignSeq();
    await ok("ProposeMerges", { merges: [{ person_a: mum.id, person_b: g.id, score: 0.9 }] });
    expect((await ok("PullPeople", { since: mark })).people).toEqual([{ id: g.id, gone: true }]);
    expect(await reassignSeq()).toBe(seq);
    const m = (await J(await call("GET", "/api/auto-merges", undefined, ed.cookie))).merges[0];
    const undone = await J(await call("POST", `/api/auto-merges/${m.id}/undo`, {}, ed.cookie));
    const after = await ok("PullPeople", { since: mark });
    expect(after.people).toEqual([{ id: g.id, gone: true }, { id: undone.person.id, named: false, hidden: false }]);

    // The unnamed side of a merge hands its name to a target that has none.
    const x = await group();
    const y = await named("Why", ed.cookie);
    const mark2 = (await pull()).next;
    await call("POST", `/api/people/${x.id}/merge`, { from: y.id }, ed.cookie);
    expect((await ok("PullPeople", { since: mark2 })).people).toEqual([{ id: x.id, named: true, hidden: false }, { id: y.id, gone: true }]);
  });

  it("keeps a gone marker for a week, then lets it go with the rest of the old log", async () => {
    const ed = await signIn("Ed", "editor");
    const [a, b] = [await group(), await group()];
    await call("POST", `/api/people/${a.id}/merge`, { from: b.id }, ed.cookie);
    // Eight days old: the marker of b and the superseded first row of a are purged by the next face store.
    await libraryRows(`UPDATE people_changes SET at = ${Date.now() - 8 * 86_400_000}`);
    expect((await state()).get(b.id)).toEqual({ id: b.id, gone: true });
    await findFaces(await seed("purge"), [face(499)]);
    const left = await state();
    expect(left.has(b.id)).toBe(false);
    expect(left.get(a.id)).toEqual({ id: a.id, named: false, hidden: false }); // a live person always stays
  });
});
