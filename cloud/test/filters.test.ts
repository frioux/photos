import { describe, expect, it } from "vitest";
import { apiQuery, nextDay, noFilters, parseSearch, shortcut, span, timelineUrl } from "../src/client/filters";

describe("parseSearch", () => {
  it("reads every filter and the open photo", () => {
    const { filters, photo } = parseSearch("?q=beach&from=2019-01-01&to=2019-12-31&prefix=/trips&people=3,5&mode=any&photo=12");
    expect(filters).toEqual({ from: "2019-01-01", to: "2019-12-31", prefix: "/trips", people: [3, 5], mode: "any", q: "beach", sort: "taken" });
    expect(photo).toBe(12);
  });
  it("drops dates that are not real days, so they never reach the API", () => {
    expect(parseSearch("?to=2019-13-01").filters.to).toBe("");
    expect(parseSearch("?from=2019-02-31").filters.from).toBe("");
    expect(parseSearch("?from=2019-1-1").filters.from).toBe("");
    expect(parseSearch("?to=2019-13-01").filters).toEqual(noFilters);
    expect(() => apiQuery(parseSearch("?to=2019-13-01").filters)).not.toThrow();
  });
  it("dedupes people, keeps ten, and ignores a malformed list", () => {
    expect(parseSearch("?people=3,3,5").filters.people).toEqual([3, 5]);
    expect(parseSearch("?people=1,2,3,4,5,6,7,8,9,10,11").filters.people).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(parseSearch("?people=3,,5").filters.people).toEqual([]);
  });
  it("ignores a bad photo id and an unknown mode", () => {
    expect(parseSearch("?photo=-4").photo).toBeNull();
    expect(parseSearch("?photo=abc").photo).toBeNull();
    expect(parseSearch("?mode=all").filters.mode).toBe("all");
  });
});

describe("timelineUrl", () => {
  it("is / without filters and round-trips with them", () => {
    expect(timelineUrl(noFilters)).toBe("/");
    const f = { from: "2019-01-01", to: "2019-12-31", prefix: "/trips", people: [3, 5], mode: "any" as const, q: " beach ", sort: "exif_original" };
    const { filters, photo } = parseSearch(timelineUrl(f, 12).slice(1));
    expect(filters).toEqual({ ...f, q: "beach" });
    expect(photo).toBe(12);
  });
  it("keeps the sort in the URL unless it is the default, and ignores one it does not know", () => {
    expect(timelineUrl({ ...noFilters, sort: "gps" })).toBe("/?sort=gps");
    expect(parseSearch("?sort=gps").filters.sort).toBe("gps");
    expect(parseSearch("?sort=nonsense").filters.sort).toBe("taken");
    expect(apiQuery({ ...noFilters, sort: "filename" })).toContain("sort=filename");
    expect(apiQuery(noFilters)).not.toContain("sort");
  });
  it("keeps mode=any only with two or more people", () => {
    expect(timelineUrl({ ...noFilters, people: [3], mode: "any" })).toBe("/?people=3");
    expect(timelineUrl({ ...noFilters, people: [3, 5], mode: "any" })).toBe("/?people=3%2C5&mode=any");
  });
});

describe("nextDay", () => {
  it("steps over month and year ends and leap days", () => {
    expect(nextDay("2019-12-31")).toBe("2020-01-01");
    expect(nextDay("2020-02-28")).toBe("2020-02-29");
    expect(nextDay("2019-02-28")).toBe("2019-03-01");
  });
  it("returns an invalid day unchanged instead of throwing", () => {
    expect(nextDay("2019-13-01")).toBe("2019-13-01");
  });
});

describe("apiQuery", () => {
  it("makes the inclusive to day exclusive", () => {
    const q = new URLSearchParams(apiQuery({ ...noFilters, from: "2019-01-01", to: "2019-12-31" }));
    expect(q.get("from")).toBe("2019-01-01");
    expect(q.get("to")).toBe("2020-01-01");
    expect(q.get("limit")).toBe("200");
  });
  it("sends mode only with two or more people, and trims q", () => {
    expect(new URLSearchParams(apiQuery({ ...noFilters, people: [3], mode: "any" })).has("mode")).toBe(false);
    expect(new URLSearchParams(apiQuery({ ...noFilters, people: [3, 5], mode: "any" })).get("mode")).toBe("any");
    expect(new URLSearchParams(apiQuery({ ...noFilters, q: "  a b " })).get("q")).toBe("a b");
  });
});

describe("span and shortcut", () => {
  it("spans a year or a month, leap years included", () => {
    expect(span(2019, null)).toEqual({ from: "2019-01-01", to: "2019-12-31" });
    expect(span(2020, 2)).toEqual({ from: "2020-02-01", to: "2020-02-29" });
    expect(span(2019, 2)).toEqual({ from: "2019-02-01", to: "2019-02-28" });
  });
  it("names the year or month a pair is exactly, else nothing", () => {
    expect(shortcut({ ...noFilters, ...span(2019, null) })).toEqual({ year: 2019, month: null });
    expect(shortcut({ ...noFilters, ...span(2019, 4) })).toEqual({ year: 2019, month: 4 });
    expect(shortcut({ ...noFilters, from: "2019-01-01", to: "2019-12-30" })).toEqual({ year: null, month: null });
    expect(shortcut(noFilters)).toEqual({ year: null, month: null });
  });
});
