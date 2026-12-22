import { describe, expect, it } from "vitest";
import { apiQuery, browseUrl, hasFilters, nextDay, noFilters, parseSearch, PEOPLE, PERSON, PHOTOS, restsOnPeopleOrTags, shortcut, span, storedFilter, filtersOf, withTag } from "../src/client/filters";

describe("parseSearch", () => {
  it("reads every filter and the open photo", () => {
    const { filters, photo, faces } = parseSearch("?q=beach&in=tags&from=2019-01-01&to=2019-12-31&prefix=/trips&tag=dog&tag=album_3&people=3,5&mode=any&photo=12", PHOTOS);
    expect(filters).toEqual({ from: "2019-01-01", to: "2019-12-31", prefixes: ["/trips"], tags: ["dog", "album_3"], people: [3, 5], mode: "any", q: "beach", in: "tags", sort: "taken", excluded: false, box: null, album: null, smart: [], oldest: false, editing: null });
    expect(faces).toBe(false);
    expect(photo).toBe(12);
  });
  it("drops dates that are not real days, so they never reach the API", () => {
    expect(parseSearch("?to=2019-13-01", PHOTOS).filters.to).toBe("");
    expect(parseSearch("?from=2019-02-31", PHOTOS).filters.from).toBe("");
    expect(parseSearch("?from=2019-1-1", PHOTOS).filters.from).toBe("");
    expect(parseSearch("?to=2019-13-01", PHOTOS).filters).toEqual(noFilters);
    expect(() => apiQuery(parseSearch("?to=2019-13-01", PHOTOS).filters)).not.toThrow();
  });
  it("dedupes people, keeps ten, and ignores a malformed list", () => {
    expect(parseSearch("?people=3,3,5", PHOTOS).filters.people).toEqual([3, 5]);
    expect(parseSearch("?people=1,2,3,4,5,6,7,8,9,10,11", PHOTOS).filters.people).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(parseSearch("?people=3,,5", PHOTOS).filters.people).toEqual([]);
  });
  it("ignores a bad photo id and an unknown mode", () => {
    expect(parseSearch("?photo=-4", PHOTOS).photo).toBeNull();
    expect(parseSearch("?photo=abc", PHOTOS).photo).toBeNull();
    expect(parseSearch("?mode=all", PHOTOS).filters.mode).toBe("all");
  });
});

describe("browseUrl", () => {
  it("is / without filters and round-trips with them", () => {
    expect(browseUrl("/", PHOTOS, noFilters, false)).toBe("/");
    const f = { from: "2019-01-01", to: "2019-12-31", prefixes: ["/trips"], tags: ["dog", "album_3"], people: [3, 5], mode: "any" as const, q: " beach ", in: "path" as const, sort: "exif_original", excluded: true, box: [-122.5, 37.7, -122.3, 37.9] as [number, number, number, number], smart: [{ id: 3, view: "likely" as const }, { id: 5, view: "yes" as const }], album: 4, oldest: true, editing: 9 };
    const { filters, photo } = parseSearch(browseUrl("/", PHOTOS, f, false, 12).split("?")[1], PHOTOS);
    expect(filters).toEqual({ ...f, q: "beach" });
    expect(photo).toBe(12);
  });
  it("repeats tag for each exact tag, and keeps ten of them", () => {
    expect(browseUrl("/", PHOTOS, { ...noFilters, tags: ["dog", "birthday cake"] }, false)).toBe("/?tag=dog&tag=birthday+cake");
    expect(apiQuery({ ...noFilters, tags: ["dog", "beach"] })).toBe("limit=200&tag=dog&tag=beach");
    const many = Array.from({ length: 12 }, (_, i) => `t${i}`);
    expect(parseSearch(`?${many.map((t) => `tag=${t}`).join("&")}&tag=t1&tag=`, PHOTOS).filters.tags).toEqual(many.slice(0, 10));
    expect(hasFilters({ ...noFilters, tags: ["dog"] })).toBe(true);
    expect(withTag(noFilters, "dog").tags).toEqual(["dog"]);
    expect(withTag(withTag(noFilters, "dog"), "dog").tags).toEqual(["dog"]);
    expect(withTag({ ...noFilters, tags: many.slice(0, 10) }, "new").tags).toHaveLength(10);
  });
  it("keeps the sort in the URL unless it is the default, and ignores one it does not know", () => {
    expect(browseUrl("/", PHOTOS, { ...noFilters, sort: "gps" }, false)).toBe("/?sort=gps");
    expect(parseSearch("?sort=gps", PHOTOS).filters.sort).toBe("gps");
    expect(parseSearch("?sort=nonsense", PHOTOS).filters.sort).toBe("taken");
    expect(apiQuery({ ...noFilters, sort: "filename" })).toContain("sort=filename");
    expect(apiQuery(noFilters)).not.toContain("sort");
  });
  it("repeats prefix for each folder, so the folders are an OR, and keeps eight of them", () => {
    expect(browseUrl("/", PHOTOS, { ...noFilters, prefixes: ["/trips", "/Home"] }, false)).toBe("/?prefix=%2Ftrips&prefix=%2FHome");
    expect(new URLSearchParams(apiQuery({ ...noFilters, prefixes: ["/trips", "/Home"] })).getAll("prefix")).toEqual(["/trips", "/Home"]);
    expect(parseSearch("?prefix=/trips&prefix=/Home&prefix=", PHOTOS).filters.prefixes).toEqual(["/trips", "/Home"]);
    expect(parseSearch("?prefix=/a&prefix=/a", PHOTOS).filters.prefixes).toEqual(["/a"]);
    expect(parseSearch(`?${Array.from({ length: 12 }, (_, i) => `prefix=/f${i}`).join("&")}`, PHOTOS).filters.prefixes).toHaveLength(8);
    expect(hasFilters({ ...noFilters, prefixes: ["/a"] })).toBe(true);
  });
  it("keeps mode=any only with two or more people", () => {
    expect(browseUrl("/", PHOTOS, { ...noFilters, people: [3], mode: "any" }, false)).toBe("/?people=3");
    expect(browseUrl("/", PHOTOS, { ...noFilters, people: [3, 5], mode: "any" }, false)).toBe("/?people=3%2C5&mode=any");
  });
});

