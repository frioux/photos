import type { PeopleResponse, PersonSummary } from "../shared/types";
import { api } from "./api";

export const faceUrl = (id: number) => `/face/${id}`;
export const personLabel = (p: { name: string | null }) => p.name ?? "Unnamed";

// Everyone, hidden included (a chip in the URL may be a hidden person), kept until something changes them.
let cached: Promise<PeopleResponse> | null = null;

export function loadPeople(fresh = false): Promise<PeopleResponse> {
  if (!cached || fresh) {
    cached = api<PeopleResponse>("GET", "/api/people?hidden=1");
    cached.catch(() => (cached = null));
  }
  return cached;
}

export const forgetPeople = () => {
  cached = null;
};

export type { PersonSummary };
