import { describe, expect, it } from "vitest";
import { exifCapture } from "../src/worker/exif";
import { jpegWithExif } from "./helpers";

describe("exifCapture", () => {
  for (const little of [true, false]) {
    const order = little ? "little-endian" : "big-endian";
    it(`reads DateTimeOriginal, ${order}`, () => {
      expect(exifCapture(jpegWithExif({ little, original: "2019:07:04 12:34:56", time0: "2020:01:01 00:00:00" }))).toBe("2019-07-04T12:34:56Z");
    });
    it(`falls back to DateTimeDigitized, then to the first IFD's DateTime, ${order}`, () => {
      expect(exifCapture(jpegWithExif({ little, digitized: "2018:03:02 01:02:03", time0: "2020:01:01 00:00:00" }))).toBe("2018-03-02T01:02:03Z");
      expect(exifCapture(jpegWithExif({ little, time0: "2017:05:06 07:08:09" }))).toBe("2017-05-06T07:08:09Z");
    });
  }

  it("skips a time that is not valid and takes the next tag", () => {
    expect(exifCapture(jpegWithExif({ original: "0000:00:00 00:00:00", digitized: "2018:03:02 01:02:03" }))).toBe("2018-03-02T01:02:03Z");
    expect(exifCapture(jpegWithExif({ original: "2019:02:30 10:00:00", time0: "2019:02:03 10:00:00" }))).toBe("2019-02-03T10:00:00Z");
    expect(exifCapture(jpegWithExif({ original: "2099:01:01 10:00:00" }))).toBeNull();
    expect(exifCapture(jpegWithExif({ original: "not a date at all!!" }))).toBeNull();
  });

  it("is null without EXIF, and for anything that is not a JPEG", () => {
    expect(exifCapture(new Uint8Array())).toBeNull();
    expect(exifCapture(new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0, 2]))).toBeNull();
    expect(exifCapture(new TextEncoder().encode("GIF89a, not a jpeg at all"))).toBeNull();
    expect(exifCapture(jpegWithExif({}))).toBeNull();
  });

  it("never throws on truncated or damaged bytes", () => {
    const good = jpegWithExif({ original: "2019:07:04 12:34:56", time0: "2020:01:01 00:00:00" });
    for (let n = 0; n < good.length; n++) expect(() => exifCapture(good.subarray(0, n))).not.toThrow();
    // Cut inside the value area: the time is gone, the answer is null (or the earlier tag), never an error.
    expect(exifCapture(good.subarray(0, good.length - 30))).not.toBe("2019-07-04T12:34:56Z");
    // Random damage, offsets pointing far outside the data, a huge count, a segment longer than the file.
    for (let i = 0; i < 2000; i++) {
      const bad = good.slice();
      for (let k = 0; k < 4; k++) bad[Math.floor(Math.random() * bad.length)] = Math.floor(Math.random() * 256);
      expect(() => exifCapture(bad)).not.toThrow();
    }
    const far = good.slice();
    far.set([0xff, 0xff, 0xff, 0xff], 4 + 6 + 4 + 4); // the IFD0 offset
    expect(exifCapture(far)).toBeNull();
  });
});
