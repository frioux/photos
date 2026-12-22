import type { ClutterMark } from "../shared/types";
import { api, errorMessage } from "./api";

// The most photo ids one request takes (the server's limit).
const CHUNK = 200;

// One request per CHUNK ids. Never throws: `done` are the ids that were changed (also when a later request failed) and
// `error` says why the rest were not.
async function inChunks(ids: number[], path: string, change: object): Promise<{ done: number[]; error: string }> {
  const done: number[] = [];
  try {
    for (let i = 0; i < ids.length; i += CHUNK) {
      done.push(...(await api<{ ids: number[] }>("POST", path, { ids: ids.slice(i, i + CHUNK), ...change })).ids);
    }
    return { done, error: "" };
  } catch (e) {
    return { done, error: errorMessage(e) };
  }
}

// Adds and removes tags on photos.
export const changeTags = (ids: number[], change: { add?: string[]; remove?: string[] }) => inChunks(ids, "/api/photos/tags", change);

// Marks photos as clutter or not, or takes the mark off.
export const markClutter = (ids: number[], mark: ClutterMark) => inChunks(ids, "/api/photos/clutter", { mark });
