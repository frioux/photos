import { DATE_SOURCES, MAX_PEOPLE, MAX_PREFIXES, MAX_TAGS } from "../shared/types";
import type { Box, DateSource, SmartView } from "../shared/types";

// A browser's filters live in the URL (`/?q=beach&in=tags&tag=dog&from=2019-01-01&to=2019-12-31&prefix=/trips&people=3,5&mode=any&photo=12`), so a
// search can be bookmarked and the back button closes the lightbox. Dates are inclusive days here; the API's `to` is exclusive.
export interface Filters {
  from: string;
  to: string;
  // Folders; a photo in any of them matches (`prefix` repeats in the URL), as with `people` and "any".
  prefixes: string[];
  // Exact tags (`tag` repeats in the URL); a photo needs every one. A hidden tag may be one of them.
  tags: string[];
  // Person ids; `mode` says whether a photo needs all of them or any.
  people: number[];
  mode: "all" | "any";
  // Words to find in a photo's caption, tags, folders and file name (the last may be a prefix).
  q: string;
  // Which text `q` is looked for in: "" is all of it. "name" is for the People screen alone: it filters the people
  // already loaded by name and is never sent to the API.
  in: "" | "caption" | "tags" | "path" | "name";
  // Newest first by the best date ("taken"), by the date added to Dropbox, or by one source of the date (see SORTS).
  sort: string;
  // Also list the photos in folders the owner keeps out of lists and searches (see /api/search-excludes).
  excluded: boolean;
  // Only photos taken inside this box on the map, as `box=west,south,east,north` (west > east crosses the 180th meridian).
  box: Box | null;
  // Only the photos of this album (`album` in the URL), whose stored filter joins these. An album's own screen pins it.
  album: number | null;
  // Oldest first (`order=asc`) instead of newest first; the screen's default is in Defaults.
  oldest: boolean;
  // Smart tags' views (`smart=<id>:<view>` repeats in the URL); a photo needs every one. The filter UI offers "likely"
  // (answered Yes, and suggestions) and "yes"; a smart tag's screen pins one view of its own.
  smart: SmartFilter[];
  // The album whose filter the timeline is being set to (`editing` in the URL, from "Edit filter"); never sent to the API.
  editing: number | null;
}

export interface SmartFilter {
  id: number;
  view: SmartView;
}

// Each smart tag once, the first view it is given.
function smarts(q: URLSearchParams): SmartFilter[] {
  const found = new Map<number, SmartView>();
  for (const s of q.getAll("smart")) {
    const m = /^([1-9]\d{0,14})(?::(yes|no|suggested|likely))?$/.exec(s);
    if (m && !found.has(Number(m[1]))) found.set(Number(m[1]), (m[2] ?? "yes") as SmartView);
  }
  return [...found].slice(0, MAX_TAGS).map(([id, view]) => ({ id, view }));
}

// What the screens call each source of a photo's date (the API's `taken_source` names).
const LABELS: Record<DateSource, string> = {
  media_info: "Dropbox media info", exif_original: "EXIF original", exif_digitized: "EXIF digitized", exif_modified: "EXIF modified",
  gps: "GPS time", filename: "File name", client_modified: "File modified", modified: "Added to Dropbox",
};

export const DATE_LABELS: Record<string, string> = LABELS;

// The dates a timeline can be sorted (and bounded) by: the API's `sort` values, "taken" being the default.
export const SORTS: [string, string][] = [
  ["taken", "Best date"], ["added", LABELS.modified],
  ...DATE_SOURCES.filter((k) => k !== "modified").map((k): [string, string] => [k, LABELS[k]]),
];

// What a screen shows when its URL says nothing: faces or photos, and which text a search covers.
export interface Defaults {
  faces: boolean;
  in: Filters["in"];
  oldest: boolean;
}
export const PHOTOS: Defaults = { faces: false, in: "", oldest: false };
export const PERSON: Defaults = { faces: true, in: "", oldest: false };
export const PEOPLE: Defaults = { faces: false, in: "name", oldest: false };
// An album shows its photos oldest first, as a story is read.
export const ALBUM: Defaults = { faces: false, in: "", oldest: true };

const FIELDS = ["caption", "tags", "path", "name"] as const;

const prefixes = (q: URLSearchParams) => [...new Set(q.getAll("prefix").filter(Boolean))].slice(0, MAX_PREFIXES);
// A tag is at most 80 characters.
const tags = (q: URLSearchParams) => [...new Set(q.getAll("tag").filter((t) => t && t.length <= 80))].slice(0, MAX_TAGS);

