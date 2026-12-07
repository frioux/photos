import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { FacesResponse, PeopleResponse, PersonPictures, PhotoDetail, PhotosResponse, Status, TrashListResponse } from "../src/shared/types";
import type { Library } from "../src/worker/library";
import {
  alarmAt, call, deleteOk, fakeDropbox, file, fileAs, fire, J, libraryRows, libraryStub, link, missingScope, notFound, page, pathLookup, pathWrite,
  reset, settle, signIn,
} from "./helpers";
import { err, face, findFaces, ok, photoRow, seed } from "./runner-helpers";

const HOUR = 60 * 60_000;

beforeEach(async () => {
  await reset();
  await link();
});

// An editor who deleted `ids`, and the names of the photos left in view.
const trash = async (cookie: string, ids: number[]) => J(await call("POST", "/api/photos/trash", { ids }, cookie));
const restore = async (cookie: string, ids: number[]) => J(await call("POST", "/api/photos/restore", { ids }, cookie));
const listed = async (cookie: string, query = "") => ((await J(await call("GET", `/api/photos?${query}`, undefined, cookie))) as PhotosResponse).photos.map((p) => p.path.split("/").pop());
const status = async (cookie: string) => (await J(await call("GET", "/api/status", undefined, cookie))) as Status;

// The photo was deleted `ago` ms ago, as far as the index knows.
const trashedAgo = (id: number, ago: number) =>
  libraryRows("UPDATE photos SET trashed_at = ? WHERE id = ?", new Date(Date.now() - ago).toISOString(), id);
const state = async (id: number) => (await libraryRows("SELECT trashed_at, trashed_by, deleted_at, trash_error, trash_tries, trash_after FROM photos WHERE id = ?", id))[0] as Record<string, any>;

