import type { PeopleResponse, PersonSummary } from "../shared/types";
import { api } from "./api";

export const faceUrl = (id: number) => `/face/${id}`;
export const thumbUrl = (p: { dropboxId: string; thumbVersion: string }, size: "sm" | "lg" | "preview") => `/thumb/${p.dropboxId}/${p.thumbVersion}/${size}`;
export const personLabel = (p: { name: string | null }) => p.name ?? "Unnamed";

// Everyone, hidden included (a chip in the URL may be a hidden person) and people seen only in excluded photos, so every
// picker offers all of them; kept until something changes them.
let cached: Promise<PeopleResponse> | null = null;

export function loadPeople(fresh = false): Promise<PeopleResponse> {
  if (!cached || fresh) {
    cached = api<PeopleResponse>("GET", "/api/people?hidden=1&excluded=1");
    cached.catch(() => (cached = null));
  }
  return cached;
}

export const forgetPeople = () => {
  cached = null;
};

export type { PersonSummary };
