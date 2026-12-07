import type { TrashListResponse } from "../shared/types";
import { api, errorMessage } from "./api";
import { offerRestore } from "./merge";
import { forgetPeople } from "./people";
import { createStore, useStore } from "./store";

// The most photo ids one request takes (the server's limit), and how long the notice with Undo stays.
const CHUNK = 200;
const NOTICE_MS = 12_000;

// Counts the restores, so that a list of photos shown meanwhile is loaded again.
const restored = createStore(0);
export const useRestored = () => useStore(restored);
export const restoredCount = () => restored.get();

async function send(path: string, ids: number[], into: number[]): Promise<void> {
  for (let i = 0; i < ids.length; i += CHUNK) into.push(...(await api<{ ids: number[] }>("POST", path, { ids: ids.slice(i, i + CHUNK) })).ids);
}

// Brings photos back from the bin; returns the ones that came back.
export async function restorePhotos(ids: number[]): Promise<number[]> {
  const done: number[] = [];
  try {
    await send("/api/photos/restore", ids, done);
  } finally {
    if (done.length) {
      forgetPeople();
      restored.set(restored.get() + 1);
    }
  }
  return done;
}

// Puts photos in the bin and offers one Undo for all that went in. Never throws: `done` are the ids that went in (also
// when a later request failed) and `error` says why the rest did not.
export async function trashPhotos(ids: number[]): Promise<{ done: number[]; error: string }> {
  const done: number[] = [];
  let error = "";
  try {
    await send("/api/photos/trash", ids, done);
  } catch (e) {
    error = errorMessage(e);
  }
  if (done.length) {
    forgetPeople();
    offerRestore(`Deleted ${done.length.toLocaleString()} ${done.length === 1 ? "photo" : "photos"}`, async () => void (await restorePhotos(done)), NOTICE_MS);
  }
  return { done, error };
}

// Every photo in the bin, page after page.
export async function allTrashedIds(): Promise<number[]> {
  const ids: number[] = [];
  let cursor: string | null = null;
  do {
    const r: TrashListResponse = await api("GET", `/api/photos/trash?limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    ids.push(...r.photos.map((p) => p.id));
    cursor = r.nextCursor;
  } while (cursor);
  return ids;
}