describe("hiding", () => {
  it("leaves a photo out of every list, search, folder count and person, and brings it back unchanged", async () => {
    const a = await seed("a", { path: "/Trips/a.jpg", takenAt: "2020-01-01T00:00:00Z" });
    const b = await seed("b", { path: "/Trips/b.jpg", takenAt: "2020-01-02T00:00:00Z" });
    const c = await seed("c", { path: "/Home/c.jpg", takenAt: "2020-01-03T00:00:00Z" });
    await libraryRows("UPDATE photos SET caption = 'a red kite over the beach', tags = '[\"kite\"]' WHERE id IN (?, ?)", a, b);
    const faces = { a: await findFaces(a, [face(0)]), b: await findFaces(b, [face(0), face(1, { x: 0.5 })]), c: await findFaces(c, [face(0)]) };
    const ed = await signIn("Ed", "editor");
    const mum = (await J(await call("PATCH", "/api/faces", { ids: [faces.a[0], faces.b[0], faces.c[0]], newPerson: "Mum" }, ed.cookie))).person.id as number;
    await libraryRows("UPDATE people SET cover_face_id = ? WHERE id = ?", faces.b[0], mum);

    expect(await listed(ed.cookie)).toEqual(["c.jpg", "b.jpg", "a.jpg"]);
    expect(await trash(ed.cookie, [b])).toEqual({ ids: [b] });
    // The row is kept, with who and when.
    expect(await state(b)).toMatchObject({ trashed_by: ed.id, deleted_at: null });
    expect((await state(b)).trashed_at).toMatch(/^\d{4}-\d\d-\d\dT/);

    expect(await listed(ed.cookie)).toEqual(["c.jpg", "a.jpg"]);
    expect(await listed(ed.cookie, "q=kite")).toEqual(["a.jpg"]);
    expect(await listed(ed.cookie, "prefix=/Trips")).toEqual(["a.jpg"]);
    expect(await listed(ed.cookie, `person=${mum}`)).toEqual(["c.jpg", "a.jpg"]);
    const faceList = (await J(await call("GET", `/api/faces?person=${mum}`, undefined, ed.cookie))) as FacesResponse;
    expect(faceList.faces.map((f) => f.id).sort()).toEqual([faces.a[0], faces.c[0]].sort());
    expect((await call("GET", `/api/photos/${b}`, undefined, ed.cookie)).status).toBe(404);
    expect((await call("GET", `/api/photos/${b}/original`, undefined, ed.cookie)).status).toBe(404);
    const folders = await J(await call("GET", "/api/folders", undefined, ed.cookie));
    expect(folders).toMatchObject({ photos: 2, folders: [{ path: "/home", photos: 1 }, { path: "/trips", photos: 1 }] });
    // The person counts two faces, and shows a live face as their picture, not the one on the deleted photo.
    const people = (await J(await call("GET", "/api/people", undefined, ed.cookie))) as PeopleResponse;
    expect(people.people[0]).toMatchObject({ name: "Mum", faces: 2 });
    expect(people.people[0].coverFaceId).not.toBe(faces.b[0]);
    const pictures = (await J(await call("GET", `/api/people/${mum}/pictures`, undefined, ed.cookie))) as PersonPictures;
    expect(pictures.faces.map((f) => f.photoId)).not.toContain(b);
    expect(pictures.cover?.photoId).not.toBe(b);
    // The unrelated person with a face only there is gone from a filtered list too.
    expect((await status(ed.cookie)).photos).toBe(2);
    expect((await status(ed.cookie)).trash).toMatchObject({ pending: 1 });

    // Restore: everything is as it was.
    expect(await restore(ed.cookie, [b])).toEqual({ ids: [b] });
    expect(await listed(ed.cookie)).toEqual(["c.jpg", "b.jpg", "a.jpg"]);
    expect(await listed(ed.cookie, "q=kite")).toEqual(["b.jpg", "a.jpg"]);
    const back = (await J(await call("GET", `/api/photos/${b}`, undefined, ed.cookie))) as PhotoDetail;
    expect(back.caption).toBe("a red kite over the beach");
    expect(back.faces).toHaveLength(2);
    expect(back.faces[0]).toMatchObject({ personId: mum, personName: "Mum" });
    const after = (await J(await call("GET", "/api/people", undefined, ed.cookie))) as PeopleResponse;
    expect(after.people[0]).toMatchObject({ faces: 3, coverFaceId: faces.b[0] });
    expect(await state(b)).toMatchObject({ trashed_at: null, trashed_by: null });
  });

  it("lists the bin newest first with who deleted, in pages, and counts only what is waiting", async () => {
    const ids = [await seed("a"), await seed("b"), await seed("c")];
    const ed = await signIn("Ed", "editor");
    const ow = await signIn("Olive", "owner");
    await trash(ed.cookie, [ids[0]]);
    await trash(ow.cookie, [ids[1], ids[2]]);
    await libraryRows("UPDATE photos SET trashed_at = '2024-01-01T00:00:00.000Z' WHERE id = ?", ids[0]);
    await libraryRows("UPDATE photos SET trashed_at = '2024-01-02T00:00:00.000Z' WHERE id IN (?, ?)", ids[1], ids[2]);
    const first = (await J(await call("GET", "/api/photos/trash?limit=2", undefined, ed.cookie))) as TrashListResponse;
    expect(first.photos.map((p) => p.id)).toEqual([ids[2], ids[1]]);
    expect(first.photos[0]).toMatchObject({ trashedByName: "Olive", deleteAt: Date.parse("2024-01-02T00:00:00.000Z") + HOUR });
    expect(first).toMatchObject({ total: 3, canDelete: null, error: null });
    const second = (await J(await call("GET", `/api/photos/trash?limit=2&cursor=${encodeURIComponent(first.nextCursor!)}`, undefined, ed.cookie))) as TrashListResponse;
    expect(second.photos).toMatchObject([{ id: ids[0], trashedByName: "Ed" }]);
    expect(second.nextCursor).toBeNull();
    // Trashing again changes nothing; a photo already deleted from Dropbox is not offered.
    expect(await trash(ed.cookie, [ids[0]])).toEqual({ ids: [] });
    await libraryRows("UPDATE photos SET deleted_at = '2024-01-03T00:00:00Z' WHERE id = ?", ids[0]);
    expect(await restore(ed.cookie, [ids[0]])).toEqual({ ids: [] });
    expect(((await J(await call("GET", "/api/photos/trash", undefined, ed.cookie))) as TrashListResponse).total).toBe(2);
  });

  it("does not hand the runner work for a photo in the bin, and takes a result for one claimed before", async () => {
    const id = await seed("a");
    const ed = await signIn("Ed", "editor");
    const claim = await ok("Claim", { kinds: ["faces"], limit: 5 });
    expect(claim.items).toHaveLength(1);
    await trash(ed.cookie, [id]);
    expect((await ok("Claim", { kinds: ["faces"], limit: 5 })).items).toHaveLength(0);
    await ok("Finish", { kind: "faces", photo_id: id, attempt: claim.items[0].attempt, version: claim.items[0].version, model: "m", faces: [] });
    expect(await photoRow(id)).toMatchObject({ face_state: "done" });
    await libraryRows("UPDATE photos SET face_state = 'pending', face_after = 0, face_tries = 0 WHERE id = ?", id);
    expect((await ok("Claim", { kinds: ["faces"], limit: 5 })).items).toHaveLength(0);
    await restore(ed.cookie, [id]);
    expect((await ok("Claim", { kinds: ["faces"], limit: 5 })).items).toHaveLength(1);
  });
});

