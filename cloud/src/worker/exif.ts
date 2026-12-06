import { wallClock } from "./capture";

// The times in a picture's EXIF, read from the first bytes of the file. The three camera times are the camera's wall
// clock ("2019-07-04T12:34:56Z" without a zone, as the runner's reader); `offset` is the zone the camera says it was in
// ("+02:00"), kept so true UTC can be worked out later; `gps` is the GPS fix's time, true UTC. Any of them may be null.
export interface ExifDates {
  original: string | null;
  digitized: string | null;
  modified: string | null;
  offset: string | null;
  gps: string | null;
}
// What more of the file the reader wants before it can say: `need` is [offset, length] in the file. Bytes fetched for
// it come back as `more`.
export type ExifRead = ExifDates | { need: [number, number] } | null;
export interface Chunk { at: number; bytes: Uint8Array }

// A speculative read when a box's header is not within the bytes at hand.
const WINDOW = 64 * 1024;
const MAX_BOXES = 64;

class Need {
  constructor(readonly at: number, readonly length: number) {}
}

// The dates in the EXIF of a file whose bytes (the first of it, or the first and more) are at hand: a JPEG's APP1, a bare
// TIFF (also what most RAW files are), a PNG's eXIf chunk or a HEIC/HEIF/AVIF's Exif item. Every offset is checked
// against the bytes at hand (the file is cut short), and malformed input is just null.
export function exifDates(head: Uint8Array, more: Chunk[] = []): ExifRead {
  try {
    const tiff = head[0] === 0xff && head[1] === 0xd8 ? jpegTiff(head)
      : isTiff(head) ? head
      : head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47 ? pngTiff(head)
      : ascii(head, 4, 4) === "ftyp" ? isoTiff([{ at: 0, bytes: head }, ...more])
      : null;
    const found = tiff && tiffDates(tiff);
    return found && Object.values(found).some((v) => v !== null) ? found : null;
  } catch (e) {
    return e instanceof Need ? { need: [e.at, e.length] } : null;
  }
}

const isTiff = (b: Uint8Array) => b.length >= 8 && ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a && b[3] === 0) || (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0 && b[3] === 0x2a));
const ascii = (b: Uint8Array, at: number, n: number) => (at >= 0 && at + n <= b.length ? String.fromCharCode(...b.subarray(at, at + n)) : "");

// The TIFF structure of the first APP1 "Exif\0\0" segment, cut at the end of the bytes if they stop first.
function jpegTiff(b: Uint8Array): Uint8Array | null {
  let at = 2;
  while (at + 4 <= b.length) {
    if (b[at] !== 0xff) return null;
    const marker = b[at + 1];
    if (marker === 0xff) {
      at++; // fill byte
      continue;
    }
    if (marker === 0xda || marker === 0xd9) return null; // the image data starts: no EXIF came first
    const size = (b[at + 2] << 8) | b[at + 3];
    if (size < 2) return null;
    const body = b.subarray(at + 4, Math.min(at + 2 + size, b.length));
    if (marker === 0xe1 && body.length > 6 && ascii(body, 0, 6) === "Exif\0\0") return body.subarray(6);
    at += 2 + size;
  }
  return null;
}

// The data of the eXIf chunk, if it is within the bytes. Chunks are length, type, data, CRC.
function pngTiff(b: Uint8Array): Uint8Array | null {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  for (let at = 8; at + 8 <= b.length; ) {
    const size = view.getUint32(at);
    const type = ascii(b, at + 4, 4);
    if (type === "eXIf") return b.subarray(at + 8, Math.min(at + 8 + size, b.length));
    if (type === "IDAT" || type === "IEND") return null;
    at += 12 + size;
  }
  return null;
}

