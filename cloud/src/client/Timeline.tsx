import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { createSchedule } from "../shared/schedule";
import type { TvDeviceState } from "../shared/types";
import { errorMessage } from "./api";
import { go } from "./router";
import { localInput, slotLabel, span, timelineRows, type TimelineView } from "./slots";

type Photo = { id: string; thumb: string };

// What a TV showed, newest first, from the photo list of its source and the schedule: opened by the user, so the list is only fetched then.
export function Timeline({ state, photos }: { state: TvDeviceState; photos: (sourceId: string) => Promise<Photo[]> }) {
  const [list, setList] = useState<Photo[] | null>(null);
  const [error, setError] = useState("");
  const load = () => {
    setError("");
    photos(state.sourceId).then(setList).catch((e) => setError(errorMessage(e)));
  };
  useEffect(load, [state.sourceId]);
  if (error) return <p class="error">{error} <button onClick={load}>Retry</button></p>;
  if (!list) return <div class="muted">Loading the photo list...</div>;
  return <Rows state={state} list={list} />;
}

function Rows({ state, list }: { state: TvDeviceState; list: Photo[] }) {
  const schedule = useMemo(() => createSchedule(state.seed, state.intervalSec, list.map((p) => p.id)), [state.seed, state.intervalSec, list]);
  // A photo of an album's source opens in that album, where it can be taken out.
  const album = /^album:([1-9]\d*)$/.exec(state.sourceId)?.[1];
  const link = (id: string) => (album ? `/albums/${album}?photo=${id}` : `/?photo=${id}`);
  const byId = useMemo(() => new Map(list.map((p) => [p.id, p])), [list]);
  const [now, setNow] = useState(Date.now());
  const nowSlot = schedule.slotAt(now);
  const [view, setView] = useState<TimelineView>({ kind: "live", base: schedule.slotAt(Date.now()) });
  const [more, setMore] = useState(0);
  const [at, setAt] = useState(localInput(Date.now()));
  const { top, bottom } = span(view, nowSlot, more);
  const rows = timelineRows(schedule, top, bottom);
  const marked = view.kind === "jump" ? view.centre : nowSlot;

  // Moves on when the current slot ends.
  useEffect(() => {
    const t = setTimeout(() => setNow(Date.now()), Math.max(schedule.slotStart(schedule.slotAt(Date.now()) + 1) - Date.now(), 250));
    return () => clearTimeout(t);
  }, [schedule, now]);

  // A slot added at the top pushes the list down; when the person has scrolled, scroll by as much so what they look at stays put
  // (Safari has no scroll anchoring).
  const box = useRef<HTMLUListElement>(null);
  const last = useRef({ top, height: 0 });
  useLayoutEffect(() => {
    const scroller = box.current?.closest(".scroll");
    if (scroller) {
      if (last.current.top !== top && last.current.height && scroller.scrollTop > 0) scroller.scrollTop += scroller.scrollHeight - last.current.height;
      last.current = { top, height: scroller.scrollHeight };
    }
  });

  const jump = (value: string) => {
    setAt(value);
    const ms = new Date(value).getTime();
    if (Number.isNaN(ms)) return;
    setView({ kind: "jump", centre: Math.max(schedule.slotAt(ms), 0) });
    setMore(0);
  };
  const live = () => {
    setView({ kind: "live", base: schedule.slotAt(Date.now()) });
    setMore(0);
    setAt(localInput(Date.now()));
  };

  if (!schedule.size) return <p class="muted">That source has no photos right now.</p>;
  return (
    <div class="stack">
      <label class="stack">
        Jump to a time
        <input class="input" type="datetime-local" value={at} onInput={(e) => jump(e.currentTarget.value)} />
      </label>
      {view.kind === "jump" && (
        <button class="btn small" onClick={live}>
          Back to now
        </button>
      )}
      <ul class="tv-timeline">
        {rows.map((r) => (
          <li key={r.slot} class={r.slot === marked ? "on" : ""}>
            <a href={link(r.id)} onClick={go(link(r.id))}>
              <img src={(byId.get(r.id)?.thumb ?? "").replace(/\/lg$/, "/sm")} loading="lazy" width="96" height="72" alt="" />
              <span class="grow">
                {slotLabel(r.start, state.intervalSec, now)}
                {r.slot === nowSlot && <strong class="tv-badge">On now</strong>}
                {view.kind === "jump" && r.slot === view.centre && r.slot !== nowSlot && <strong class="tv-badge">Chosen time</strong>}
              </span>
            </a>
          </li>
        ))}
      </ul>
      {bottom > 0 && (
        <button class="btn" onClick={() => setMore(more + 1)}>
          Earlier
        </button>
      )}
      <p class="muted">
        Past answers are only right if the source's photos, the seed and the interval have not changed since: photos added, removed
        or finished since then shift the order.
      </p>
    </div>
  );
}