describe("the map box", () => {
  it("is read from the URL, written rounded to five decimals, and sent to the API", () => {
    expect(parseSearch("?box=-122.5,37.7,-122.3,37.9", PHOTOS).filters.box).toEqual([-122.5, 37.7, -122.3, 37.9]);
    const f = { ...noFilters, box: [-122.123456789, 37.7, -122.3, 37.9] as [number, number, number, number] };
    expect(browseUrl("/", PHOTOS, f, false)).toBe("/?box=-122.12346%2C37.7%2C-122.3%2C37.9");
    expect(new URLSearchParams(apiQuery(f)).get("box")).toBe("-122.12346,37.7,-122.3,37.9");
    expect(apiQuery(noFilters)).not.toContain("box");
    expect(hasFilters(f)).toBe(true);
  });
  it("keeps a box across the date line, where west is east of east", () => {
    expect(parseSearch("?box=170,-10,-170,10", PHOTOS).filters.box).toEqual([170, -10, -170, 10]);
  });
  it("ignores a box that is not four real coordinates with south below north", () => {
    for (const b of ["1,2,3", "1,2,3,4,5", "a,2,3,4", "1,2,3,", "181,0,0,1", "0,0,-181,1", "0,-91,1,1", "0,0,1,91", "0,5,1,4", ",,,", "Infinity,0,1,1"]) {
      expect(parseSearch(`?box=${b}`, PHOTOS).filters.box).toBeNull();
    }
  });
});

describe("the field a search looks in", () => {
  it("is all text unless the URL names a field, and is written only with a search", () => {
    expect(parseSearch("?q=x", PHOTOS).filters.in).toBe("");
    expect(parseSearch("?q=x&in=path", PHOTOS).filters.in).toBe("path");
    expect(parseSearch("?q=x&in=bogus", PHOTOS).filters.in).toBe("");
    expect(browseUrl("/", PHOTOS, { ...noFilters, q: "x", in: "tags" }, false)).toBe("/?q=x&in=tags");
    expect(browseUrl("/", PHOTOS, { ...noFilters, q: "x" }, false)).toBe("/?q=x");
    expect(browseUrl("/", PHOTOS, { ...noFilters, q: "  ", in: "tags" }, false)).toBe("/");
    expect(browseUrl("/", PHOTOS, { ...noFilters, in: "tags" }, false)).toBe("/");
  });
  it("is the name on the People screen, where all text has to be said", () => {
    expect(parseSearch("?q=x", PEOPLE).filters.in).toBe("name");
    expect(parseSearch("?q=x&in=all", PEOPLE).filters.in).toBe("");
    expect(browseUrl("/people", PEOPLE, { ...noFilters, q: "x", in: "name" }, false)).toBe("/people?q=x");
    expect(browseUrl("/people", PEOPLE, { ...noFilters, q: "x", in: "" }, false)).toBe("/people?q=x&in=all");
    expect(parseSearch(browseUrl("/people", PEOPLE, { ...noFilters, q: "x" }, false).split("?")[1], PEOPLE).filters.in).toBe("");
  });
  it("is sent to the API as in, never as a name", () => {
    expect(new URLSearchParams(apiQuery({ ...noFilters, q: "x", in: "caption" })).get("in")).toBe("caption");
    expect(new URLSearchParams(apiQuery({ ...noFilters, q: "x" })).has("in")).toBe(false);
    expect(new URLSearchParams(apiQuery({ ...noFilters, q: "x", in: "name" })).has("in")).toBe(false);
    expect(new URLSearchParams(apiQuery({ ...noFilters, q: "x", in: "name" })).has("q")).toBe(false);
    expect(new URLSearchParams(apiQuery({ ...noFilters, in: "tags" })).has("in")).toBe(false);
  });
});

