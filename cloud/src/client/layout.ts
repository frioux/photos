import type { PhotoRow } from "../shared/types";

// What the grid needs of a picture or a face: the date it is grouped by and its width over height.
export interface Box {
  sortAt: string;
  ratio: number;
}

export interface Tile {
  index: number; // into the boxes array
  x: number;
  w: number;
}

export type Item =
  | { kind: "header"; top: number; height: number; label: string }
  | { kind: "row"; top: number; height: number; tiles: Tile[] };

const HEADER_HEIGHT = 44;
// What a photo whose size is not known yet is laid out as.
const DEFAULT_RATIO = 4 / 3;

// A photo's width / height, kept within what a row can sensibly hold.
export function ratio(p: PhotoRow): number {
  const r = p.width && p.height ? p.width / p.height : DEFAULT_RATIO;
  return Math.min(3, Math.max(0.5, r));
}

function monthLabel(sortAt: string): string {
  const [y, m] = sortAt.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString(undefined, { month: "long", year: "numeric", timeZone: "UTC" });
}

// A justified grid grouped by month (the boxes are newest first; without `months` they are in another order, and run on
// under no headings): each row is scaled so its tiles exactly fill
// `width`; a month's last row keeps the target height. Everything is computed from the known aspect ratios, so
// nothing moves when images load.
export function layout(boxes: Box[], width: number, target: number, gap = 4, months = true): { items: Item[]; height: number } {
  const items: Item[] = [];
  let top = 0;
  let month = "";
  let row: number[] = [];
  let sum = 0;

  const flush = (last: boolean) => {
    if (!row.length) return;
    const fit = (width - gap * (row.length - 1)) / sum;
    const h = last ? Math.min(target, fit) : fit;
    let x = 0;
    const tiles = row.map((index) => {
      const w = boxes[index].ratio * h;
      const t = { index, x, w };
      x += w + gap;
      return t;
    });
    items.push({ kind: "row", top, height: h, tiles });
    top += h + gap;
    row = [];
    sum = 0;
  };

  boxes.forEach((p, i) => {
    const m = p.sortAt.slice(0, 7);
    if (months && m !== month) {
      flush(true);
      month = m;
      items.push({ kind: "header", top, height: HEADER_HEIGHT, label: monthLabel(p.sortAt) });
      top += HEADER_HEIGHT;
    }
    row.push(i);
    sum += p.ratio;
    if (sum * target + gap * (row.length - 1) >= width) flush(false);
  });
  flush(true);
  return { items, height: top };
}

// The index of the first item that ends at or below `y`.
export function firstVisible(items: Item[], y: number): number {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (items[mid].top + items[mid].height < y) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