// ---- ISO base media files: HEIC, HEIF, AVIF ----
// The Exif item is found through `meta`: `iinf` says which item has type Exif and `iloc` where its bytes are, in the
// file (construction method 0) or in the `idat` box of meta (1). A part of the file that is not at hand is a Need.
function isoTiff(chunks: Chunk[]): Uint8Array | null {
  // `n` bytes at file offset `at`, all within one chunk. A file that ended is not a Need, but the reader cannot know
  // that: the caller stops asking.
  const get = (at: number, n: number): Uint8Array => {
    for (const c of chunks) if (at >= c.at && at + n <= c.at + c.bytes.length) return c.bytes.subarray(at - c.at, at - c.at + n);
    throw new Need(at, n);
  };
  const num = (b: Uint8Array, at: number, n: number): number => {
    if (at < 0 || at + n > b.length) throw new RangeError("past the box");
    let v = 0;
    for (let i = 0; i < n; i++) v = v * 256 + b[at + i];
    return v;
  };
  // The box at `at` inside `b`: its type and the bounds of its payload.
  const box = (b: Uint8Array, at: number) => {
    const h = b.subarray(at, at + 16);
    if (h.length < 8) return null;
    let size = num(h, 0, 4);
    let head = 8;
    if (size === 1) (size = num(h, 8, 8), head = 16);
    else if (size === 0) size = b.length - at;
    return size < head || at + size > b.length ? null : { type: ascii(h, 4, 4), start: at + head, end: at + size };
  };
  // A top-level header may be past the bytes at hand: ask for a window, as the box's size is not known.
  const headerAt = (at: number): Uint8Array => {
    for (const c of chunks) if (at >= c.at && at + 8 <= c.at + c.bytes.length) return c.bytes.subarray(at - c.at, Math.min(at - c.at + 16, c.bytes.length));
    throw new Need(at, WINDOW);
  };

  let metaBox = null as { start: number; end: number } | null;
  for (let at = 0, i = 0; !metaBox && i < MAX_BOXES; i++) {
    const h = headerAt(at);
    const size = h.length >= 16 && num(h, 0, 4) === 1 ? num(h, 8, 8) : num(h, 0, 4);
    const head = num(h, 0, 4) === 1 ? 16 : 8;
    if (ascii(h, 4, 4) === "meta") {
      if (size < head + 4) return null;
      metaBox = { start: at + head, end: at + size };
    } else if (size < head) {
      return null; // size 0 (to the end) before meta, or nonsense
    } else at += size;
  }
  if (!metaBox) return null;
  const m = get(metaBox.start, metaBox.end - metaBox.start); // the whole of meta, or a Need for it
  const base = metaBox.start;

  // meta's children, after its version and flags.
  let items: Map<number, string> | null = null;
  let iloc: Uint8Array | null = null;
  let idat: { start: number; end: number } | null = null;
  for (let at = 4; at < m.length; ) {
    const c = box(m, at);
    if (!c) break;
    if (c.type === "iinf") items = infoTypes(m.subarray(c.start, c.end), num);
    else if (c.type === "iloc") iloc = m.subarray(c.start, c.end);
    else if (c.type === "idat") idat = { start: c.start, end: c.end };
    at = c.end;
  }
  const id = items ? [...items].find(([, type]) => type === "Exif")?.[0] : undefined;
  if (id === undefined || !iloc) return null;
  const loc = itemLocation(iloc, id, num);
  if (!loc || loc.length < 4) return null;
  let at: number;
  if (loc.method === 0) at = loc.offset;
  else if (loc.method === 1 && idat) at = base + idat.start + loc.offset;
  else return null;
  const item = get(at, loc.length);
  const skip = 4 + num(item, 0, 4); // exif_tiff_header_offset, then that many bytes ("Exif\0\0")
  return skip < item.length ? item.subarray(skip) : null;
}

type Num = (b: Uint8Array, at: number, n: number) => number;

// item_ID to item_type of the `infe` entries in an `iinf` box (versions 2 and 3, which have types).
function infoTypes(b: Uint8Array, num: Num): Map<number, string> {
  const out = new Map<number, string>();
  const count = num(b, 0, 1) === 0 ? num(b, 4, 2) : num(b, 4, 4);
  let at = num(b, 0, 1) === 0 ? 6 : 8;
  for (let i = 0; i < count && at + 8 <= b.length; i++) {
    const size = num(b, at, 4);
    if (size < 12 || at + size > b.length) break;
    const version = b[at + 8];
    const body = at + 12; // after the header and the entry's version and flags
    if (ascii(b, at + 4, 4) === "infe" && version >= 2) {
      const wide = version === 3;
      const id = num(b, body, wide ? 4 : 2);
      out.set(id, ascii(b, body + (wide ? 4 : 2) + 2, 4));
    }
    at += size;
  }
  return out;
}

