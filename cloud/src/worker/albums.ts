import { MAX_PREFIXES, MAX_TAGS } from "../shared/types";
import type { Box, SmartView } from "../shared/types";
import type { PhotoFilter } from "./library";

// The longest album name and description.
export const NAME_MAX = 100;
export const DESCRIPTION_MAX = 2000;

// An album is a name and a stored filter: the query parameters the lists take (see filterConditions), canonical (see
// canonicalFilter), `to` exclusive as the API takes it (the client converts to and from the inclusive day it shows).
// A simple album is the one whose filter is exactly its own hidden tag, which its photos carry; any other is live. Either
// takes hand changes: a photo with the hidden tag `album_<id>` is in it, one with `suppress_<id>` is not.
export const ALBUM_SCHEMA = `
  CREATE TABLE IF NOT EXISTS albums (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    description TEXT,
    filter TEXT NOT NULL,
    cover_photo_id INTEGER,
    created_at INTEGER NOT NULL,
    created_by TEXT
  );
`;

export const albumTag = (id: number) => `album_${id}`;
export const suppressTag = (id: number) => `suppress_${id}`;
export const simpleFilter = (id: number) => `tag=${albumTag(id)}`;

// `people=3,5`: person ids separated by commas.
function peopleParam(value: string | null): number[] {
  if (!value) return [];
  if (!/^\d+(,\d+)*$/.test(value)) throw new Error("invalid people: person ids separated by commas");
  return value.split(",").map(Number);
}

// `box=west,south,east,north` in decimal degrees; the Library checks the ranges.
function boxParam(value: string | null): Box | null {
  if (value === null) return null;
  const parts = value.split(",");
  if (parts.length !== 4 || !parts.every((p) => /^-?\d{1,3}(\.\d{1,15})?$/.test(p))) throw new Error("invalid box: west,south,east,north in degrees");
  return parts.map(Number) as Box;
}

// `smart=<id>:<view>` (the id alone meaning yes), repeating.
function smartParams(values: string[]): { id: number; view: SmartView }[] {
  return [...new Set(values)].slice(0, MAX_TAGS).map((s) => {
    const m = /^([1-9]\d{0,14})(?::(yes|no|suggested|likely))?$/.exec(s);
    if (!m) throw new Error("invalid smart: a smart tag id, with :yes, :no, :suggested or :likely");
    return { id: Number(m[1]), view: (m[2] ?? "yes") as SmartView };
  });
}

// The conditions that the lists and an album's stored filter share, from query parameters. `prefix` may name up to eight
// folders, `tag` up to ten tags (exact, and a photo needs every one) and `smart` up to ten smart tags' views (likewise).
export function filterConditions(q: URLSearchParams): PhotoFilter {
  return {
    prefixes: q.getAll("prefix").filter(Boolean).slice(0, MAX_PREFIXES), from: q.get("from") || null, to: q.get("to") || null,
    people: peopleParam(q.get("people")), mode: q.get("mode"), q: q.get("q")?.trim() || null, in: q.get("in"),
    excluded: q.get("excluded") === "1", box: boxParam(q.get("box")),
    tags: [...new Set(q.getAll("tag").filter(Boolean))].slice(0, MAX_TAGS),
    smart: smartParams(q.getAll("smart")),
  };
}

// The stored form of a filter: only the conditions, written in a fixed order with the sets sorted and the defaults left
// out, so that the same filter is always the same text. Sort, paging, `person`, `faces` and `photo` are not part of a
// filter and are dropped; `album` is refused, which is what keeps albums from containing each other.
export function canonicalFilter(text: string): string {
  const q = new URLSearchParams(text);
  if (q.has("album")) throw new Error("invalid filter: an album's filter cannot name an album");
  const f = filterConditions(q);
  const out = new URLSearchParams();
  if (f.from) out.set("from", f.from);
  if (f.to) out.set("to", f.to);
  for (const p of [...new Set(f.prefixes)].sort()) out.append("prefix", p);
  const people = [...new Set(f.people)].sort((a, b) => a - b);
  if (people.length) out.set("people", people.join(","));
  if (people.length > 1 && f.mode === "any") out.set("mode", "any");
  if (f.q) {
    out.set("q", f.q);
    if (f.in) out.set("in", f.in);
  }
  if (f.box) out.set("box", f.box.join(","));
  if (f.excluded) out.set("excluded", "1");
  for (const t of [...new Set(f.tags)].sort()) out.append("tag", t);
  const smart = [...(f.smart ?? [])].sort((a, b) => a.id - b.id || a.view.localeCompare(b.view));
  for (const v of new Set(smart.map((s) => `${s.id}:${s.view}`))) out.append("smart", v);
  const s = out.toString();
  if (!s) throw new Error("invalid filter: it keeps every photo");
  return s;
}
