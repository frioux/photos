import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

class FakeImage {
  static all: FakeImage[] = [];
  src = "";
  fetchPriority = "auto";
  onload: () => void = () => {};
  onerror: () => void = () => {};
  constructor() {
    FakeImage.all.push(this);
  }
}

describe("warming pictures", () => {
  let warm: (urls: string[]) => void;
  const urls = (from: number, n: number) => Array.from({ length: n }, (_, i) => `/${from + i}`);
  const started = () => FakeImage.all.map((i) => i.src);

  beforeEach(async () => {
    FakeImage.all = [];
    vi.stubGlobal("Image", FakeImage);
    vi.resetModules();
    ({ warm } = await import("../src/client/warm"));
  });
  afterEach(() => void vi.unstubAllGlobals());

  it("loads a few at a time, in order and at low priority, going on after one that fails", () => {
    warm(urls(0, 14));
    expect(started()).toEqual(urls(0, 12));
    expect(FakeImage.all.every((i) => i.fetchPriority === "low")).toBe(true);
    FakeImage.all[0].onload();
    FakeImage.all[1].onerror();
    expect(started()).toEqual(urls(0, 14));
  });

  it("drops what was not started when the list is replaced, and asks for nothing twice", () => {
    warm(urls(0, 20));
    warm(["/0", ...urls(50, 2)]);
    for (const i of [...FakeImage.all]) i.onload();
    expect(started()).toEqual([...urls(0, 12), ...urls(50, 2)]);
  });

  it("asks again for one that failed, when it is wanted again", () => {
    warm(["/0", "/1"]);
    FakeImage.all[0].onerror();
    FakeImage.all[1].onload();
    expect(started()).toEqual(["/0", "/1"]);
    warm(["/0", "/1"]);
    expect(started()).toEqual(["/0", "/1", "/0"]);
  });
});