// Where an item is: the construction method and the first extent's offset (base and extent offset added) and length.
function itemLocation(b: Uint8Array, id: number, num: Num): { method: number; offset: number; length: number } | null {
  const version = num(b, 0, 1);
  if (version > 2) return null;
  const offsetSize = b[4] >> 4, lengthSize = b[4] & 15, baseSize = b[5] >> 4, indexSize = version === 0 ? 0 : b[5] & 15;
  if ([offsetSize, lengthSize, baseSize, indexSize].some((n) => n !== 0 && n !== 4 && n !== 8)) return null;
  const wide = version === 2;
  let at = wide ? 10 : 8;
  const count = num(b, 6, wide ? 4 : 2);
  for (let i = 0; i < count; i++) {
    const item = num(b, at, wide ? 4 : 2);
    at += wide ? 4 : 2;
    const method = version === 0 ? 0 : num(b, at, 2) & 15;
    at += version === 0 ? 2 : 4; // (the reserved bits and method,) the data reference index
    const base = num(b, at, baseSize);
    const extents = num(b, at + baseSize, 2);
    at += baseSize + 2;
    let first: { offset: number; length: number } | null = null;
    for (let e = 0; e < extents; e++) {
      at += indexSize;
      first ??= { offset: num(b, at, offsetSize), length: num(b, at + offsetSize, lengthSize) };
      at += offsetSize + lengthSize;
    }
    if (item === id) return extents === 1 && first ? { method, offset: base + first.offset, length: first.length } : null;
  }
  return null;
}

// ---- TIFF ----
type Entry = { type: number; count: number; at: number };
const TYPE_SIZE: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };

function tiffDates(t: Uint8Array): ExifDates | null {
  const little = t[0] === 0x49 && t[1] === 0x49;
  if (!little && !(t[0] === 0x4d && t[1] === 0x4d)) return null;
  const view = new DataView(t.buffer, t.byteOffset, t.byteLength);
  const u16 = (o: number) => (o >= 0 && o + 2 <= t.length ? view.getUint16(o, little) : null);
  const u32 = (o: number) => (o >= 0 && o + 4 <= t.length ? view.getUint32(o, little) : null);
  if (u16(2) !== 42) return null;

  // The entries of the IFD at `off`: tag to where its value is, for those whose value is within the bytes.
  const ifd = (off: number | null): Map<number, Entry> => {
    const out = new Map<number, Entry>();
    const n = off === null ? null : u16(off);
    if (off === null || n === null) return out;
    for (let i = 0; i < n; i++) {
      const e = off + 2 + i * 12;
      const tag = u16(e), type = u16(e + 2), count = u32(e + 4);
      if (tag === null || type === null || count === null) break;
      const size = (TYPE_SIZE[type] ?? 1) * count;
      const at = size > 4 ? u32(e + 8) : e + 8;
      if (at !== null && at + size <= t.length) out.set(tag, { type, count, at });
    }
    return out;
  };
  const pointer = (e: Entry | undefined) => (e && e.type === 4 ? u32(e.at) : null);
  const string = (e: Entry | undefined, n: number, pattern: RegExp): string | null => {
    if (!e || e.type !== 2 || e.count < n) return null;
    const s = ascii(t, e.at, n);
    return pattern.test(s) ? s : null;
  };
  // "YYYY:MM:DD HH:MM:SS", as the camera's wall clock.
  const time = (e: Entry | undefined): string | null => {
    const s = string(e, 19, /^\d{4}:\d\d:\d\d \d\d:\d\d:\d\d$/);
    return s && wallClock(`${s.slice(0, 10).replaceAll(":", "-")}T${s.slice(11)}`);
  };
  const zone = (e: Entry | undefined) => string(e, 6, /^[+-]\d\d:\d\d$/);

  const first = ifd(u32(4));
  const exif = ifd(pointer(first.get(0x8769)));
  const gps = ifd(pointer(first.get(0x8825)));
  return {
    original: time(exif.get(0x9003)),
    digitized: time(exif.get(0x9004)),
    modified: time(first.get(0x0132)),
    offset: zone(exif.get(0x9011)) ?? zone(exif.get(0x9012)) ?? zone(exif.get(0x9010)),
    gps: gpsTime(gps.get(0x001d), gps.get(0x0007)),
  };

  // GPSDateStamp "YYYY:MM:DD" and GPSTimeStamp, three rationals (hours, minutes, seconds): UTC.
  function gpsTime(date: Entry | undefined, stamp: Entry | undefined): string | null {
    const d = string(date, 10, /^\d{4}:\d\d:\d\d/);
    if (!d || !stamp || stamp.type !== 5 || stamp.count !== 3) return null;
    const part = (i: number) => {
      const num = u32(stamp.at + i * 8), den = u32(stamp.at + i * 8 + 4);
      return num === null || !den ? null : Math.floor(num / den);
    };
    const [h, m, s] = [part(0), part(1), part(2)];
    if (h === null || m === null || s === null) return null;
    const two = (n: number) => String(n).padStart(2, "0");
    return wallClock(`${d.slice(0, 4)}-${d.slice(5, 7)}-${d.slice(8, 10)}T${two(h)}:${two(m)}:${two(s)}`);
  }
}
