import {
  authStatus, inviteInfo, loginOptions, loginVerify, logout, parseRole, passkeyOptions, passkeyVerify,
  registerOptions, registerVerify, requireDeviceOrUser, requireUser,
} from "./auth";
import { cleanTag } from "../shared/types";
import type { SmartView } from "../shared/types";
import { filterConditions } from "./albums";
import { tellObjects } from "./build";
import { Directory } from "./directory";
import { fail, json, libraryFailure, library, directory, newToken, readJson, sha256Hex, type Env, type Handler } from "./http";
import { Library, type PhotoFilter } from "./library";
import { limited } from "./limit";
import { faceCrop, runnerAuthorized, runnerFacePut, runnerPreviewPut, runnerRpc, runnerSocket, runnerSourceGet, runnerThumbGet, runnerThumbPut, runnerWait, wakeRoute } from "./runner";
import {
  tvApprove, tvDeny, tvDeviceDelete, tvDevices, tvMe, tvPair, tvPairingGet, tvPhoto, tvSourcePhotos, tvSources, tvState, tvToken,
} from "./tv";
import { dropboxWebhook } from "./webhook";

export { Directory, Library };

const routes: [method: string, pattern: RegExp, handler: Handler][] = [];
const route = (method: string, pattern: string, handler: Handler) =>
  routes.push([method, new RegExp(`^${pattern}$`), handler]);

// ---- auth ----
route("GET", "/api/auth/status", (_r, env) => authStatus(env));
route("GET", "/api/auth/invite", inviteInfo);
route("POST", "/api/auth/register/options", registerOptions);
route("POST", "/api/auth/register/verify", registerVerify);
route("POST", "/api/auth/login/options", (_r, env) => loginOptions(env));
route("POST", "/api/auth/login/verify", loginVerify);
route("POST", "/api/auth/logout", logout);

route("GET", "/api/me", async (request, env) => json({ user: await requireUser(request, env) }));

// ---- a user's own passkeys ----
route("GET", "/api/passkeys", async (request, env) => {
  const user = await requireUser(request, env);
  return json({ passkeys: await directory(env).listPasskeys(user.id) });
});
route("POST", "/api/passkeys/options", passkeyOptions);
route("POST", "/api/passkeys/verify", passkeyVerify);
route("DELETE", "/api/passkeys/([^/]+)", async (request, env, [id]) => {
  const user = await requireUser(request, env);
  const result = await directory(env).deletePasskey(user.id, id);
  if (result === "not found") throw fail(404, "passkey not found");
  if (result === "last passkey") throw fail(400, "you cannot remove your only passkey");
  return json({ passkeys: await directory(env).listPasskeys(user.id) });
});

// ---- users and invites (owner) ----
route("GET", "/api/users", async (request, env) => {
  await requireUser(request, env, "owner");
  return json({ users: await directory(env).listUsers() });
});

route("DELETE", "/api/users/([^/]+)", async (request, env, [id]) => {
  const user = await requireUser(request, env, "owner");
  if (id === user.id) throw fail(400, "you cannot remove yourself");
  const dir = directory(env);
  if (!(await dir.getUser(id))) throw fail(404, "user not found");
  await dir.deleteUser(id);
  return json({ ok: true });
});

route("GET", "/api/invites", async (request, env) => {
  await requireUser(request, env, "owner");
  return json({ invites: await directory(env).listInvites() });
});

// Body: { role } for a new user, or { userId } to let an existing user back in (their role stays).
route("POST", "/api/invites", async (request, env) => {
  const user = await requireUser(request, env, "owner");
  const body = await readJson(request);
  const dir = directory(env);
  let role;
  let forUserId: string | null = null;
  if (typeof body.userId === "string") {
    const target = await dir.getUser(body.userId);
    if (!target) throw fail(404, "user not found");
    role = target.role;
    forUserId = target.id;
  } else {
    role = parseRole(body.role);
  }
  const token = newToken();
  await dir.createInvite(user.id, role, await sha256Hex(token), forUserId);
  return json({ url: `${env.ORIGIN}/register?invite=${token}` });
});