describe("the runner's original link", () => {
  it("is still given for a photo in the bin, which the user-facing route refuses, so an Undo finds no failed photo", async () => {
    const fake = fakeDropbox();
    fake.on.link = () => new Response(JSON.stringify({ link: "https://dl.dropboxusercontent.com/temp/1", metadata: {} }));
    const id = await seed("a");
    const ed = await signIn("Ed", "editor");
    await trash(ed.cookie, [id]);
    expect(await ok("OriginalLink", { photo_id: id })).toEqual({ url: "https://dl.dropboxusercontent.com/temp/1" });
    expect((await call("GET", `/api/photos/${id}/original`, undefined, ed.cookie)).status).toBe(404);
    await libraryRows("UPDATE photos SET deleted_at = '2024-01-03T00:00:00Z' WHERE id = ?", id);
    expect(await err("OriginalLink", { photo_id: id }, "not_found")).toBeDefined();
    expect(fake.all.map((c) => c.route)).toEqual(["get_temporary_link"]);
  });
});

describe("who may delete", () => {
  it("refuses viewers and the signed out, cross-site writes and bad ids", async () => {
    const id = await seed("a");
    const viewer = await signIn("Vi", "viewer");
    const ed = await signIn("Ed", "editor");
    expect((await call("POST", "/api/photos/trash", { ids: [id] }, viewer.cookie)).status).toBe(403);
    expect((await call("POST", "/api/photos/restore", { ids: [id] }, viewer.cookie)).status).toBe(403);
    expect((await call("GET", "/api/photos/trash", undefined, viewer.cookie)).status).toBe(403);
    expect((await call("POST", "/api/photos/trash", { ids: [id] })).status).toBe(401);
    expect((await call("POST", "/api/photos/trash", { ids: [id] }, ed.cookie, "https://evil.test")).status).toBe(403);
    for (const ids of [[], [0], ["1"], [1.5], "1", undefined, Array.from({ length: 201 }, (_, i) => i + 1)]) {
      expect((await call("POST", "/api/photos/trash", { ids }, ed.cookie)).status, JSON.stringify(ids)?.slice(0, 20)).toBe(400);
    }
    expect((await call("GET", "/api/photos/trash?limit=0", undefined, ed.cookie)).status).toBe(400);
    expect(await state(id)).toMatchObject({ trashed_at: null });
    // A viewer still reads the library.
    expect(await listed(viewer.cookie)).toEqual(["a.jpg"]);
  });
});

