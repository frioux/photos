import type { Album, AlbumsResponse, PersonSummary } from "../shared/types";
import { api, errorMessage } from "./api";
import type { Filters } from "./filters";
import { personLabel } from "./people";

// The most photo ids one request takes (the server's limit).
const CHUNK = 200;

// Every album, kept until something changes one.
let cached: Promise<AlbumsResponse> | null = null;

export function loadAlbums(fresh = false): Promise<AlbumsResponse> {
  if (!cached || fresh) {
    cached = api<AlbumsResponse>("GET", "/api/albums");
    cached.catch(() => (cached = null));
  }
  return cached;
}

export const forgetAlbums = () => {
  cached = null;
};

// Puts photos in an album (showing them there again if they were hidden from it), or in a new one named `target`, a request per CHUNK ids. Never throws: `album` is the
// album's id (null when none could be made), `done` the ids that are in it (also when a later request failed) and
// `error` says why the rest are not.
export async function addToAlbum(target: number | string, ids: number[]): Promise<{ album: number | null; done: number[]; error: string }> {
  let album = typeof target === "number" ? target : null;
  const done: number[] = [];
  try {
    let rest = ids;
    if (album === null) {
      album = (await api<Album>("POST", "/api/albums", { name: target, photoIds: ids.slice(0, CHUNK) })).id;
      done.push(...ids.slice(0, CHUNK));
      rest = ids.slice(CHUNK);
    }
    for (let i = 0; i < rest.length; i += CHUNK) {
      done.push(...(await api<{ added: number[] }>("POST", `/api/albums/${album}/photos`, { add: rest.slice(i, i + CHUNK) })).added);
    }
    return { album, done, error: "" };
  } catch (e) {
    return { album, done, error: errorMessage(e) };
  } finally {
    forgetAlbums();
  }
}

// Takes photos out of an album (an album with a filter hides them, unless `undoAdd`: they were only added by hand, which is
// forgotten), a request per CHUNK ids; the same answer as addToAlbum's.
export async function removeFromAlbum(album: number, ids: number[], undoAdd = false): Promise<{ done: number[]; error: string }> {
  const done: number[] = [];
  try {
    for (let i = 0; i < ids.length; i += CHUNK) {
      done.push(...(await api<{ removed: number[] }>("POST", `/api/albums/${album}/photos`, { [undoAdd ? "drop" : "remove"]: ids.slice(i, i + CHUNK) })).removed);
    }
    return { done, error: "" };
  } catch (e) {
    return { done, error: errorMessage(e) };
  } finally {
    forgetAlbums();
  }
}

// The filter in words, for the screen of a filter album: "2019-01-01 to 2019-12-31, in /trips, tagged dog, with Ada and Ben".
export function describeFilter(f: Filters, people: PersonSummary[] | null): string {
  const names = f.people.map((id) => { const p = people?.find((x) => x.id === id); return p ? personLabel(p) : `person ${id}`; });
  const parts = [
    f.from || f.to ? `${f.from || "the beginning"} to ${f.to || "now"}` : "",
    f.prefixes.length ? `in ${f.prefixes.join(" or ")}` : "",
    f.tags.length ? `tagged ${f.tags.join(" and ")}` : "",
    names.length ? `with ${names.join(f.mode === "any" ? " or " : " and ")}` : "",
    f.q.trim() ? `matching "${f.q.trim()}"${f.in ? ` in ${f.in}` : ""}` : "",
    f.box ? "in the chosen map area" : "",
    f.excluded ? "including excluded images" : "",
  ];
  return parts.filter(Boolean).join(", ");
}
