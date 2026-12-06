import { describe, expect, it } from "vitest";
import { fitBox } from "../src/client/fit";

describe("fitBox", () => {
  it("fits the picture's shape inside the space, scaling up or down", () => {
    expect(fitBox(4000, 3000, 400, 800)).toEqual({ w: 400, h: 300 });
    expect(fitBox(3000, 4000, 400, 800)).toEqual({ w: 400, h: 533 });
    expect(fitBox(640, 480, 1000, 600)).toEqual({ w: 800, h: 600 });
    expect(fitBox(100, 100, 50, 50)).toEqual({ w: 50, h: 50 });
  });
  it("has no answer without a size", () => {
    expect(fitBox(null, 100, 400, 400)).toBeNull();
    expect(fitBox(100, 0, 400, 400)).toBeNull();
    expect(fitBox(100, 100, 0, 400)).toBeNull();
  });
});