describe("the Dropbox delete", () => {
  // An editor deleted photo `name`, `ago` ms ago, and Dropbox answers as `fake.on` says.
  async function deleted(name = "a", ago = 2 * HOUR) {
    const id = await seed(name);
    const ed = await signIn("Ed", "editor");
    await trash(ed.cookie, [id]);
    await trashedAgo(id, ago);
    return { id, ed };
  }

  it("does nothing before the hour is up, and arms the alarm for when it is", async () => {
    const fake = fakeDropbox();
    const id = await seed("a");
    const ed = await signIn("Ed", "editor");
    const before = Date.now();
    await trash(ed.cookie, [id]);
    const at = (await alarmAt())!;
    expect(at).toBeGreaterThanOrEqual(before + HOUR - 5_000);
    expect(at).toBeLessThanOrEqual(Date.now() + HOUR + 5_000);
    await fire(); // the alarm runs early: nothing is due
    expect(fake.all).toEqual([]);
    expect(await state(id)).toMatchObject({ deleted_at: null });
    expect((await alarmAt())!).toBeGreaterThan(Date.now() + HOUR - 60_000);
  });

  it("asks for the file's metadata, then deletes it at the rev the index has, and tombstones the row", async () => {
    const fake = fakeDropbox();
    const sent: unknown[] = [];
    fake.on.metadata = () => fileAs("a");
    fake.on.delete = (s) => (sent.push(s), deleteOk());
    const { id } = await deleted();
    await fire();
    expect(fake.all.map((c) => c.route)).toEqual(["get_metadata", "delete_v2"]);
    expect(sent).toEqual([{ path: "/p/a.jpg", parent_rev: "r" }]);
    const row = await state(id);
    expect(row.deleted_at).toMatch(/^\d{4}-/);
    // Kept for the record until the purge takes the row.
    expect(row.trashed_at).not.toBeNull();
    expect(row.trash_error).toBeNull();
    const ed = await signIn("Ed2", "editor");
    expect((await J(await call("GET", "/api/photos/trash", undefined, ed.cookie))).total).toBe(0);
    expect(await listed(ed.cookie)).toEqual([]);
  });

  it("deletes the photos one at a time, oldest first", async () => {
    const fake = fakeDropbox();
    const order: string[] = [];
    fake.on.metadata = (id) => (order.push(`get ${id}`), fileAs(id.slice(3)));
    fake.on.delete = (s) => (order.push(`del ${s.path}`), deleteOk());
    const a = await seed("a");
    const b = await seed("b");
    const ed = await signIn("Ed", "editor");
    await trash(ed.cookie, [a, b]);
    await trashedAgo(a, 3 * HOUR);
    await trashedAgo(b, 2 * HOUR);
    await fire();
    expect(order).toEqual(["get id:a", "del /p/a.jpg", "get id:b", "del /p/b.jpg"]);
  });

  it("puts the photo back, and deletes nothing, when the file changed", async () => {
    // Built when Dropbox is asked: a Response cannot cross into the object.
    for (const md of [() => fileAs("a", "r2"), () => fileAs("other"), () => new Response(JSON.stringify({ ".tag": "folder", id: "id:a" }))]) {
      await reset();
      await link();
      const fake = fakeDropbox();
      fake.on.metadata = md;
      fake.on.delete = () => deleteOk();
      const { id } = await deleted();
      await fire();
      expect(fake.all.map((c) => c.route)).toEqual(["get_metadata"]);
      expect(await state(id)).toMatchObject({ trashed_at: null, trashed_by: null, deleted_at: null });
      expect((await state(id)).trash_error).toMatch(/changed/);
    }
  });

  it("finds the file by its id and deletes it where Dropbox says it is now, so a move during the hour does not undo the delete", async () => {
    const fake = fakeDropbox();
    const sent: unknown[] = [];
    fake.on.metadata = () => fileAs("a", "r", "/moved/a.jpg");
    fake.on.delete = (s) => (sent.push(s), deleteOk());
    const { id } = await deleted();
    await fire();
    expect(fake.all[0]).toMatchObject({ route: "get_metadata", ids: ["id:a"] });
    expect(sent).toEqual([{ path: "/moved/a.jpg", parent_rev: "r" }]);
    expect((await state(id)).deleted_at).not.toBeNull();
  });

  it("treats a file that is not in Dropbox as already deleted, at either call", async () => {
    let fake = fakeDropbox();
    fake.on.metadata = () => notFound();
    let { id } = await deleted();
    await fire();
    expect(fake.all.map((c) => c.route)).toEqual(["get_metadata"]);
    expect((await state(id)).deleted_at).not.toBeNull();

    await reset();
    await link();
    fake = fakeDropbox();
    fake.on.metadata = () => fileAs("a");
    fake.on.delete = () => pathLookup("not_found");
    ({ id } = await deleted());
    await fire();
    expect(fake.all.map((c) => c.route)).toEqual(["get_metadata", "delete_v2"]);
    expect((await state(id)).deleted_at).not.toBeNull();
  });

  it("returns a photo to the index, with the reason, when Dropbox refuses to delete that file", async () => {
    const fake = fakeDropbox();
    fake.on.metadata = () => fileAs("a");
    fake.on.delete = () => pathWrite("no_write_permission");
    const { id } = await deleted();
    await fire();
    expect(await state(id)).toMatchObject({ trashed_at: null, deleted_at: null });
    expect((await state(id)).trash_error).toMatch(/no_write_permission/);
    const ed = await signIn("Ed2", "editor");
    expect(await listed(ed.cookie)).toEqual(["a.jpg"]);
  });

  it("without write permission keeps the photo in the bin, says so in the status, and waits before trying again", async () => {
    const fake = fakeDropbox();
    fake.on.metadata = () => fileAs("a");
    fake.on.delete = () => missingScope();
    const id = await seed("a");
    const other = await seed("b");
    const ed = await signIn("Ed", "editor");
    await trash(ed.cookie, [id, other]);
    await trashedAgo(id, 3 * HOUR);
    await trashedAgo(other, 2 * HOUR);
    await fire();
    // One failure ends the stage: the other photo was not tried, and both wait.
    expect(fake.all.map((c) => c.route)).toEqual(["get_metadata", "delete_v2"]);
    expect(await state(id)).toMatchObject({ deleted_at: null, trash_tries: 1 });
    expect((await state(id)).trashed_at).not.toBeNull();
    expect((await state(id)).trash_error).toMatch(/write permission/);
    const waiting = (await state(id)).trash_after as number;
    expect(waiting).toBeGreaterThan(Date.now() + 30_000);
    expect((await state(other)).trash_after).toBe(waiting);
    const st = await status(ed.cookie);
    expect(st.trash).toMatchObject({ pending: 2, error: expect.stringMatching(/write permission/) });
    expect((await alarmAt())!).toBeGreaterThanOrEqual(waiting - 1000);
    // Linking again lifts the wait.
    await runInDurableObject(libraryStub(), (_l: Library, s) => void s.storage.sql.exec("UPDATE photos SET trash_after = 0"));
    fake.on.delete = () => deleteOk();
    fake.on.metadata = (id) => fileAs(id === "id:a" ? "a" : "b");
    await fire();
    expect((await state(id)).deleted_at).not.toBeNull();
    expect((await state(other)).deleted_at).not.toBeNull();
    expect((await status(ed.cookie)).trash.error).toBeNull();
  });

  it("backs off on a rate limit and a server error, keeping the photo in the bin", async () => {
    const fake = fakeDropbox();
    fake.on.metadata = () => new Response("down", { status: 503 });
    const { id } = await deleted();
    await fire();
    expect(await state(id)).toMatchObject({ deleted_at: null, trash_tries: 1 });
    expect((await state(id)).trashed_at).not.toBeNull();
    expect((await state(id)).trash_after).toBeGreaterThan(Date.now() + 30_000);
    expect(fake.all.map((c) => c.route)).toEqual(["get_metadata"]);

    await libraryRows("UPDATE photos SET trash_after = 0");
    fake.on.metadata = () => new Response("slow", { status: 429, headers: { "Retry-After": "120" } });
    await fire();
    expect((await state(id)).trash_after).toBeGreaterThan(Date.now() + 100_000);
    expect((await state(id)).deleted_at).toBeNull();
  });

  it("never deletes a photo restored before the call is sent", async () => {
    // Restored well before it was due.
    let fake = fakeDropbox();
    const { id, ed } = await deleted("a", 10 * 60_000);
    await restore(ed.cookie, [id]);
    await fire().catch(() => undefined);
    expect(fake.all).toEqual([]);

    // Restored while Dropbox was answering the metadata call.
    await reset();
    await link();
    fake = fakeDropbox();
    const lib = await runInDurableObject(libraryStub(), (l: Library) => l);
    const d = await deleted();
    fake.on.metadata = async () => {
      await lib.restore([d.id]);
      return fileAs("a");
    };
    fake.on.delete = () => deleteOk();
    await fire();
    expect(fake.all.map((c) => c.route)).toEqual(["get_metadata"]);
    expect(await state(d.id)).toMatchObject({ trashed_at: null, deleted_at: null });
    expect(await listed(d.ed.cookie)).toEqual(["a.jpg"]);
  });

  it("does not tombstone a photo restored while the delete was in flight, and leaves a note", async () => {
    const fake = fakeDropbox();
    const lib = await runInDurableObject(libraryStub(), (l: Library) => l);
    const { id, ed } = await deleted();
    fake.on.metadata = () => fileAs("a");
    fake.on.delete = async () => {
      await lib.restore([id]);
      return deleteOk();
    };
    await fire();
    expect(fake.all.map((c) => c.route)).toEqual(["get_metadata", "delete_v2"]);
    expect(await state(id)).toMatchObject({ trashed_at: null, deleted_at: null, trash_error: "was being deleted from Dropbox when it was restored" });
    expect(await listed(ed.cookie)).toEqual(["a.jpg"]);
  });

  it("keeps trying the other photos when one always fails, and backs off only the one that failed", async () => {
    const fake = fakeDropbox();
    fake.on.metadata = (id) => fileAs(id === "id:a" ? "a" : "b");
    fake.on.delete = (s) => (s.path === "/p/a.jpg" ? new Response("boom", { status: 500 }) : deleteOk());
    const a = await seed("a");
    const b = await seed("b");
    const ed = await signIn("Ed", "editor");
    await trash(ed.cookie, [a, b]);
    await trashedAgo(a, 3 * HOUR);
    await trashedAgo(b, 2 * HOUR);
    await fire();
    expect(await state(a)).toMatchObject({ deleted_at: null, trash_tries: 1 });
    expect((await state(a)).trash_after).toBeGreaterThan(Date.now() + 30_000);
    expect((await state(b)).deleted_at).not.toBeNull();
    // Another pass leaves the one that waits alone.
    const calls = fake.all.length;
    await fire();
    expect(fake.all.length).toBe(calls);
    // Once its wait is over, it is tried again after the photos that have not failed.
    const c = await seed("c");
    await trash(ed.cookie, [c]);
    await trashedAgo(c, 90 * 60_000);
    await libraryRows("UPDATE photos SET trash_after = 0");
    fake.on.metadata = (id) => fileAs(id.slice(3));
    await fire();
    expect(fake.all.slice(calls).map((x) => x.route)).toEqual(["get_metadata", "delete_v2", "get_metadata", "delete_v2"]);
    expect((await state(c)).deleted_at).not.toBeNull();
    expect(await state(a)).toMatchObject({ deleted_at: null, trash_tries: 2 });
  });
});

