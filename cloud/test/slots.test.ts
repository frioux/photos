import { describe, expect, it } from "vitest";
import { createSchedule } from "../src/shared/schedule";

Object.assign(globalThis, { location: { origin: "https://photos.test" } });
const { span, timelineRows, slotLabel } = await import("../src/client/slots");

const ids = Array.from({ length: 50 }, (_, i) => String(100 + i));
const schedule = createSchedule("seed", 30, ids);

describe("the timeline's rows", () => {
  it("starts live with the current slot and the 11 before it, newest first", () => {
    const { top, bottom } = span({ kind: "live", base: 1000 }, 1000, 0);
    expect([top, bottom]).toEqual([1000, 989]);
    const rows = timelineRows(schedule, top, bottom);
    expect(rows).toHaveLength(12);
    expect(rows.map((r) => r.slot)).toEqual(Array.from({ length: 12 }, (_, i) => 1000 - i));
    expect(rows[0]).toEqual({ slot: 1000, start: 1000 * 30_000, id: schedule.photoAt(1000 * 30_000 + 1) });
  });

  it("gains a slot at the top as time passes and keeps its bottom, and 12 more below for each Earlier", () => {
    expect(span({ kind: "live", base: 1000 }, 1003, 0)).toEqual({ top: 1003, bottom: 989 });
    expect(span({ kind: "live", base: 1000 }, 1003, 2)).toEqual({ top: 1003, bottom: 965 });
  });

  it("centres a jump with 6 after and 12 before", () => {
    const { top, bottom } = span({ kind: "jump", centre: 500 }, 9999, 0);
    expect([top, bottom]).toEqual([506, 488]);
    expect(timelineRows(schedule, top, bottom)).toHaveLength(19);
    expect(span({ kind: "jump", centre: 500 }, 9999, 1).bottom).toBe(476);
  });

  it("stops at the first slot and gives no rows for an empty source", () => {
    expect(span({ kind: "jump", centre: 3 }, 100, 0).bottom).toBe(0);
    expect(timelineRows(schedule, 5, 0).map((r) => r.slot)).toEqual([5, 4, 3, 2, 1, 0]);
    expect(timelineRows(createSchedule("s", 30, []), 5, 0)).toEqual([]);
  });

  it("labels with seconds under a minute, and with the date when not today", () => {
    const now = new Date(2024, 4, 6, 12, 0, 0).getTime();
    const sameDay = new Date(2024, 4, 6, 7, 8, 9).getTime();
    expect(slotLabel(sameDay, 30, now)).toMatch(/7:08:09/);
    expect(slotLabel(sameDay, 60, now)).not.toMatch(/:09/);
    expect(slotLabel(sameDay, 60, now)).not.toMatch(/May/);
    const earlier = new Date(2024, 4, 3, 7, 8, 9).getTime();
    expect(slotLabel(earlier, 60, now)).toMatch(/3/);
    expect(slotLabel(earlier, 60, now).includes(",")).toBe(true);
  });
});
