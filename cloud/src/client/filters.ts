// The timeline's filters live in the URL (`/?q=beach&from=2019-01-01&to=2019-12-31&prefix=/trips&people=3,5&mode=any&photo=12`), so a search can be
// bookmarked and the back button closes the lightbox. Dates are inclusive days here; the API's `to` is exclusive.
export interface Filters {
  from: string;
  to: string;
  prefix: string;
  // Person ids; `mode` says whether a photo needs all of them or any.
  people: number[];
  mode: "all" | "any";
  // Words to find in a photo's caption, tags, folders and file name (the last may be a prefix).
  q: string;
  // Newest first by the best date ("taken"), by the date added to Dropbox, or by one source of the date (see SORTS).
  sort: string;
}

// What the screens call each source of a photo's date (the API's `taken_source` names).
export const DATE_LABELS: Record<string, string> = {
  media_info: "Dropbox media info", exif_original: "EXIF original", exif_digitized: "EXIF digitized", exif_modified: "EXIF modified",
  gps: "GPS time", filename: "File name", client_modified: "File modified", modified: "Added to Dropbox",
};

// The dates a timeline can be sorted (and bounded) by: the API's `sort` values, "taken" being the default.
export const SORTS: [string, string][] = [
  ["taken", "Best date"], ["added", DATE_LABELS.modified],
  ...["media_info", "exif_original", "exif_digitized", "exif_modified", "gps", "filename", "client_modified"].map((k): [string, string] => [k, DATE_LABELS[k]]),
];

const DAY = /^\d{4}-\d\d-\d\d$/;
// A real calendar day: 2019-13-01 and 2019-02-31 are not.
const realDay = (s: string) => {
  const d = new Date(`${s}T00:00:00Z`);
  return DAY.test(s) && !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};

export function parseSearch(search: string): { filters: Filters; photo: number | null } {
  const q = new URLSearchParams(search);
  const day = (k: string) => (realDay(q.get(k) ?? "") ? q.get(k)! : "");
  const photo = Number(q.get("photo"));
  return {
    filters: {
      from: day("from"), to: day("to"), prefix: q.get("prefix") ?? "",
      people: /^\d+(,\d+)*$/.test(q.get("people") ?? "") ? [...new Set(q.get("people")!.split(",").map(Number))].slice(0, 10) : [],
      mode: q.get("mode") === "any" ? "any" : "all",
      q: (q.get("q") ?? "").slice(0, 200),
      sort: SORTS.some(([k]) => k === q.get("sort")) ? q.get("sort")! : "taken",
    },
    photo: Number.isInteger(photo) && photo > 0 ? photo : null,
  };
}

export function timelineUrl(f: Filters, photo: number | null = null): string {
  const q = new URLSearchParams();
  if (f.from) q.set("from", f.from);
  if (f.to) q.set("to", f.to);
  if (f.prefix) q.set("prefix", f.prefix);
  if (f.people.length) q.set("people", f.people.join(","));
  if (f.people.length > 1 && f.mode === "any") q.set("mode", "any");
  if (f.q.trim()) q.set("q", f.q.trim());
  if (f.sort !== "taken") q.set("sort", f.sort);
  if (photo !== null) q.set("photo", String(photo));
  const s = q.toString();
  return s ? `/?${s}` : "/";
}

// The day after `day` (YYYY-MM-DD), in UTC.
export function nextDay(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return day;
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

// The query string for /api/photos (without the cursor).
export function apiQuery(f: Filters): string {
  const q = new URLSearchParams({ limit: "200" });
  if (f.from) q.set("from", f.from);
  if (f.to) q.set("to", nextDay(f.to));
  if (f.prefix) q.set("prefix", f.prefix);
  if (f.people.length) q.set("people", f.people.join(","));
  if (f.people.length > 1) q.set("mode", f.mode);
  if (f.q.trim()) q.set("q", f.q.trim());
  if (f.sort !== "taken") q.set("sort", f.sort);
  return q.toString();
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

// The filter panel's: the search box is its own control and is not one of them.
export const hasFilters = (f: Filters) => !!(f.from || f.to || f.prefix || f.people.length);
export const noFilters: Filters = { from: "", to: "", prefix: "", people: [], mode: "all", q: "", sort: "taken" };