describe("faces and photos", () => {
  it("takes the screen's default and writes the choice only when it differs", () => {
    expect(parseSearch("", PHOTOS).faces).toBe(false);
    expect(parseSearch("", PERSON).faces).toBe(true);
    expect(parseSearch("?faces=1", PHOTOS).faces).toBe(true);
    expect(parseSearch("?faces=0", PERSON).faces).toBe(false);
    expect(parseSearch("?faces=2", PERSON).faces).toBe(true);
    expect(browseUrl("/", PHOTOS, noFilters, false)).toBe("/");
    expect(browseUrl("/", PHOTOS, noFilters, true)).toBe("/?faces=1");
    expect(browseUrl("/people/7", PERSON, noFilters, true)).toBe("/people/7");
    expect(browseUrl("/people/7", PERSON, noFilters, false)).toBe("/people/7?faces=0");
  });
  it("builds the URL on the screen's base path, with the open photo", () => {
    expect(browseUrl("/people/7", PERSON, { ...noFilters, people: [3] }, true, 12)).toBe("/people/7?people=3&photo=12");
    const { filters, faces, photo } = parseSearch(browseUrl("/people/7", PERSON, { ...noFilters, q: "x" }, false, 5).split("?")[1], PERSON);
    expect([filters.q, faces, photo]).toEqual(["x", false, 5]);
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

describe("restsOnPeopleOrTags", () => {
  it("is true of people, tags, an album and a search that reads tags, and of nothing else", () => {
    const yes = [{ people: [3] }, { tags: ["dog"] }, { album: 4 }, { q: "dog" }, { q: "dog", in: "tags" as const }];
    const no = [{}, { q: " " }, { q: "dog", in: "caption" as const }, { in: "tags" as const }, { from: "2019-01-01" }, { prefixes: ["/trips"] }];
    for (const f of yes) expect(restsOnPeopleOrTags({ ...noFilters, ...f }), JSON.stringify(f)).toBe(true);
    for (const f of no) expect(restsOnPeopleOrTags({ ...noFilters, ...f }), JSON.stringify(f)).toBe(false);
  });
});

describe("apiQuery", () => {
  it("takes a page size", () => {
    expect(apiQuery(noFilters, undefined, 500)).toBe("limit=500");
    expect(apiQuery({ ...noFilters, tags: ["dog"] }, undefined, 500)).toBe("limit=500&tag=dog");
  });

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

describe("a pinned person", () => {
  it("is sent as person, beside the other filters", () => {
    const q = new URLSearchParams(apiQuery({ ...noFilters, people: [3], q: "x" }, 7));
    expect(q.get("person")).toBe("7");
    expect(q.get("people")).toBe("3");
    expect(new URLSearchParams(apiQuery(noFilters)).has("person")).toBe(false);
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

describe("excluded images", () => {
  it("is the excluded=1 parameter, counts as a filter and is sent to the API", () => {
    expect(parseSearch("?excluded=1", PHOTOS).filters.excluded).toBe(true);
    expect(parseSearch("?excluded=0", PHOTOS).filters.excluded).toBe(false);
    expect(browseUrl("/", PHOTOS, { ...noFilters, excluded: true }, false)).toBe("/?excluded=1");
    expect(hasFilters({ ...noFilters, excluded: true })).toBe(true);
    expect(hasFilters(noFilters)).toBe(false);
    expect(apiQuery({ ...noFilters, excluded: true })).toContain("excluded=1");
    expect(apiQuery(noFilters)).not.toContain("excluded");
  });
});

describe("date sources", () => {
  it("offers a sort and a label for every source the worker records", async () => {
    const { DATE_SOURCES } = await import("../src/shared/types");
    const { DATE_LABELS, SORTS } = await import("../src/client/filters");
    for (const s of DATE_SOURCES) {
      expect(DATE_LABELS[s], s).toBeTruthy();
      expect(SORTS.some(([k]) => k === (s === "modified" ? "added" : s)), s).toBe(true);
    }
    expect(SORTS.every(([, label]) => label)).toBe(true);
  });
});

describe("smart tags in a filter", () => {
  const two = [{ id: 3, view: "likely" as const }, { id: 5, view: "yes" as const }];
  it("repeat in the URL and the API, each smart tag once, and count as filters", () => {
    expect(browseUrl("/", PHOTOS, { ...noFilters, smart: two }, false)).toBe("/?smart=3%3Alikely&smart=5%3Ayes");
    expect(new URLSearchParams(apiQuery({ ...noFilters, smart: two })).getAll("smart")).toEqual(["3:likely", "5:yes"]);
    expect(parseSearch("?smart=3:likely&smart=5&smart=3:yes&smart=x&smart=4:maybe", PHOTOS).filters.smart).toEqual(two);
    expect(hasFilters({ ...noFilters, smart: two })).toBe(true);
  });
  it("are kept by an album's stored filter, both ways", () => {
    expect(storedFilter({ ...noFilters, smart: two, oldest: true })).toBe("smart=3%3Alikely&smart=5%3Ayes");
    expect(filtersOf(storedFilter({ ...noFilters, tags: ["dog"], smart: two }))).toEqual({ ...noFilters, tags: ["dog"], smart: two });
  });
});
