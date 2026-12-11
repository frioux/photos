import { api, errorMessage } from "./api";

// The most photo ids one request takes (the server's limit).
const CHUNK = 200;

// Adds and removes tags on photos, a request per CHUNK ids. Never throws: `done` are the ids that were changed (also when a
// later request failed) and `error` says why the rest were not.
export async function changeTags(ids: number[], change: { add?: string[]; remove?: string[] }): Promise<{ done: number[]; error: string }> {
  const done: number[] = [];
  try {
    for (let i = 0; i < ids.length; i += CHUNK) {
      done.push(...(await api<{ ids: number[] }>("POST", "/api/photos/tags", { ids: ids.slice(i, i + CHUNK), ...change })).ids);
    }
    return { done, error: "" };
  } catch (e) {
    return { done, error: errorMessage(e) };
  }
}
