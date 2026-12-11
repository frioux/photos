import type { Schedule } from "../shared/schedule";

export interface TimelineRow {
  slot: number;
  // Milliseconds since the epoch at which the slot starts.
  start: number;
  id: string;
}

// The live list begins at `base` (the slot current when it was opened) and ends 11 slots before it; the slots after `base`
// are added at the top as they come. A jumped-to list shows `centre` with 6 slots after it and 12 before.
export const LIVE_BEFORE = 11;
export const JUMP_AFTER = 6;
export const JUMP_BEFORE = 12;
export const MORE = 12;

export type TimelineView = { kind: "live"; base: number } | { kind: "jump"; centre: number };

// The newest and oldest slot of a view, `more` pages of MORE slots beyond its first. Never before slot 0.
export function span(view: TimelineView, nowSlot: number, more: number): { top: number; bottom: number } {
  const top = view.kind === "live" ? Math.max(nowSlot, view.base) : view.centre + JUMP_AFTER;
  const first = view.kind === "live" ? view.base - LIVE_BEFORE : view.centre - JUMP_BEFORE;
  return { top, bottom: Math.max(first - MORE * more, 0) };
}

// The rows from slot `top` down to slot `bottom`, newest first, for a schedule with photos.
export function timelineRows(schedule: Schedule, top: number, bottom: number): TimelineRow[] {
  const rows: TimelineRow[] = [];
  for (let slot = top; slot >= bottom; slot--) {
    const id = schedule.photoOfSlot(slot);
    if (id !== null) rows.push({ slot, start: schedule.slotStart(slot), id });
  }
  return rows;
}

// The slot's start in the viewer's time zone: with seconds when slots are shorter than a minute, and the date when it is not today.
export function slotLabel(start: number, intervalSec: number, now: number): string {
  const d = new Date(start);
  const today = new Date(now);
  const time = d.toLocaleTimeString(undefined, intervalSec < 60 ? { hour: "numeric", minute: "2-digit", second: "2-digit" } : { hour: "numeric", minute: "2-digit" });
  if (d.toDateString() === today.toDateString()) return time;
  const date = d.toLocaleDateString(undefined, d.getFullYear() === today.getFullYear() ? { month: "short", day: "numeric" } : { year: "numeric", month: "short", day: "numeric" });
  return `${date}, ${time}`;
}

// "2024-05-06T07:08" in the browser's time zone, what a datetime-local input holds.
export function localInput(ms: number): string {
  return new Date(ms - new Date(ms).getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}
