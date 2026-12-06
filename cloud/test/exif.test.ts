import { describe, expect, it } from "vitest";
import { type Chunk, exifDates } from "../src/worker/exif";
import { HEIC_EXIF_AT, HEIC_EXIF_LENGTH, heicHead } from "./heic-fixture";
import { jpegWithExif, tiffWithExif } from "./helpers";

const NONE = { original: null, digitized: null, modified: null, offset: null, gps: null };
const big = (n: number, size: 4 | 8 = 4) => Array.from({ length: size }, (_, i) => Math.floor(n / 256 ** (size - 1 - i)) & 255);
const fourcc = (s: string) => [...new TextEncoder().encode(s)];
const box = (type: string, ...body: number[][]) => {
  const payload = body.flat();
  return [...big(payload.length + 8), ...fourcc(type), ...payload];
};

describe("exifDates", () => {
  for (const little of [true, false]) {
    const order = little ? "little-endian" : "big-endian";
    it(`reads every date, the zone and the GPS time of a JPEG, ${order}`, () => {
      const jpeg = jpegWithExif({
        little, original: "2019:07:04 12:34:56", digitized: "2018:03:02 01:02:03", time0: "2020:01:01 00:00:00",
        zoneOriginal: "+02:00", gpsDate: "2019:07:04", gpsTime: [10, 34, 55],
      });
      expect(exifDates(jpeg)).toEqual({
        original: "2019-07-04T12:34:56Z", digitized: "2018-03-02T01:02:03Z", modified: "2020-01-01T00:00:00Z", offset: "+02:00", gps: "2019-07-04T10:34:55Z",
      });
    });
    it(`keeps the times apart when only some exist, ${order}`, () => {
      expect(exifDates(jpegWithExif({ little, digitized: "2018:03:02 01:02:03" }))).toEqual({ ...NONE, digitized: "2018-03-02T01:02:03Z" });
      expect(exifDates(jpegWithExif({ little, time0: "2017:05:06 07:08:09" }))).toEqual({ ...NONE, modified: "2017-05-06T07:08:09Z" });
    });
  }

  it("takes the zone from OffsetTimeOriginal, else OffsetTimeDigitized, else OffsetTime", () => {
    expect(exifDates(jpegWithExif({ original: "2019:07:04 12:34:56", zone: "+01:00", zoneDigitized: "+02:00", zoneOriginal: "-05:30" }))).toMatchObject({ offset: "-05:30" });
    expect(exifDates(tiffWithExif({ original: "2019:07:04 12:34:56", zone: "+01:00", zoneDigitized: "+02:00" }))).toMatchObject({ offset: "+02:00" });
    expect(exifDates(tiffWithExif({ original: "2019:07:04 12:34:56", zone: "+01:00" }))).toMatchObject({ offset: "+01:00" });
    expect(exifDates(tiffWithExif({ original: "2019:07:04 12:34:56", zone: "CEST" }))).toMatchObject({ offset: null });
  });

  it("skips a time that is not valid", () => {
    expect(exifDates(jpegWithExif({ original: "0000:00:00 00:00:00", digitized: "2018:03:02 01:02:03" }))).toEqual({ ...NONE, digitized: "2018-03-02T01:02:03Z" });
    expect(exifDates(jpegWithExif({ original: "2019:02:30 10:00:00", time0: "2019:02:03 10:00:00" }))).toEqual({ ...NONE, modified: "2019-02-03T10:00:00Z" });
    expect(exifDates(jpegWithExif({ original: "2099:01:01 10:00:00" }))).toBeNull();
    expect(exifDates(jpegWithExif({ original: "not a date at all!!" }))).toBeNull();
    expect(exifDates(jpegWithExif({ gpsDate: "2019:07:04", gpsTime: [25, 0, 0] }))).toBeNull();
    expect(exifDates(jpegWithExif({ gpsDate: "0000:00:00", gpsTime: [1, 2, 3] }))).toBeNull();
  });

  it("reads a bare TIFF (and so most RAW files) and a PNG's eXIf chunk", () => {
    const opts = { original: "2019:07:04 12:34:56", gpsDate: "2019:07:04", gpsTime: [10, 34, 55] as [number, number, number] };
    const expected = { ...NONE, original: "2019-07-04T12:34:56Z", gps: "2019-07-04T10:34:55Z" };
    for (const little of [true, false]) expect(exifDates(tiffWithExif({ ...opts, little }))).toEqual(expected);
    const chunk = (type: string, data: number[]) => [...big(data.length), ...fourcc(type), ...data, 0, 0, 0, 0];
    const png = (...chunks: number[][]) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...chunks.flat()]);
    expect(exifDates(png(chunk("IHDR", Array(13).fill(0)), chunk("eXIf", [...tiffWithExif(opts)]), chunk("IDAT", [1, 2, 3])))).toEqual(expected);
    expect(exifDates(png(chunk("IHDR", Array(13).fill(0)), chunk("IDAT", [1, 2, 3]), chunk("eXIf", [...tiffWithExif(opts)])))).toBeNull();
  });

  it("is null without EXIF, and for anything it does not know", () => {
    expect(exifDates(new Uint8Array())).toBeNull();
    expect(exifDates(new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0, 2]))).toBeNull();
    expect(exifDates(new TextEncoder().encode("GIF89a, not a jpeg at all"))).toBeNull();
    expect(exifDates(jpegWithExif({}))).toBeNull();
  });

  it("reads the Exif item of an iPhone's HEIC", () => {
    expect(exifDates(heicHead())).toEqual({
      original: "2023-09-28T09:44:03Z", digitized: "2023-09-28T09:44:03Z", modified: "2023-09-28T09:44:03Z", offset: "+02:00", gps: null,
    });
  });

  it("says which bytes of a HEIC it still needs, and reads them when they come", () => {
    const head = heicHead();
    // The meta box ends before 5000: with only those bytes, the Exif item is the part that is wanted.
    const first = head.subarray(0, 5000);
    expect(exifDates(first)).toEqual({ need: [HEIC_EXIF_AT, HEIC_EXIF_LENGTH] });
    const more: Chunk[] = [{ at: HEIC_EXIF_AT, bytes: head.subarray(HEIC_EXIF_AT, HEIC_EXIF_AT + HEIC_EXIF_LENGTH) }];
    expect(exifDates(first, more)).toMatchObject({ original: "2023-09-28T09:44:03Z", offset: "+02:00" });
    // Fewer bytes than the meta box: it is the meta box that is wanted (a header is seen, so its whole length).
    const meta = exifDates(head.subarray(0, 100));
    expect(meta).toMatchObject({ need: [expect.any(Number), expect.any(Number)] });
    // Bytes that stop in the middle of the item are not enough.
    expect(exifDates(first, [{ at: HEIC_EXIF_AT, bytes: head.subarray(HEIC_EXIF_AT, HEIC_EXIF_AT + 100) }])).toEqual({ need: [HEIC_EXIF_AT, HEIC_EXIF_LENGTH] });
  });

  it("reads a HEIC whose Exif item is in the idat box, with 64-bit and wide ids", () => {
    const tiff = [...tiffWithExif({ original: "2019:07:04 12:34:56", zoneOriginal: "+09:00" })];
    const item = [...big(6), ...fourcc("Exif"), 0, 0, ...tiff];
    const infe = box("infe", [3, 0, 0, 0], big(7), [0, 0], fourcc("Exif"), [0]);
    const iinf = box("iinf", [1, 0, 0, 0], big(1), infe);
    // version 2: offset_size 4, length_size 4, base_offset_size 0, index_size 0; one item with method 1 (idat), one extent.
    const iloc = box("iloc", [2, 0, 0, 0], [0x44, 0x00], big(1), big(7), [0, 1], [0, 0], [0, 1], big(0), big(item.length));
    const idat = box("idat", item);
    const file = new Uint8Array([...box("ftyp", fourcc("heic"), big(0), fourcc("mif1")), ...box("meta", [0, 0, 0, 0], iinf, iloc, idat)]);
    expect(exifDates(file)).toEqual({ ...NONE, original: "2019-07-04T12:34:56Z", offset: "+09:00" });
    // The same meta box with a 64-bit size.
    const meta = box("meta", [0, 0, 0, 0], iinf, iloc, idat);
    const wide = [...big(1), ...fourcc("meta"), ...big(meta.length + 8, 8), ...meta.slice(8)];
    expect(exifDates(new Uint8Array([...box("ftyp", fourcc("heic"), big(0)), ...wide]))).toMatchObject({ original: "2019-07-04T12:34:56Z" });
  });

  it("never throws on truncated or damaged bytes", () => {
    const good = jpegWithExif({ original: "2019:07:04 12:34:56", time0: "2020:01:01 00:00:00", gpsDate: "2019:07:04", gpsTime: [1, 2, 3] });
    for (let n = 0; n < good.length; n++) expect(() => exifDates(good.subarray(0, n))).not.toThrow();
    // Cut inside the value area (the GPS values are last): they are gone, the rest stays, never an error.
    expect(exifDates(good.subarray(0, good.length - 30))).toMatchObject({ original: "2019-07-04T12:34:56Z", gps: null });
    // Random damage, offsets pointing far outside the data, a huge count, a segment longer than the file.
    for (let i = 0; i < 2000; i++) {
      const bad = good.slice();
      for (let k = 0; k < 4; k++) bad[Math.floor(Math.random() * bad.length)] = Math.floor(Math.random() * 256);
      expect(() => exifDates(bad)).not.toThrow();
    }
    const far = good.slice();
    far.set([0xff, 0xff, 0xff, 0xff], 4 + 6 + 4 + 4); // the IFD0 offset
    expect(exifDates(far)).toBeNull();
    const heic = heicHead();
    for (let n = 0; n < 3000; n += 7) expect(() => exifDates(heic.subarray(0, n))).not.toThrow();
    for (let i = 0; i < 2000; i++) {
      const bad = heic.slice(0, 5000);
      for (let k = 0; k < 6; k++) bad[Math.floor(Math.random() * 1500)] = Math.floor(Math.random() * 256);
      expect(() => exifDates(bad)).not.toThrow();
    }
  });
});