describe("an excluded folder and the bin", () => {
  it("leaves a photo in the bin when its folder is excluded, deletes it from Dropbox later, and drops it if Undo brings it back", async () => {
    const fake = fakeDropbox();
    fake.on.metadata = () => fileAs("a");
    fake.on.delete = () => deleteOk();
    const a = await seed("a", { path: "/Shots/a.jpg" });
    const b = await seed("b", { path: "/Shots/b.jpg" });
    const keep = await seed("keep", { path: "/Home/keep.jpg" });
    const faces = await findFaces(a, [face(0)]);
    const ed = await signIn("Ed", "editor");
    const owner = await signIn("Owner", "owner");
    await trash(ed.cookie, [a, b]);
    expect((await call("PUT", "/api/exclude-prefixes", { prefixes: ["/shots"] }, owner.cookie)).status).toBe(200);

    // The bin keeps them, with their faces and thumbnails; only the rows in view would have left.
    expect(await libraryRows("SELECT id FROM photos ORDER BY id")).toEqual([{ id: a }, { id: b }, { id: keep }]);
    expect(await libraryRows("SELECT gone FROM faces WHERE id = ?", faces[0])).toEqual([{ gone: 0 }]);
    expect(await libraryRows("SELECT COUNT(*) AS n FROM r2_trash")).toEqual([{ n: 0 }]);
    expect(await listed(ed.cookie)).toEqual(["keep.jpg"]);

    // One leaves through the normal path: deleted from Dropbox once its hour is up.
    await trashedAgo(a, 2 * HOUR);
    await fire();
    expect(fake.all.map((c) => c.route)).toEqual(["get_metadata", "delete_v2"]);
    expect(await state(a)).toMatchObject({ deleted_at: expect.any(String) });

    // Undo of the other: it comes back, and since its folder is excluded it leaves the index at once.
    expect(await restore(ed.cookie, [b])).toEqual({ ids: [b] });
    expect(await libraryRows("SELECT id FROM photos WHERE id = ?", b)).toEqual([]);
  });
});

