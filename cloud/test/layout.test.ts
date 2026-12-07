import { describe, expect, it } from "vitest";
import type { PhotoRow } from "../src/shared/types";
import { firstVisible, layout, ratio } from "../src/client/layout";

// What the grid is given of a photo, and of a face (square, grouped by its photo's month).
const box = (p: PhotoRow) => ({ sortAt: p.sortAt, ratio: ratio(p) });
const photo = (id: number, sortAt: string, width: number | null = 4000, height: number | null = 3000): PhotoRow => ({
  id, dropboxId: `id:${id}`, thumbVersion: "v1", path: `/${id}.jpg`, kind: "photo", size: 1, sortAt, takenAt: sortAt, takenSource: "media_info",
  width, height, duration: null, preview: false, thumbState: "done", metaState: "done", faceState: "pending",
});

describe("the justified grid", () => {
  const photos = [
    ...Array.from({ length: 9 }, (_, i) => photo(i + 1, "2020-02-10T00:00:00Z", i % 2 ? 3000 : 4000, i % 2 ? 4000 : 3000)),
    photo(10, "2020-01-05T00:00:00Z", null, null), // size not known yet
    photo(11, "2020-01-04T00:00:00Z"),
  ];
  const { items, height } = layout(photos.map(box), 800, 150, 4);

  it("groups by month, newest first, each month under a header", () => {
    expect(items.filter((i) => i.kind === "header").length).toBe(2);
    expect(items[0]).toMatchObject({ kind: "header", top: 0 });
    const headerAt = items.findIndex((i, n) => n > 0 && i.kind === "header");
    const tiles = (from: number, to: number) => items.slice(from, to).flatMap((i) => (i.kind === "row" ? i.tiles.map((t) => t.index) : []));
    expect(tiles(1, headerAt)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(tiles(headerAt + 1, items.length)).toEqual([9, 10]);
  });

  it("scales every full row to exactly the width and keeps a month's last row at the target height", () => {
    const rows = items.filter((i) => i.kind === "row");
    for (const r of rows.slice(0, -1)) {
      if (r.kind !== "row" || r.tiles.length === 0) continue;
      const last = r.tiles[r.tiles.length - 1];
      if (r.height !== 150) expect(last.x + last.w).toBeCloseTo(800, 5);
    }
    const lastRow = rows[rows.length - 1];
    expect(lastRow.height).toBeLessThanOrEqual(150);
    expect(items.at(-1)!.top + items.at(-1)!.height).toBeLessThanOrEqual(height);
  });

  it("lays an unknown size out as 4:3, so nothing moves when the real size arrives with the same ratio", () => {
    const unknown = layout([box(photo(1, "2020-01-01T00:00:00Z", null, null))], 800, 150, 4).items[1];
    const known = layout([box(photo(1, "2020-01-01T00:00:00Z", 4000, 3000))], 800, 150, 4).items[1];
    expect(unknown).toEqual(known);
  });

  it("finds the first visible item by binary search", () => {
    expect(firstVisible(items, 0)).toBe(0);
    const mid = items[3];
    expect(firstVisible(items, mid.top + 1)).toBe(3);
    expect(firstVisible(items, height + 10)).toBe(items.length);
  });

  it("lays out squares, such as faces, as squares that fill the row, grouped by their photo's month", () => {
    const faces = [...Array.from({ length: 7 }, () => "2020-02-10T00:00:00Z"), "2020-01-05T00:00:00Z"].map((sortAt) => ({ sortAt, ratio: 1 }));
    const { items } = layout(faces, 400, 100, 4);
    expect(items.filter((i) => i.kind === "header").length).toBe(2);
    for (const r of items) {
      if (r.kind !== "row") continue;
      for (const t of r.tiles) expect(t.w).toBeCloseTo(r.height, 5);
    }
    const first = items[1];
    if (first.kind !== "row") throw new Error("row expected");
    expect(first.tiles.length).toBe(4);
    expect(first.height).toBeCloseTo((400 - 3 * 4) / 4, 5);
  });
});
