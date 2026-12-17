// Which photo a TV shows at a given moment: a pure function of (seed, interval, the source's photo ids, time).
// Nothing depends on what was shown before, so anyone holding the seed and the ids can say what was on at 8:42 last night.
// A port of the TV app's app/schedule.js: it must give the same answers (see test/schedule.test.ts).

// xmur3: a string to a 32-bit seed.
function hashString(s: string): number {
  let h = 1779033703 ^ s.length;
  for (let i = 0; i < s.length; i++) {
    h = Math.imul(h ^ s.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  h = Math.imul(h ^ (h >>> 16), 2246822507);
  h = Math.imul(h ^ (h >>> 13), 3266489909);
  return (h ^ (h >>> 16)) >>> 0;
}

// mulberry32: a 32-bit seed to a stream of 32-bit unsigned integers.
function generator(a: number): () => number {
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
}

// The ids as strings, duplicates dropped, sorted by UTF-16 code unit (the default sort, not locale order).
function canonical(ids: readonly (string | number)[]): string[] {
  const sorted = ids.map(String).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return sorted.filter((id, i) => i === 0 || id !== sorted[i - 1]);
}

// One cycle's order before the rule about cycle boundaries: a Fisher-Yates shuffle of the canonical ids (two or fewer stay as they are).
function rawOrder(seed: string, sortedIds: string[], cycle: number): string[] {
  const order = sortedIds.slice();
  if (order.length <= 2) return order;
  const next = generator(hashString(`${seed}:${cycle}`));
  for (let i = order.length - 1; i > 0; i--) {
    const j = next() % (i + 1);
    const tmp = order[i];
    order[i] = order[j];
    order[j] = tmp;
  }
  return order;
}

// One cycle's order: every photo once. When it would open with the photo the previous cycle closed on, its first two
// photos trade places, so no photo is shown twice running.
function cycleOrder(seed: string, sortedIds: string[], cycle: number): string[] {
  const order = rawOrder(seed, sortedIds, cycle);
  const n = order.length;
  if (n > 2 && cycle > 0) {
    const previousLast = rawOrder(seed, sortedIds, cycle - 1)[n - 1];
    if (previousLast === order[0]) {
      order[0] = order[1];
      order[1] = previousLast;
    }
  }
  return order;
}

export interface Schedule {
  size: number;
  slotAt(timeMs: number): number;
  slotStart(slot: number): number;
  // The photo id of a slot, or null for an empty source.
  photoOfSlot(slot: number): string | null;
  photoAt(timeMs: number): string | null;
}

// `ids` may be in any order. Times are milliseconds since the Unix epoch.
export function createSchedule(seed: string, intervalSec: number, ids: readonly (string | number)[]): Schedule {
  const sorted = canonical(ids);
  const n = sorted.length;
  const intervalMs = intervalSec * 1000;
  let cachedCycle = -1;
  let cachedOrder: string[] = [];
  const order = (cycle: number) => {
    if (cycle !== cachedCycle) {
      cachedOrder = cycleOrder(seed, sorted, cycle);
      cachedCycle = cycle;
    }
    return cachedOrder;
  };
  const schedule: Schedule = {
    size: n,
    slotAt: (timeMs) => Math.floor(timeMs / intervalMs),
    slotStart: (slot) => slot * intervalMs,
    photoOfSlot: (slot) => (n === 0 || slot < 0 ? null : order(Math.floor(slot / n))[slot % n]),
    photoAt: (timeMs) => schedule.photoOfSlot(schedule.slotAt(timeMs)),
  };
  return schedule;
}
