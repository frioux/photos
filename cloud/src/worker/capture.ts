// Capture times: where a photo's date can come from, and how far each source is trusted.
export const DAY = 86_400_000;

// Every source a photo's date can come from, in the default order of trust: media info from Dropbox, the three EXIF
// times (the camera's wall clock), the GPS fix (true UTC), a date in the file name, the file's modified time on the
// uploading device, then the upload time. All of them are kept per photo; the owner's order (`sync_state`
// "date_order") says which one `taken_at` is. A name here is a `taken_source` and a `sort` value.
export const DATE_SOURCES = ["media_info", "exif_original", "exif_digitized", "exif_modified", "gps", "filename", "client_modified", "modified"] as const;

// The column each source is read from.
export const DATE_COLUMN: Record<string, string> = {
  media_info: "date_media_info", exif_original: "date_exif_original", exif_digitized: "date_exif_digitized", exif_modified: "date_exif_modified",
  gps: "date_gps", filename: "date_filename", client_modified: "client_modified", modified: "server_modified",
};

// What a source holds for a row, as SQL. The file's modified time counts when it is plausible and not after the upload
// (a copied file keeps the original's modified time, a clock that was wrong does not); ISO stamps compare as text.
const VALUE: Record<string, string> = {
  ...DATE_COLUMN,
  client_modified: "CASE WHEN client_modified >= '1990' AND client_modified <= server_modified THEN client_modified END",
};

// The order the owner asked for, made whole: the sources named (known ones, once each), then the rest in the default
// order, so the last of them, the upload time, always has a value. Anything that is not a list of names is an error.
export function completeOrder(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > DATE_SOURCES.length) throw new Error("invalid: order must be a list of date sources");
  const names = value.map(String);
  if (names.some((n) => !(DATE_SOURCES as readonly string[]).includes(n)) || new Set(names).size !== names.length) throw new Error("invalid: unknown or repeated date source");
  return [...names, ...DATE_SOURCES.filter((n) => !names.includes(n))];
}

// What taken_at and taken_source of a row are, as SQL: the first source in `order` that has a value.
export function derived(order: string[]): { at: string; source: string } {
  const values = order.map((n) => VALUE[n]);
  return {
    at: `COALESCE(${values.join(", ")})`,
    source: `CASE ${order.map((n, i) => `WHEN ${values[i]} IS NOT NULL THEN '${n}'`).join(" ")} END`,
  };
}

// The SET clause that makes taken_at and taken_source of a row from its source columns.
export function deriveDate(order: string[]): string {
  const { at, source } = derived(order);
  return `taken_at = ${at}, taken_source = ${source}`;
}

// A stamp as "2019-07-04T12:34:56Z", or null when it is not a plausible capture time. Dropbox gives
// time_taken as an ISO timestamp with a Z; cameras store local time without a zone, so it is the wall-clock
// time of the shot, not necessarily true UTC. The same goes for times read from file names.
export function plausible(t: number): string | null {
  if (!Number.isFinite(t) || t < Date.UTC(1990, 0, 1) || t > Date.now() + DAY) return null;
  return new Date(t).toISOString().replace(".000Z", "Z");
}

// A camera's local time as "2019-07-04T12:34:56" (a space for the T, a fraction and a Z are allowed), as a plausible stamp.
export function wallClock(s: string): string | null {
  if (!/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(\.\d+)?Z?$/.test(s)) return null;
  const stamp = plausible(Date.parse(s.replace(" ", "T").replace(/Z?$/, "Z")));
  // An impossible day (February 30) must not roll over into the next month.
  return stamp && stamp.slice(0, 10) === s.slice(0, 10) && stamp.slice(11, 19) === s.slice(11, 19) ? stamp : null;
}

function fromParts(y: number, mo: number, d: number, h: number, mi: number, sec: number): string | null {
  const t = Date.UTC(y, mo - 1, d, h, mi, sec);
  const check = new Date(t);
  if (h > 23 || mi > 59 || sec > 59 || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return null;
  return plausible(t);
}

// "2019-07-04 12.34.56.jpg" (Dropbox Camera Uploads), "Screenshot 2019-07-04 at 1.34.56 PM.png", "IMG_20190704_123456.jpg",
// "PXL_20190704_123456789.jpg", "20190704_123456.jpg". A date alone is taken as midnight.
const NAME_DATES: RegExp[] = [
  /(?<!\d)((?:19|20)\d\d)-(\d\d)-(\d\d)(?:[ _T]+(?:at[ _]+)?(\d{1,2})[.:-](\d\d)[.:-](\d\d)(?:\s*([AP])M)?)?(?!\d)/i,
  /(?<!\d)((?:19|20)\d\d)(\d\d)(\d\d)[_-]?(\d\d)(\d\d)(\d\d)\d{0,3}(?!\d)/,
];

export function dateFromName(path: string): string | null {
  const name = path.slice(path.lastIndexOf("/") + 1);
  for (const re of NAME_DATES) {
    const m = re.exec(name);
    if (!m) continue;
    let hour = Number(m[4] ?? 0);
    const meridiem = m[7]?.toUpperCase();
    if (meridiem) hour = (hour % 12) + (meridiem === "P" ? 12 : 0);
    const stamp = fromParts(Number(m[1]), Number(m[2]), Number(m[3]), hour, Number(m[5] ?? 0), Number(m[6] ?? 0));
    if (stamp) return stamp;
  }
  return null;
}

