import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Library } from "../src/worker/library";
import { call, J, libraryRows, libraryStub, reset, signIn } from "./helpers";
import { JPEG, ok, put, seed } from "./runner-helpers";

let ed: { cookie: string; id: string };
beforeEach(async () => {
  await reset();
  ed = await signIn("Ed", "editor");
});

const get = async (path: string) => J(await call("GET", path, undefined, ed.cookie));
const listed = async (query = "") => (await get(`/api/photos?${query}`)).photos.map((p: { id: number }) => p.id).sort();
const tagged = async () => (await libraryRows<{ photo_id: number }>("SELECT photo_id FROM photo_tags WHERE tag = 'no_thumbnail' ORDER BY photo_id")).map((r) => r.photo_id);
const claim = async (kind: string) => (await ok("Claim", { kinds: [kind], limit: 1 })).items[0];
const fail = async (kind: string) => {
  const i = await claim(kind);
  await ok("Fail", { kind, photo_id: i.photo_id, attempt: i.attempt, version: i.version, error: "not a decodable image", permanent: true });
};

describe("no_thumbnail", () => {
  it("is put on what the runner or Dropbox gave up on, not on what still waits or is retried later", async () => {
    const bad = await seed("bad", { thumb: "unsupported" });
    await fail("render");
    const clip = await seed("clip", { thumb: "unsupported", kind: "video", path: "/p/clip.mov" });
    await fail("video");
    const boom = await seed("boom", { thumb: "pending" });
    await libraryRows("UPDATE photos SET thumb_state = 'failed' WHERE id = ?", boom);
    const waiting = await seed("waiting", { thumb: "unsupported" });
    const i = await claim("render");
    await ok("Fail", { kind: "render", photo_id: waiting, attempt: 1, version: i.version, error: "timeout" });
    await seed("fine");
    expect(await tagged()).toEqual([bad, clip, boom]);
    // It is hidden: not among the photo's tags or the suggestions.
    expect((await get(`/api/photos/${bad}`)).tags).toEqual([]);
    expect((await get("/api/tags?q=no")).tags).toEqual([]);
    expect((await get("/api/status")).noThumbnail).toBe(3);
  });

  it("comes off with a thumbnail or new content, and stays through a retry", async () => {
    const a = await seed("a", { thumb: "unsupported" });
    await fail("render");
    await call("POST", "/api/status/retry", undefined, ed.cookie);
    expect(await tagged()).toEqual([a]);
    const i = await claim("render");
    for (const size of ["lg", "sm"]) expect((await put(`/runner/thumb/id:a/${size}?version=${i.version}`, JPEG)).status).toBe(200);
    await ok("Finish", { kind: "render", photo_id: a, attempt: i.attempt, version: i.version });
    expect(await tagged()).toEqual([]);

    // The sync sees the same file again (the tag stays), then a new version of it (it goes).
    const b = await seed("b", { thumb: "unsupported" });
    await fail("render");
    const sync = (hash: string) =>
      runInDurableObject(libraryStub(), (l: Library) => {
        const entry = { ".tag": "file", id: "id:b", path_lower: "/p/b.jpg", path_display: "/p/b.jpg", rev: "r", size: 10, content_hash: hash, server_modified: "2020-01-02T03:04:05Z" };
        (l as unknown as { applyEntry(e: unknown, gen: null, excluded: string[], now: string): void }).applyEntry(entry, null, [], new Date().toISOString());
      });
    await sync("h-b");
    expect(await tagged()).toEqual([b]);
    await sync("h-new");
    expect(await tagged()).toEqual([]);
  });

  it("keeps photos out of lists, the map, folder counts and filter albums unless asked for", async () => {
    const fine = await seed("fine", { path: "/pics/fine.jpg" });
    const bad = await seed("bad", { path: "/pics/bad.jpg", thumb: "unsupported" });
    await seed("only", { path: "/junk/only.jpg", thumb: "failed" });
    await fail("render");
    await libraryRows("UPDATE photos SET lat = 10, lon = 10");
    expect(await listed()).toEqual([fine, bad + 1]); // `only` was made failed, with no change to see: not tagged
    await libraryRows("UPDATE photos SET thumb_state = thumb_state");
    expect(await listed()).toEqual([fine]);
    expect(await listed("q=bad")).toEqual([]);
    expect(await listed("excluded=1")).toEqual([fine, bad, bad + 1]);
    expect(await listed("tag=no_thumbnail")).toEqual([bad, bad + 1]);
    expect((await get("/api/map?zoom=3")).total).toBe(1);
    expect((await get("/api/folders")).folders).toEqual([{ name: "pics", path: "/pics", photos: 1 }]);
    expect((await get("/api/folders?excluded=1")).folders).toHaveLength(2);

    const album = (await J(await call("POST", "/api/albums", { name: "Pics", filter: "prefix=/pics" }, ed.cookie))) as any;
    const id = album.id ?? album.album.id;
    expect(await listed(`album=${id}`)).toEqual([fine]);
    expect(await listed(`album=${id}&excluded=1`)).toEqual([fine, bad]);
    // Added by hand, it shows.
    expect((await call("POST", `/api/albums/${id}/photos`, { add: [bad] }, ed.cookie)).status).toBe(200);
    expect(await listed(`album=${id}`)).toEqual([fine, bad]);
  });
});
