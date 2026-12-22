import { describe, expect, it } from "vitest";
import { leaves, reviewLabel, smartPath, smartState, stillNeeded, viewOf, withQuery } from "../src/client/smartState";
import type { SmartTag } from "../src/shared/types";

const tag = (more: Partial<SmartTag> = {}): SmartTag => ({
  id: 3, name: "Dogs", description: null, yes: 0, no: 0, kept: 0, waiting: 0, needed: 5, model: null, suggested: 0, work: null, ...more,
});
const model = { yes: 34, no: 6, background: 680, trainedAt: 0 };

describe("smartState", () => {
  it("asks for the examples still needed", () => {
    expect(smartState(tag())).toEqual({ text: "Needs 5 more examples", action: "examples" });
    expect(smartState(tag({ needed: 1, yes: 4 }))).toEqual({ text: "Needs 1 more example", action: "examples" });
  });
  it("counts marked ones the runner has not read as given", () => {
    expect(smartState(tag({ yes: 2, waiting: 2 }))).toEqual({ text: "Needs 3 more examples · 2 examples waiting for the runner", action: "examples" });
    expect(smartState(tag({ yes: 6, waiting: 6 }))).toEqual({ text: "6 examples waiting for the runner", action: null });
    // Those waiting that are marked no do not make up the yes ones.
    expect(stillNeeded(tag({ yes: 1, no: 9, waiting: 10 }))).toBe(4);
  });
  it("says it is learning or scoring, with suggestions still to review from before", () => {
    expect(smartState(tag({ needed: 0, work: { state: "training" } }))).toEqual({ text: "Learning…", action: null });
    expect(smartState(tag({ needed: 0, work: { state: "scoring", done: 12000, total: 61000 }, model, suggested: 3 }))).toEqual({
      text: `Scoring ${(12000).toLocaleString()} of ${(61000).toLocaleString()}`, action: "review",
    });
  });
  it("says what it learnt from and what there is to review", () => {
    expect(smartState(tag({ needed: 0, model, suggested: 128 }))).toEqual({ text: "Learnt from 34 yes and 6 no · 128 suggestions", action: "review" });
    expect(smartState(tag({ needed: 0, model }))).toEqual({ text: "Learnt from 34 yes and 6 no · nothing to review", action: null });
    expect(smartState(tag({ needed: 0 }))).toEqual({ text: "Waiting for the runner to read more of the library", action: null });
    expect(reviewLabel(1, true)).toBe("Review 1 suggestion");
    expect(reviewLabel(2, false)).toBe("See 2 suggestions");
  });
});

describe("a smart tag's page", () => {
  it("carries its view in the URL, suggestions being the plain one", () => {
    expect(smartPath(3)).toBe("/smart/3");
    expect(smartPath(3, "no")).toBe("/smart/3?view=no");
    expect(viewOf("?view=yes&photo=2")).toBe("yes");
    expect(viewOf("?view=maybe")).toBe("suggested");
    expect(withQuery("/smart/3", "")).toBe("/smart/3");
    expect(withQuery("/smart/3?photo=2", "view=yes")).toBe("/smart/3?photo=2&view=yes");
    expect(withQuery("/smart/3/teach", "setup=1")).toBe("/smart/3/teach?setup=1");
  });
  it("loses a photo whose answer no longer fits", () => {
    expect([leaves("suggested", "yes"), leaves("suggested", "no"), leaves("suggested", null)]).toEqual([true, true, false]);
    expect([leaves("yes", "yes"), leaves("yes", "no"), leaves("yes", null)]).toEqual([false, true, true]);
    expect([leaves("likely", "yes"), leaves("likely", "no"), leaves("likely", null)]).toEqual([false, true, false]);
  });
});
