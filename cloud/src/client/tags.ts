import { useEffect, useState } from "preact/hooks";
import type { SmartMark, SmartTag, SmartTagsResponse, SmartView } from "../shared/types";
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

// Marks photos for a smart tag as yes or no, or takes the mark off.
export const markSmart = (ids: number[], id: number, mark: SmartMark) => inChunks(ids, `/api/smart/${id}/marks`, { mark });

// The smart tags: those last read at once, read again by each screen that shows them. Empty until the first answer.
let known: SmartTag[] = [];
export function useSmartTags(): SmartTag[] {
  const [smart, setSmart] = useState(known);
  useEffect(() => {
    // A failure keeps what there is: they are what the screen offers, not what it is for.
    api<SmartTagsResponse>("GET", "/api/smart").then((r) => setSmart((known = r.smart)), () => {});
  }, []);
  return smart;
}

// What a list of a smart tag's photos is called.
export const smartLabel = (name: string, view: SmartView): string => (view === "yes" ? name : view === "no" ? `Not ${name.toLowerCase()}` : `Looks like ${name.toLowerCase()}`);

// Whether a photo given this mark leaves a list of the smart tag's `view`: a suggestion goes once marked.
export const leaves = (view: SmartView, mark: SmartMark): boolean => (view === "suggested" ? mark !== null : mark !== view);