route("DELETE", "/api/invites/(\\d+)", async (request, env, [id]) => {
  await requireUser(request, env, "owner");
  if (!(await directory(env).deleteInvite(Number(id)))) throw fail(404, "invite not found");
  return json({ ok: true });
});

// ---- the library ----
route("GET", "/api/status", async (request, env) => {
  await requireUser(request, env);
  return json(await library(env).status());
});

// An editor or owner puts failed thumbnails and metadata back in the queue.
route("POST", "/api/status/retry", async (request, env) => {
  await requireUser(request, env, "editor");
  return json({ retried: await library(env).retryFailed() });
});

// The filter that photos, faces and people share, from the query string: the conditions an album stores (see
// filterConditions) and `sort`, `order` ("asc" lists oldest first), `person`, `album` (one more filter: the album's own)
// and `smart` ("<id>:yes", "<id>:no" or "<id>:suggested", the id alone meaning yes: see PhotoFilter).
function photoFilter(q: URLSearchParams): PhotoFilter {
  const [person, album] = [q.get("person"), q.get("album")];
  if (person !== null && !/^[1-9]\d{0,14}$/.test(person)) throw fail(400, "person must be a person id");
  if (album !== null && !/^[1-9]\d{0,14}$/.test(album)) throw fail(400, "album must be an album id");
  const smart = q.get("smart");
  const m = smart === null ? null : /^([1-9]\d{0,14})(?::(yes|no|suggested))?$/.exec(smart);
  if (smart !== null && !m) throw fail(400, "smart must be a smart tag id, with :yes, :no or :suggested");
  return {
    ...filterConditions(q), sort: q.get("sort"), order: q.get("order"), smart: m && { id: Number(m[1]), view: (m[2] ?? "yes") as SmartView },
    person: person === null ? null : Number(person), album: album === null ? null : Number(album),
  };
}

// A page of a list: `limit` (1 to 500, else `fallback`) and the cursor.
function paging(q: URLSearchParams, fallback: number): { cursor: string | null; limit: number } {
  const limit = q.has("limit") ? Number(q.get("limit")) : fallback;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw fail(400, "limit must be 1 to 500");
  return { cursor: q.get("cursor") || null, limit };
}

route("GET", "/api/photos", async (request, env) => {
  await requireUser(request, env);
  const q = new URL(request.url).searchParams;
  return json(await library(env).listPhotos({ ...photoFilter(q), ...paging(q, 100) }));
});

// The photos the filter keeps that have a position, gathered into the grid of a zoom level (0 to 22).
route("GET", "/api/map", async (request, env) => {
  await requireUser(request, env);
  const q = new URL(request.url).searchParams;
  const zoom = q.get("zoom");
  if (zoom === null || !/^\d{1,2}$/.test(zoom)) throw fail(400, "zoom must be a whole number from 0 to 22");
  return json(await library(env).map(photoFilter(q), Number(zoom)));
});

// The faces on the photos the filter keeps, in the photos' order.
route("GET", "/api/faces", async (request, env) => {
  await requireUser(request, env);
  const q = new URL(request.url).searchParams;
  return json(await library(env).listFaces({ ...photoFilter(q), ...paging(q, 200) }));
});

// Where the faces are on up to 300 photos (photos=1,2,3), by photo id.
route("GET", "/api/faces/boxes", async (request, env) => {
  await requireUser(request, env);
  const photos = new URL(request.url).searchParams.get("photos") ?? "";
  if (!/^\d{1,15}(,\d{1,15}){0,299}$/.test(photos)) throw fail(400, "photos must be 1 to 300 photo ids");
  return json(await library(env).faceBoxes(photos.split(",").map(Number)));
});

// The owner sets how many photos per UTC day may be sent to Anthropic to be captioned (0 pauses it). Body: { perDay }.
route("PUT", "/api/captions/cap", async (request, env) => {
  await requireUser(request, env, "owner");
  const { perDay } = await readJson(request);
  return json({ perDay: await library(env).setCaptionCap(perDay) });
});