// A box is four real coordinates with south not above north; anything else is no box.
const num = (s: string) => (s.trim() === "" ? NaN : Number(s));
function parseBox(s: string | null): Box | null {
  const v = (s ?? "").split(",").map(num);
  if (v.length !== 4 || !v.every(Number.isFinite)) return null;
  const [w, so, e, n] = v;
  return Math.abs(w) <= 180 && Math.abs(e) <= 180 && Math.abs(so) <= 90 && Math.abs(n) <= 90 && so <= n ? [w, so, e, n] : null;
}
// Five decimals is about a metre, and keeps the URL short.
const round5 = (n: number) => String(Math.round(n * 1e5) / 1e5);
const boxParam = (b: Box) => b.map(round5).join(",");

const DAY = /^\d{4}-\d\d-\d\d$/;
// A real calendar day: 2019-13-01 and 2019-02-31 are not.
const realDay = (s: string) => {
  const d = new Date(`${s}T00:00:00Z`);
  return DAY.test(s) && !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};

export function parseSearch(search: string, d: Defaults): { filters: Filters; faces: boolean; photo: number | null } {
  const q = new URLSearchParams(search);
  const day = (k: string) => (realDay(q.get(k) ?? "") ? q.get(k)! : "");
  const photo = Number(q.get("photo"));
  const id = (k: string) => (/^[1-9]\d{0,14}$/.test(q.get(k) ?? "") ? Number(q.get(k)) : null);
  const field = q.get("in");
  return {
    filters: {
      from: day("from"), to: day("to"), prefixes: prefixes(q), tags: tags(q),
      people: /^\d+(,\d+)*$/.test(q.get("people") ?? "") ? [...new Set(q.get("people")!.split(",").map(Number))].slice(0, MAX_PEOPLE) : [],
      mode: q.get("mode") === "any" ? "any" : "all",
      q: (q.get("q") ?? "").slice(0, 200),
      in: field === "all" ? "" : FIELDS.find((k) => k === field) ?? d.in,
      sort: SORTS.some(([k]) => k === q.get("sort")) ? q.get("sort")! : "taken",
      excluded: q.get("excluded") === "1",
      box: parseBox(q.get("box")),
      smart: smarts(q),
      album: id("album"), oldest: q.get("order") === "asc" ? true : q.get("order") === "desc" ? false : d.oldest, editing: id("editing"),
    },
    faces: q.get("faces") === "1" ? true : q.get("faces") === "0" ? false : d.faces,
    photo: Number.isInteger(photo) && photo > 0 ? photo : null,
  };
}

// The URL of a screen at `base`. `faces` and `in` are written only when they differ from the screen's defaults, and
// `in` only with a search to apply it to ("all" for the empty one, which is a choice where the default is a field).
export function browseUrl(base: string, d: Defaults, f: Filters, faces: boolean, photo: number | null = null): string {
  const q = new URLSearchParams();
  if (f.from) q.set("from", f.from);
  if (f.to) q.set("to", f.to);
  for (const p of f.prefixes) q.append("prefix", p);
  for (const t of f.tags) q.append("tag", t);
  if (f.people.length) q.set("people", f.people.join(","));
  if (f.people.length > 1 && f.mode === "any") q.set("mode", "any");
  if (f.q.trim()) {
    q.set("q", f.q.trim());
    if (f.in !== d.in) q.set("in", f.in || "all");
  }
  if (f.sort !== "taken") q.set("sort", f.sort);
  if (f.excluded) q.set("excluded", "1");
  if (f.box) q.set("box", boxParam(f.box));
  if (f.album !== null) q.set("album", String(f.album));
  for (const s of f.smart) q.append("smart", `${s.id}:${s.view}`);
  if (f.oldest !== d.oldest) q.set("order", f.oldest ? "asc" : "desc");
  if (f.editing !== null) q.set("editing", String(f.editing));
  if (faces !== d.faces) q.set("faces", faces ? "1" : "0");
  if (photo !== null) q.set("photo", String(photo));
  const s = q.toString();
  return s ? `${base}?${s}` : base;
}

// The filters with one more tag (all the tags are needed).
export const withTag = (f: Filters, tag: string): Filters => (f.tags.includes(tag) ? f : { ...f, tags: [...f.tags, tag].slice(0, MAX_TAGS) });

