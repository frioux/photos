// The timeline's filters live in the URL (`/?from=2019-01-01&to=2019-12-31&prefix=/trips&photo=12`), so a search can be
// bookmarked and the back button closes the lightbox. Dates are inclusive days here; the API's `to` is exclusive.
export interface Filters {
  from: string;
  to: string;
  prefix: string;
}

const DAY = /^\d{4}-\d\d-\d\d$/;

export function parseSearch(search: string): { filters: Filters; photo: number | null } {
  const q = new URLSearchParams(search);
  const day = (k: string) => (DAY.test(q.get(k) ?? "") ? q.get(k)! : "");
  const photo = Number(q.get("photo"));
  return {
    filters: { from: day("from"), to: day("to"), prefix: q.get("prefix") ?? "" },
    photo: Number.isInteger(photo) && photo > 0 ? photo : null,
  };
}

export function timelineUrl(f: Filters, photo: number | null = null): string {
  const q = new URLSearchParams();
  if (f.from) q.set("from", f.from);
  if (f.to) q.set("to", f.to);
  if (f.prefix) q.set("prefix", f.prefix);
  if (photo !== null) q.set("photo", String(photo));
  const s = q.toString();
  return s ? `/?${s}` : "/";
}

// The day after `day` (YYYY-MM-DD), in UTC.
export function nextDay(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

// The query string for /api/photos (without the cursor).
export function apiQuery(f: Filters): string {
  const q = new URLSearchParams({ limit: "200" });
  if (f.from) q.set("from", f.from);
  if (f.to) q.set("to", nextDay(f.to));
  if (f.prefix) q.set("prefix", f.prefix);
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

export const hasFilters = (f: Filters) => !!(f.from || f.to || f.prefix);
