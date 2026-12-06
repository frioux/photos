// Capture times: where a photo's date can come from, and how far each source is trusted.
export const DAY = 86_400_000;

// Media info from Dropbox outranks the EXIF the runner reads, which outranks a date in the file name, which outranks
// the upload time. A time from a lower source never replaces one from a higher.
export const SOURCE_RANK: Record<string, number> = { media_info: 3, exif: 2, filename: 1, modified: 0 };
export const rank = (source: unknown): number => (typeof source === "string" ? SOURCE_RANK[source] ?? -1 : -1);

// A stamp as "2019-07-04T12:34:56Z", or null when it is not a plausible capture time. Dropbox gives
// time_taken as an ISO timestamp with a Z; cameras store local time without a zone, so it is the wall-clock
// time of the shot, not necessarily true UTC. The same goes for times read from file names.
export function plausible(t: number): string | null {
  if (!Number.isFinite(t) || t < Date.UTC(1990, 0, 1) || t > Date.now() + DAY) return null;
  return new Date(t).toISOString().replace(".000Z", "Z");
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