describe("write permission", () => {
  it("is read from the permissions recorded when Dropbox was linked", async () => {
    const ed = await signIn("Ed", "editor");
    expect((await status(ed.cookie)).trash.canDelete).toBeNull();
    await libraryRows("INSERT INTO sync_state (key, value) VALUES ('scopes', ?)", JSON.stringify(["files.metadata.read", "files.content.read"]));
    expect((await status(ed.cookie)).trash.canDelete).toBe(false);
    expect(((await J(await call("GET", "/api/photos/trash", undefined, ed.cookie))) as TrashListResponse).canDelete).toBe(false);
    await libraryRows("UPDATE sync_state SET value = ? WHERE key = 'scopes'", JSON.stringify(["files.content.read", "files.content.write"]));
    expect((await status(ed.cookie)).trash.canDelete).toBe(true);
  });
});

describe("the sync and the bin", () => {
  const sync = async () => {
    await runInDurableObject(libraryStub(), (l: Library) => l.requestSync());
    await settle();
  };
  const trashed = async (dropboxId: string) => (await libraryRows("SELECT id, trashed_at, deleted_at FROM photos WHERE dropbox_id = ?", `id:${dropboxId}`))[0] as Record<string, any>;

  it("keeps a photo in the bin when the same file is listed again, and returns it when the file changed or moved", async () => {
    fakeDropbox(page([file("a", "/p/a.jpg", "h1"), file("b", "/p/b.jpg", "h1"), file("c", "/p/c.jpg", "h1")], "c1"), page([file("a", "/p/a.jpg", "h1"), file("b", "/p/b.jpg", "h2"), file("c", "/q/c.jpg", "h1")], "c2"));
    await sync();
    const ed = await signIn("Ed", "editor");
    const ids = await Promise.all(["a", "b", "c"].map(async (n) => (await trashed(n)).id as number));
    await trash(ed.cookie, ids);
    await sync();
    expect((await trashed("a")).trashed_at).not.toBeNull(); // same rev, same path
    expect((await trashed("b")).trashed_at).toBeNull(); // edited in Dropbox
    expect((await trashed("c")).trashed_at).toBeNull(); // moved
    expect(await listed(ed.cookie)).toEqual(expect.arrayContaining(["b.jpg", "c.jpg"]));
    expect(await listed(ed.cookie)).not.toContain("a.jpg");
  });

  it("tombstones a photo in the bin that someone deletes in Dropbox, and clears the bin when the file we deleted comes back", async () => {
    fakeDropbox(page([file("a", "/p/a.jpg"), file("b", "/p/b.jpg")], "c1"), page([{ ".tag": "deleted", path_lower: "/p/a.jpg" }], "c2"), page([file("b", "/p/b.jpg")], "c3"));
    await sync();
    const ed = await signIn("Ed", "editor");
    await trash(ed.cookie, [(await trashed("a")).id, (await trashed("b")).id]);
    await sync();
    expect((await trashed("a")).deleted_at).not.toBeNull();
    expect((await J(await call("GET", "/api/photos/trash", undefined, ed.cookie))).total).toBe(1);
    // b was deleted from Dropbox by us (the row says so); the same file listed again is a new file.
    await libraryRows("UPDATE photos SET deleted_at = '2024-01-01T00:00:00Z' WHERE dropbox_id = 'id:b'");
    await sync();
    expect(await trashed("b")).toMatchObject({ trashed_at: null, deleted_at: null });
    expect(await listed(ed.cookie)).toEqual(["b.jpg"]);
  });
});
