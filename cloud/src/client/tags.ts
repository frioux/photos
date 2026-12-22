import { useEffect } from "preact/hooks";
import type { SmartMark, SmartTag, SmartTagsResponse } from "../shared/types";
import { api, errorMessage } from "./api";
import { createStore, useStore } from "./store";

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

// Counts the answers given, so that a list of a smart tag's photos kept from before one is not shown again.
let answers = 0;
export const answerCount = () => answers;

// Marks photos for a smart tag as yes or no, or takes the mark off. The smart tags' counts are read again.
export async function markSmart(ids: number[], id: number, mark: SmartMark) {
  const r = await inChunks(ids, `/api/smart/${id}/marks`, { mark });
  if (r.done.length) {
    answers++;
    void refreshSmart();
  }
  return r;
}

// The smart tags, one copy for every screen: null until the first answer. A failure keeps what there is.
const smart = createStore<{ list: SmartTag[] | null; error: string }>({ list: null, error: "" });
// How soon a smart tag that is learning is asked about again; training waits this long after the last answer.
const POLL_MS = 30_000;
let watching = 0;
let timer = 0;
let asked = 0;
let inFlight = false;

export async function refreshSmart(): Promise<void> {
  const mine = ++asked;
  inFlight = true;
  try {
    const r = await api<SmartTagsResponse>("GET", "/api/smart");
    // An answer overtaken by a later ask is out of date.
    if (mine !== asked) return;
    smart.set({ list: r.smart, error: "" });
  } catch (e) {
    if (mine !== asked) return;
    smart.set({ list: smart.get().list, error: errorMessage(e) });
  }
  inFlight = false;
  schedule();
}

// Only while a screen shows them, it is on view and something is learning.
function schedule(): void {
  clearTimeout(timer);
  if (!watching || !smart.get().list?.some((t) => t.work)) return;
  timer = window.setTimeout(() => (document.visibilityState === "visible" ? void refreshSmart() : schedule()), POLL_MS);
}

export function useSmart(): { list: SmartTag[] | null; error: string } {
  const value = useStore(smart);
  useEffect(() => {
    watching++;
    if (!inFlight) void refreshSmart();
    const back = () => document.visibilityState === "visible" && !inFlight && void refreshSmart();
    document.addEventListener("visibilitychange", back);
    return () => {
      document.removeEventListener("visibilitychange", back);
      if (!--watching) clearTimeout(timer);
    };
  }, []);
  return value;
}

export const useSmartTags = (): SmartTag[] => useSmart().list ?? [];