// The bin: editors and owners put photos in it (Dropbox deletes them an hour later), list it and bring them back.
// Bodies: { ids: [photoIds] }, at most TRASH_IDS_MAX each; the answer says which ids changed.
route("POST", "/api/photos/trash", async (request, env) => {
  const user = await requireUser(request, env, "editor");
  return json(await library(env).trash((await readJson(request)).ids, user.id));
});

// The tags of photos: any signed-in user lists the visible tags that start with `q` (cleaned as a tag is) with their photo
// counts, an editor or owner adds and removes them. Body: { ids: [photoIds], add?: [tags], remove?: [tags] }, at most
// TRASH_IDS_MAX ids; the answer says which ids were changed. A tag is cleaned like the model's, and one with nothing left is refused.
route("GET", "/api/tags", async (request, env) => {
  await requireUser(request, env);
  return json(await library(env).tags(cleanTag(new URL(request.url).searchParams.get("q") ?? "")));
});

route("POST", "/api/photos/tags", async (request, env) => {
  await requireUser(request, env, "editor");
  const body = await readJson(request);
  const names = (v: unknown, what: string): string[] => {
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.some((t) => typeof t !== "string")) throw fail(400, `${what} must be a list of tags`);
    const tags = (v as string[]).map(cleanTag);
    if (tags.some((t) => !t)) throw fail(400, `${what} has a tag with no letters or digits`);
    return [...new Set(tags)];
  };
  const add = names(body.add, "add");
  const remove = names(body.remove, "remove");
  if (!add.length && !remove.length) throw fail(400, "nothing to add or remove");
  return json(await library(env).tagPhotos(body.ids, add, remove));
});

// Smart tags (see smart.ts): anyone signed in reads them, an editor or owner defines and teaches them. Body of a new one:
// { name, description? }; a PATCH takes either. The marks are the examples its classifier learns from, body
// { ids: [photoIds], mark: "yes" | "no" | null } with at most TRASH_IDS_MAX ids; the answer says which ids were changed.
// What a smart tag suggests, and what is marked for it, are the lists with `smart=<id>:<view>`.
route("GET", "/api/smart", async (request, env) => {
  await requireUser(request, env);
  return json(await library(env).smartTags());
});

route("POST", "/api/smart", async (request, env) => {
  await requireUser(request, env, "editor");
  const { name, description } = await readJson(request);
  return json(await library(env).createSmartTag(name, description));
});

route("PATCH", "/api/smart/(\\d{1,15})", async (request, env, [id]) => {
  await requireUser(request, env, "editor");
  const { name, description } = await readJson(request);
  return json(await library(env).patchSmartTag(Number(id), name, description));
});

route("DELETE", "/api/smart/(\\d{1,15})", async (request, env, [id]) => {
  await requireUser(request, env, "editor");
  if (!(await library(env).deleteSmartTag(Number(id)))) throw fail(404, "not found: smart tag");
  return json({ ok: true });
});

route("POST", "/api/smart/(\\d{1,15})/marks", async (request, env, [id]) => {
  await requireUser(request, env, "editor");
  const { ids, mark } = await readJson(request);
  if (mark !== "yes" && mark !== "no" && mark !== null) throw fail(400, 'mark must be "yes", "no" or null');
  return json(await library(env).markSmart(Number(id), ids, mark));
});

// Albums: anyone signed in reads, an editor or owner writes. An album is a name and a stored filter (see albums.ts); a simple
// one is its own hidden tag on its photos. POST body: { name, description?, filter?, photoIds? }: with a `filter` a live album,
// without one a simple album that photoIds (at most TRASH_IDS_MAX) are put in. PATCH body: any of { name, description, filter,
// coverPhotoId } (the filter of a filter album only; null clears the cover). Photos body: { add?: [ids], remove?: [ids], drop?: [ids] }, of
// any album: adding puts the photo in by hand, removing takes it out (and hides it from an album with a filter); `drop` only forgets an add. Deleting an
// album never touches photos.
route("GET", "/api/albums", async (request, env) => {
  await requireUser(request, env);
  return json(await library(env).albums());
});

