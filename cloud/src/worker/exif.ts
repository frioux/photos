import { wallClock } from "./capture";

// The capture time in the EXIF of the first bytes of a JPEG, as "2019-07-04T12:34:56" (the camera's wall clock), or
// null. Order as the runner's reader: DateTimeOriginal, DateTimeDigitized, then DateTime of the first IFD.
// Every offset is checked against the bytes at hand (the file is cut short), and malformed input is just null.
export function exifCapture(jpeg: Uint8Array): string | null {
  try {
    const tiff = tiffOf(jpeg);
    return tiff && captureTime(tiff);
  } catch {
    return null;
  }
}

// The TIFF structure of the first APP1 "Exif\0\0" segment, cut at the end of the bytes if they stop first.
function tiffOf(b: Uint8Array): Uint8Array | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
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
    if (marker === 0xe1 && body.length > 6 && String.fromCharCode(...body.subarray(0, 6)) === "Exif\0\0") return body.subarray(6);
    at += 2 + size;
  }
  return null;
}

function captureTime(t: Uint8Array): string | null {
  const little = t[0] === 0x49 && t[1] === 0x49;
  if (!little && !(t[0] === 0x4d && t[1] === 0x4d)) return null;
  const view = new DataView(t.buffer, t.byteOffset, t.byteLength);
  const u16 = (o: number) => (o >= 0 && o + 2 <= t.length ? view.getUint16(o, little) : null);
  const u32 = (o: number) => (o >= 0 && o + 4 <= t.length ? view.getUint32(o, little) : null);
  if (u16(2) !== 42) return null;

  // The entries of the IFD at `off`: tag to the offset of its value, for the ASCII entries and the long ones.
  const ifd = (off: number | null): Map<number, { type: number; count: number; at: number }> => {
    const out = new Map<number, { type: number; count: number; at: number }>();
    const n = off === null ? null : u16(off);
    if (off === null || n === null) return out;
    for (let i = 0; i < n; i++) {
      const e = off + 2 + i * 12;
      const tag = u16(e), type = u16(e + 2), count = u32(e + 4);
      if (tag === null || type === null || count === null) break;
      const at = type === 2 && count > 4 ? u32(e + 8) : e + 8;
      if (at !== null) out.set(tag, { type, count, at });
    }
    return out;
  };
  const text = (e: { type: number; count: number; at: number } | undefined): string | null => {
    if (!e || e.type !== 2 || e.count < 19 || e.at + e.count > t.length) return null;
    const s = String.fromCharCode(...t.subarray(e.at, e.at + 19)); // "YYYY:MM:DD HH:MM:SS"
    return /^\d{4}:\d\d:\d\d \d\d:\d\d:\d\d$/.test(s) ? wallClock(`${s.slice(0, 10).replaceAll(":", "-")}T${s.slice(11)}`) : null;
  };

  const first = ifd(u32(4));
  const pointer = first.get(0x8769);
  const exif = ifd(pointer && pointer.type === 4 ? u32(pointer.at) : null);
  return text(exif.get(0x9003)) ?? text(exif.get(0x9004)) ?? text(first.get(0x0132));
}