// The map screen on the same query. `pinned` is the person a page is of, who becomes a people filter there. A name search
// (People screen) is not a text search, so it is left behind. A box in `f` is where the map opens, fitted to it.
export function mapUrl(f: Filters, pinned?: number): string {
  const g = f.in === "name" ? { ...f, q: "", in: "" as const } : f;
  const people = pinned === undefined || g.people.includes(pinned) ? g.people : [pinned, ...g.people].slice(0, MAX_PEOPLE);
  return browseUrl("/map", PHOTOS, { ...g, people, oldest: false }, false);
}

// The day after `day` (YYYY-MM-DD), in UTC.
export function nextDay(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return day;
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

// The filter as query parameters, for /api/photos, /api/faces and /api/people. `person` pins one person. A name
// search is not the API's to do, so `q` is left out then.
export function filterQuery(f: Filters, person?: number): string {
  const q = new URLSearchParams();
  if (f.from) q.set("from", f.from);
  if (f.to) q.set("to", nextDay(f.to));
  for (const p of f.prefixes) q.append("prefix", p);
  for (const t of f.tags) q.append("tag", t);
  if (f.people.length) q.set("people", f.people.join(","));
  if (f.people.length > 1) q.set("mode", f.mode);
  if (f.q.trim() && f.in !== "name") {
    q.set("q", f.q.trim());
    if (f.in) q.set("in", f.in);
  }
  if (person !== undefined) q.set("person", String(person));
  if (f.sort !== "taken") q.set("sort", f.sort);
  if (f.excluded) q.set("excluded", "1");
  if (f.box) q.set("box", boxParam(f.box));
  if (f.album !== null) q.set("album", String(f.album));
  for (const s of f.smart) q.append("smart", `${s.id}:${s.view}`);
  if (f.oldest) q.set("order", "asc");
  return q.toString();
}

// The filter an album stores: only the conditions, in the API's terms (so `to` is the day after, as the API takes it).
// Sort, order, the album and the rest are not part of one (a stored `from` and `to` bound the best date).
export const storedFilter = (f: Filters): string => filterQuery({ ...f, sort: "taken", oldest: false, album: null });

// The filters of a stored filter, for the timeline to edit it: the inverse of storedFilter (`to` is back to the last day).
export function filtersOf(stored: string): Filters {
  const { filters } = parseSearch(`?${stored}`, PHOTOS);
  const to = new URLSearchParams(stored).get("to") ?? "";
  return { ...filters, to: realDay(to) ? previousDay(to) : "" };
}

// The query string for /api/photos and /api/faces (without the cursor).
export function apiQuery(f: Filters, person?: number, limit = 200): string {
  const rest = filterQuery(f, person);
  return `limit=${limit}${rest && `&${rest}`}`;
}

// Whether changing who a photo's faces are, or its tags, can change what a list with this filter holds. An album may
// rest on either.
export const restsOnPeopleOrTags = (f: Filters): boolean =>
  f.people.length > 0 || f.tags.length > 0 || f.album !== null || (!!f.q.trim() && (f.in === "" || f.in === "tags"));

// The day before `day` (YYYY-MM-DD), in UTC.
function previousDay(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

const pad = (n: number) => String(n).padStart(2, "0");

// The first and last day of a year, or of one month in it (1 to 12).
export function span(year: number, month: number | null): { from: string; to: string } {
  if (month === null) return { from: `${year}-01-01`, to: `${year}-12-31` };
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { from: `${year}-${pad(month)}-01`, to: `${year}-${pad(month)}-${pad(last)}` };
}

// Which year (and month) a from/to pair is exactly, so the shortcuts can show it.
export function shortcut(f: Filters): { year: number | null; month: number | null } {
  const y = /^(\d{4})-(\d\d)-01$/.exec(f.from);
  if (!y) return { year: null, month: null };
  const year = Number(y[1]);
  if (f.from === span(year, null).from && f.to === span(year, null).to) return { year, month: null };
  const month = Number(y[2]);
  if (f.to === span(year, month).to && f.from === span(year, month).from) return { year, month };
  return { year: null, month: null };
}

// The chips row's: the search box is its own control and is not one of them.
export const hasFilters = (f: Filters) => !!(f.from || f.to || f.prefixes.length || f.tags.length || f.people.length || f.excluded || f.box || f.album !== null || f.smart.length);
export const noFilters: Filters = { from: "", to: "", prefixes: [], tags: [], people: [], mode: "all", q: "", in: "", sort: "taken", excluded: false, box: null, album: null, smart: [], oldest: false, editing: null };