route("GET", "/api/albums/(\\d{1,15})", async (request, env, [id]) => {
  await requireUser(request, env);
  const album = await library(env).album(Number(id));
  if (!album) throw fail(404, "album not found");
  return json(album);
});

route("POST", "/api/albums", async (request, env) => {
  const user = await requireUser(request, env, "editor");
  const body = await readJson(request);
  return json(await library(env).createAlbum(user.id, body.name, body.description, body.filter, body.photoIds));
});

route("PATCH", "/api/albums/(\\d{1,15})", async (request, env, [id]) => {
  await requireUser(request, env, "editor");
  const { name, description, filter, coverPhotoId } = await readJson(request);
  return json(await library(env).patchAlbum(Number(id), { name, description, filter, coverPhotoId }));
});

route("DELETE", "/api/albums/(\\d{1,15})", async (request, env, [id]) => {
  await requireUser(request, env, "editor");
  if (!(await library(env).deleteAlbum(Number(id)))) throw fail(404, "album not found");
  return json({ ok: true });
});

route("POST", "/api/albums/(\\d{1,15})/photos", async (request, env, [id]) => {
  await requireUser(request, env, "editor");
  const { add, remove, drop } = await readJson(request);
  return json(await library(env).albumPhotos(Number(id), add, remove, drop));
});

route("POST", "/api/photos/restore", async (request, env) => {
  await requireUser(request, env, "editor");
  return json(await library(env).restore((await readJson(request)).ids));
});

route("GET", "/api/photos/trash", async (request, env) => {
  await requireUser(request, env, "editor");
  const q = new URL(request.url).searchParams;
  const { cursor, limit } = paging(q, 100);
  const list = await library(env).trashList(cursor, limit);
  const names = new Map((await directory(env).listUsers()).map((u) => [u.id, u.name]));
  return json({ ...list, photos: list.photos.map((p) => ({ ...p, trashedByName: (p.trashedBy && names.get(p.trashedBy)) || null })) });
});

route("GET", "/api/photos/(\\d+)", async (request, env, [id]) => {
  await requireUser(request, env);
  const album = new URL(request.url).searchParams.get("album");
  if (album !== null && !/^[1-9]\d{0,14}$/.test(album)) throw fail(400, "album must be an album id");
  const photo = await library(env).photo(Number(id), album === null ? null : Number(album));
  if (!photo) throw fail(404, "photo not found");
  return json(photo);
});

// Dropbox links last four hours; a redirect is never cached by the browser, so a video that is played and sought in
// asks here for each range, and the Library hands out the link it made a few minutes ago (see `originalLink`).
route("GET", "/api/photos/(\\d+)/original", async (request, env, [id]) => {
  await requireUser(request, env);
  const r = await library(env).originalLink(Number(id));
  if ("error" in r) throw fail(r.status, r.error);
  return new Response(null, { status: 302, headers: { Location: r.link, "Cache-Control": "no-store" } });
});

route("GET", "/api/folders", async (request, env) => {
  await requireUser(request, env);
  const q = new URL(request.url).searchParams;
  return json(await library(env).folders(q.get("prefix"), q.get("excluded") === "1"));
});

// Thumbnails come from R2 only, never from Dropbox, and without asking the Library: the URL names the photo and
// its content version (both are in the photo list), so it can be cached for good. R2's copy carries the version it
// was written for; an older URL after the content changed is a 404.
route("GET", "/thumb/(id:[\\w-]+)/([\\w-]{1,64})/(sm|lg)", async (request, env, [dropboxId, version, size]) => {
  await requireDeviceOrUser(request, env);
  const etag = `"${version}-${size}"`;
  const headers = { ETag: etag, "Cache-Control": "private, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" };
  const wanted = request.headers.get("If-None-Match")?.split(",").map((t) => t.trim().replace(/^W\//, ""));
  if (wanted?.includes(etag) || wanted?.includes("*")) return new Response(null, { status: 304, headers });
  const object = await env.BUCKET.get(`thumbs/${dropboxId}/${size}.jpg`);
  if (!object || object.customMetadata?.version !== version) {
    await object?.body.cancel();
    throw fail(404, "no thumbnail");
  }
  return new Response(object.body, { headers: { ...headers, "Content-Type": "image/jpeg", "Content-Length": String(object.size) } });
});

// The hover preview of a video: a short MP4, named and versioned like a thumbnail. Browsers (iOS Safari always) fetch
// video in ranges, so `Range` is answered: 206 with Content-Range, 416 when no byte of it exists, and the whole clip when
// the header is not a single byte range.
route("GET", "/thumb/(id:[\\w-]+)/([\\w-]{1,64})/preview", async (request, env, [dropboxId, version]) => {
  await requireDeviceOrUser(request, env);
  const etag = `"${version}-preview"`;
  const headers = {
    ETag: etag, "Cache-Control": "private, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff",
    "Accept-Ranges": "bytes", "Content-Type": "video/mp4",
  };
  const wanted = request.headers.get("If-None-Match")?.split(",").map((t) => t.trim().replace(/^W\//, ""));
  if (wanted?.includes(etag) || wanted?.includes("*")) return new Response(null, { status: 304, headers });
  const key = `thumbs/${dropboxId}/preview.mp4`;
  const head = await env.BUCKET.head(key);
  if (!head || head.customMetadata?.version !== version) throw fail(404, "no preview");
  const total = head.size;
  const m = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get("Range")?.trim() ?? "");
  if (!m || (m[1] === "" && m[2] === "")) {
    const object = await env.BUCKET.get(key);
    if (!object || object.customMetadata?.version !== version) {
      await object?.body.cancel();
      throw fail(404, "no preview");
    }
    return new Response(object.body, { headers: { ...headers, "Content-Length": String(object.size) } });
  }
  // bytes=a-b, bytes=a- and bytes=-n (the last n bytes).
  let start: number;
  let end: number;
  if (m[1] === "") {
    const n = Number(m[2]);
    start = Math.max(total - n, 0);
    end = total - 1;
    if (n === 0) start = total; // asks for nothing: unsatisfiable
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? total - 1 : Math.min(Number(m[2]), total - 1);
  }
  if (start >= total || end < start) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${total}`, "Accept-Ranges": "bytes" } });
  const object = await env.BUCKET.get(key, { range: { offset: start, length: end - start + 1 } });
  if (!object || object.customMetadata?.version !== version || !("body" in object)) {
    throw fail(404, "no preview");
  }
  return new Response(object.body, {
    status: 206,
    headers: { ...headers, "Content-Range": `bytes ${start}-${end}/${total}`, "Content-Length": String(end - start + 1) },
  });
});

// Face crops, like thumbnails, come from R2 for any signed-in user.
route("GET", "/face/(\\d{1,15})", async (request, env, params) => {
  await requireUser(request, env);
  return faceCrop(request, env, params);
});

// ---- TVs: a packaged app pairs by a code (see CLAUDE.md), then holds a bearer device token ----
route("POST", "/api/tv/pair", tvPair);
route("POST", "/api/tv/token", tvToken);
route("GET", "/api/tv/pairings/([^/]+)", tvPairingGet);
route("POST", "/api/tv/pairings/([^/]+)/approve", tvApprove);
route("POST", "/api/tv/pairings/([^/]+)/deny", tvDeny);
route("GET", "/api/tv/devices", tvDevices);
route("DELETE", "/api/tv/devices/([^/]+)", tvDeviceDelete);
route("GET", "/api/tv/sources", tvSources);
route("GET", "/api/tv/sources/([^/]+)/photos", tvSourcePhotos);
route("GET", "/api/tv/photos/(\\d+)", tvPhoto);
route("GET", "/api/tv/me", tvMe);
route("PUT", "/api/tv/state", tvState);

// ---- people and faces: anyone signed in reads, an editor or owner writes ----
route("GET", "/api/people", async (request, env) => {
  await requireUser(request, env);
  const q = new URL(request.url).searchParams;
  // Only these narrow the people; `mode`, `in` and `sort` alone change nothing.
  const filtered = ["prefix", "from", "to", "people", "q", "person", "tag", "album", "smart"].some((name) => q.has(name));
  return json(await library(env).listPeople(q.get("hidden") === "1", filtered ? photoFilter(q) : null, q.get("excluded") === "1"));
});

route("GET", "/api/people/(\\d+)", async (request, env, [id]) => {
  await requireUser(request, env);
  const person = await library(env).person(Number(id));
  if (!person) throw fail(404, "person not found");
  return json(person);
});

route("PATCH", "/api/people/(\\d+)", async (request, env, [id]) => {
  await requireUser(request, env, "editor");
  const body = await readJson(request);
  return json(await library(env).patchPerson(Number(id), body.name, body.hidden, body.coverFaceId));
});

// The faces to offer as the person's picture, and the current one: { cover, faces, fromRunner } (see PersonPictures).
route("GET", "/api/people/(\\d+)/pictures", async (request, env, [id]) => {
  await requireUser(request, env, "editor");
  const pictures = await library(env).personPictures(Number(id));
  if (!pictures) throw fail(404, "person not found");
  return json(pictures);
});

// Body: { from: id | [ids] }. Each of `from` is merged into this person and deleted. Returns { person, entries }: the entries
// (one per source) are what POST /api/changes/:id/undo takes back.
route("POST", "/api/people/(\\d+)/merge", async (request, env, [id]) => {
  const user = await requireUser(request, env, "editor");
  const { from } = await readJson(request);
  const sources = Array.isArray(from) ? from : [from];
  if (!sources.length || sources.length > 100 || sources.some((s) => !Number.isInteger(s) || (s as number) < 1)) throw fail(400, "from must be a person id or a list of them");
  return json(await library(env).mergePeople(Number(id), sources as number[], user.id));
});

// People who look like more than one person (two or more faces in each of many photos).
route("GET", "/api/people/mixed", async (request, env) => {
  await requireUser(request, env, "editor");
  return json({ people: await library(env).mixedPeople() });
});

// Body: { ids: [personIds] }. Takes each apart: see POST /api/people/:id/rebuild.
route("POST", "/api/people/rebuild", async (request, env) => {
  const user = await requireUser(request, env, "editor");
  const { ids } = await readJson(request);
  return json(await library(env).rebuildPeople(ids, user.id));
});

// The faces nobody placed go back to be sorted again, the ones a user placed stay; a named person with none keeps one
// face as a seed, an unnamed one left with none is deleted.
route("POST", "/api/people/(\\d+)/rebuild", async (request, env, [id]) => {
  const user = await requireUser(request, env, "editor");
  return json(await library(env).rebuildPerson(Number(id), user.id));
});

// Similar people, merge suggestions, "different people" and the automatic merges: editors and the owner only.
route("GET", "/api/people/(\\d+)/similar", async (request, env, [id]) => {
  await requireUser(request, env, "editor");
  const limit = Number(new URL(request.url).searchParams.get("limit") ?? 30);
  return json({ similar: await library(env).similarPeople(Number(id), Number.isInteger(limit) ? limit : 30) });
});

route("GET", "/api/merge-suggestions", async (request, env) => {
  await requireUser(request, env, "editor");
  const q = new URL(request.url).searchParams;
  const limit = Number(q.get("limit") ?? 20);
  return json(await library(env).mergeSuggestions(q.get("cursor") || null, Number.isInteger(limit) ? limit : 20));
});

// Body: { other: id }. The two are not the same person: they are not suggested or merged automatically again.
route("POST", "/api/people/(\\d+)/different", async (request, env, [id]) => {
  const user = await requireUser(request, env, "editor");
  const { other } = await readJson(request);
  await library(env).markDifferent(Number(id), other, user.id);
  return json({ ok: true });
});

// The latest changes to people that can be undone (merges, the runner's and users', and rebuilds), and whether automatic merging is on.
route("GET", "/api/changes", async (request, env) => {
  await requireUser(request, env, "editor");
  return json(await library(env).changes());
});

// Body: { enabled: boolean }. The owner turns automatic merging on or off (on by default).
route("PUT", "/api/auto-merge", async (request, env) => {
  await requireUser(request, env, "owner");
  const { enabled } = await readJson(request);
  return json({ enabled: await library(env).setAutoMerge(enabled) });
});

// Takes the change back, once; returns the person it concerns.
route("POST", "/api/changes/(\\d+)/undo", async (request, env, [id]) => {
  const user = await requireUser(request, env, "editor");
  return json({ person: await library(env).undoChange(Number(id), user.id) });
});

// Body: { ids: [faceIds], personId | newPerson: "Name" | reject: true }.
route("PATCH", "/api/faces", async (request, env) => {
  await requireUser(request, env, "editor");
  return json(await library(env).correctFaces(await readJson(request)));
});

route("PATCH", "/api/faces/(\\d+)", async (request, env, [id]) => {
  await requireUser(request, env, "editor");
  return json(await library(env).correctFaces({ ...(await readJson(request)), ids: [Number(id)] }));
});

// ---- the runner: bearer token only (see RUNNER.md) ----
route("POST", "/runner/rpc", runnerRpc);
route("GET", "/runner/ws", runnerSocket);
route("GET", "/runner/wait", runnerWait);
route("GET", "/runner/source", runnerSourceGet);
// The Pi that wakes the runner's machine: its own bearer token, no session.
route("GET", "/wake", wakeRoute);
route("GET", "/runner/thumb/(id:[\\w-]{1,200})/(sm|lg)", runnerThumbGet);
route("PUT", "/runner/thumb/(id:[\\w-]{1,200})/(sm|lg)", runnerThumbPut);
route("PUT", "/runner/preview/(id:[\\w-]{1,200})", runnerPreviewPut);
route("PUT", "/runner/face/(\\d{1,15})", runnerFacePut);

route("GET", "/api/exclude-prefixes", async (request, env) => {
  await requireUser(request, env, "owner");
  return json({ prefixes: await library(env).excludePrefixes() });
});

route("PUT", "/api/exclude-prefixes", async (request, env) => {
  await requireUser(request, env, "owner");
  const { prefixes } = await readJson(request);
  if (!Array.isArray(prefixes)) throw fail(400, "prefixes array required");
  return json({ prefixes: await library(env).setExcludePrefixes(prefixes) });
});

// Folders whose photos stay indexed but are left out of lists and searches unless a request says `excluded=1`.
route("GET", "/api/search-excludes", async (request, env) => {
  await requireUser(request, env, "owner");
  return json(await library(env).searchExcludes());
});

route("PUT", "/api/search-excludes", async (request, env) => {
  await requireUser(request, env, "owner");
  const { prefixes } = await readJson(request);
  if (!Array.isArray(prefixes)) throw fail(400, "prefixes array required");
  return json(await library(env).setSearchExcludes(prefixes));
});

// Body: { order: ["media_info", ...] }. The owner says which date a photo takes first: the first source in the list that it
// has (sources left out follow in the default order). Every photo is dated again at once, with no call to Dropbox.
route("PUT", "/api/date-order", async (request, env) => {
  await requireUser(request, env, "owner");
  const { order } = await readJson(request);
  if (!Array.isArray(order)) throw fail(400, "order array required");
  return json({ order: await library(env).setDateOrder(order) });
});

// ---- linking Dropbox (owner). Both are browser navigations, so GET; the callback is checked by its state. ----
function dropboxConfigured(env: Env): void {
  if (!env.DROPBOX_APP_KEY || !env.DROPBOX_APP_SECRET || !env.TOKEN_KEY) throw fail(501, "Dropbox is not configured on this server");
}

route("GET", "/api/dropbox/connect", async (request, env) => {
  await requireUser(request, env, "owner");
  dropboxConfigured(env);
  return Response.redirect(await library(env).beginLink(), 302);
});

route("GET", "/api/dropbox/callback", async (request, env) => {
  await requireUser(request, env, "owner");
  dropboxConfigured(env);
  const q = new URL(request.url).searchParams;
  const back = (result: string) => Response.redirect(`${env.ORIGIN}/account?dropbox=${encodeURIComponent(result)}`, 302);
  const code = q.get("code");
  const state = q.get("state");
  if (q.get("error") || !code || !state) return back("denied");
  try {
    await library(env).finishLink(code, state);
  } catch (e) {
    console.error(e);
    return back("failed");
  }
  return back("linked");
});

const decode = (s: string) => decodeURIComponent(s); // throws URIError on malformed escapes

// Cookie-authenticated routes are cross-site-request-forgery targets (sibling subdomains are same-site, so
// SameSite does not help): every mutating /api request must come from our own origin. The exceptions are the two calls
// a TV makes before it has anything (they read no cookie; a packaged app's Origin is "null" or absent) and a request to
// /api/tv/ with an Authorization header, which is a device's and never uses the cookie (see requireCookieUser).
function csrfBlocked(request: Request, env: Env, path: string): boolean {
  if (request.method === "GET" || request.method === "HEAD" || !path.startsWith("/api/")) return false;
  if (path === "/api/tv/pair" || path === "/api/tv/token") return false;
  if (path.startsWith("/api/tv/") && request.headers.has("Authorization")) return false;
  return request.headers.get("Origin") !== env.ORIGIN;
}

// The TV app is cross-origin: it may read these paths from anywhere, and holds no cookie, so credentials are never allowed.
const isTvPath = (path: string) => path.startsWith("/api/tv/") || path.startsWith("/thumb/");

const CORS = { "Access-Control-Allow-Origin": "*" };
const PREFLIGHT = {
  ...CORS, "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS", "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Max-Age": "86400",
};

async function handle(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  // Awaited, so an older object has reset before this request's own calls reach it, not in the middle of them.
  // Only the first request of an isolate waits: later ones find the objects told, and a failed call is swallowed.
  await tellObjects(env, ctx);
  const url = new URL(request.url);
  try {
    if (url.pathname === "/webhook/dropbox") return await dropboxWebhook(request, env);
    // The runner's token, and only it, opens /runner; a cookie never does, and the token opens nothing else.
    if (url.pathname.startsWith("/runner/") && !(await runnerAuthorized(request, env))) return Response.json({ error: "unauthorized" }, { status: 401 });
    if (csrfBlocked(request, env, url.pathname)) throw fail(403, "cross-origin request refused");
    const refused = await limited(request, env, url.pathname);
    if (refused) return refused;
    for (const [method, pattern, handler] of routes) {
      const m = request.method === method ? pattern.exec(url.pathname) : null;
      if (!m) continue;
      let params: string[];
      try {
        params = m.slice(1).map(decode);
      } catch {
        return fail(404, "not found");
      }
      return await handler(request, env, params);
    }
    return fail(404, "not found");
  } catch (e) {
    if (e instanceof Response) return e;
    const mapped = libraryFailure(e);
    if (mapped instanceof Response) return mapped;
    console.error(e);
    return fail(500, "internal error");
  }
}

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (!isTvPath(path)) return handle(request, env, ctx);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: PREFLIGHT });
    // Every answer on these paths, errors included, is readable by the TV.
    const res = await handle(request, env, ctx);
    const out = new Response(res.body, res);
    for (const [name, value] of Object.entries(CORS)) out.headers.set(name, value);
    return out;
  },

  // The safety net for a missed webhook.
  async scheduled(_controller, env, ctx?: ExecutionContext): Promise<void> {
    // Awaited, so the sync below reaches the object that replaced an older one.
    await tellObjects(env, ctx);
    await library(env).requestSync();
  },
} satisfies ExportedHandler<Env>;
