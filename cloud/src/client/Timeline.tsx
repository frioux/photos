import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { PhotoRow, PhotosResponse, User } from "../shared/types";
import { api, errorMessage } from "./api";
import { FilterPanel } from "./FilterPanel";
import { apiQuery, hasFilters, parseSearch, timelineUrl } from "./filters";
import type { Filters } from "./filters";
import { firstVisible, layout } from "./layout";
import { Lightbox } from "./Lightbox";
import { useDebounced } from "./hooks";
import { SelectedPeople } from "./PeoplePicker";
import { go, navigate, useLocation } from "./router";

// Rows are drawn this far (px) above and below the viewport; the next page is asked for this far from the end.
const OVERSCAN = 1200;
const PREFETCH = 2400;
const GAP = 4;

interface Loaded {
  photos: PhotoRow[];
  next: string | null;
  loading: boolean;
  error: string;
}

// The pages and scroll offset of the last timeline shown, so People and back lands where you were. Dropped after
// KEEP_MS (photos change under it) and when the filters differ.
const KEEP_MS = 5 * 60_000;
let kept: { key: string; data: Loaded; top: number; at: number } | null = null;

function Tile({ photo, x, y, w, h, onOpen }: { photo: PhotoRow; x: number; y: number; w: number; h: number; onOpen: (from: DOMRect) => void }) {
  const pic = photo.kind === "photo" && photo.thumbState === "done";
  return (
    <button class="tile" style={{ transform: `translate(${x}px, ${y}px)`, width: `${w}px`, height: `${h}px` }} onClick={(e) => onOpen(e.currentTarget.getBoundingClientRect())} aria-label={photo.path}>
      {pic ? (
        <img src={`/thumb/${photo.dropboxId}/${photo.thumbVersion}/sm`} decoding="async" alt="" draggable={false} onError={(e) => ((e.currentTarget as HTMLElement).style.visibility = "hidden")} />
      ) : (
        <span class="ph">{photo.kind === "video" ? "" : photo.thumbState === "pending" ? "..." : "no preview"}</span>
      )}
      {photo.kind === "video" && <span class="badge">&#9654; video</span>}
    </button>
  );
}

// How long typing pauses before the search runs.
const SEARCH_DELAY = 350;

// The search box. What is typed reaches the URL (and so the list) after a pause; a search that arrives from outside, a
// tag tapped in the lightbox or the back button, replaces what is shown.
function SearchBox({ q, onSearch }: { q: string; onSearch: (q: string) => void }) {
  const [text, setText] = useState(q);
  useEffect(() => setText(q), [q]);
  const typed = useDebounced(text, SEARCH_DELAY);
  useEffect(() => {
    if (typed.trim() !== q.trim()) onSearch(typed);
  }, [typed]);
  return (
    <form class="search" role="search" onSubmit={(e) => (e.preventDefault(), onSearch(text))}>
      <input
        class="input" type="search" enterkeyhint="search" placeholder="Search captions, tags and folders" aria-label="Search" maxLength={200}
        autocomplete="off" autocapitalize="off" spellcheck={false} value={text} onInput={(e) => setText((e.target as HTMLInputElement).value)}
      />
    </form>
  );
}

export function Timeline({ user }: { user: User }) {
  const { search } = useLocation();
  const { filters, photo: openId } = useMemo(() => parseSearch(search), [search]);
  const key = apiQuery(filters);
  const back = kept && kept.key === key && Date.now() - kept.at < KEEP_MS ? kept : null;
  const [data, setData] = useState<Loaded>(back ? back.data : { photos: [], next: null, loading: true, error: "" });
  const [open, setOpen] = useState(false);
  const [view, setView] = useState({ width: 0, height: 0, top: back ? back.top : 0 });
  // The key whose pages are shown, and the offset still to scroll to once the grid has its height.
  const shown = useRef<string | null>(back ? key : null);
  const restore = useRef<number | null>(back ? back.top : null);
  const latest = useRef({ key, data, top: view.top });
  latest.current = { key, data, top: view.top };
  const box = useRef<HTMLDivElement>(null);
  const generation = useRef(0);
  // The tile the open photo was tapped in: only the picture opened from it grows out of it.
  const origin = useRef<{ id: number; rect: DOMRect } | null>(null);

  const fetchPage = async (cursor: string | null, replace: boolean) => {
    const mine = replace ? ++generation.current : generation.current;
    setData((d) => ({ ...(replace ? { photos: [], next: null } : d), loading: true, error: "" }));
    try {
      const r = await api<PhotosResponse>("GET", `/api/photos?${key}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      if (mine !== generation.current) return;
      setData((d) => ({ photos: replace ? r.photos : [...d.photos, ...r.photos], next: r.nextCursor, loading: false, error: "" }));
    } catch (e) {
      if (mine === generation.current) setData((d) => ({ ...d, loading: false, error: errorMessage(e) }));
    }
  };

  useEffect(() => {
    if (shown.current === key) return;
    shown.current = key;
    void fetchPage(null, true);
    box.current?.scrollTo(0, 0);
  }, [key]);

  // On leaving, keep what is loaded (not a page still in flight).
  useEffect(
    () => () => {
      const l = latest.current;
      kept = l.data.photos.length ? { key: l.key, data: { ...l.data, loading: false, error: "" }, top: l.top, at: Date.now() } : null;
    },
    [],
  );

  // The grid's size, and where it is scrolled.
  useEffect(() => {
    const el = box.current!;
    const measure = () => setView((v) => ({ ...v, width: el.clientWidth, height: el.clientHeight }));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const inner = Math.max(0, view.width - 2 * GAP);
  const target = view.width < 600 ? 110 : view.width < 1200 ? 160 : 200;
  const { items, height } = useMemo(() => layout(data.photos, inner, target, GAP), [data.photos, inner, target]);

  useEffect(() => {
    if (restore.current === null || !height) return;
    box.current?.scrollTo(0, restore.current);
    restore.current = null;
  }, [height]);

  const wantMore = data.next !== null && !data.loading && !data.error && view.top + view.height + PREFETCH > height;
  useEffect(() => {
    if (wantMore) void fetchPage(data.next, false);
  }, [wantMore, data.next]);

  const from = firstVisible(items, view.top - OVERSCAN);
  const visible: typeof items = [];
  for (let i = from; i < items.length && items[i].top < view.top + view.height + OVERSCAN; i++) visible.push(items[i]);

  const select = (index: number, rect: DOMRect) => {
    origin.current = { id: data.photos[index].id, rect };
    setOpen(true);
    navigate(timelineUrl(filters, data.photos[index].id));
  };
  const setFilters = (f: Filters) => navigate(timelineUrl(f), true);
  const setQuery = (q: string) => navigate(timelineUrl({ ...filters, q }), true);

  return (
    <div class="screen wide">
      <header class="bar">
        <h1>Photos</h1>
        <FilterPanel filters={filters} onChange={setFilters} />
        <a class="btn small" href="/people" onClick={go("/people")}>
          People
        </a>
        <a class="btn small" href="/status" onClick={go("/status")}>
          Status
        </a>
        <a class="btn small" href="/account" onClick={go("/account")}>
          {user.name}
        </a>
      </header>
      <SearchBox q={filters.q} onSearch={setQuery} />
      <SelectedPeople filters={filters} onChange={setFilters} />
      <div
        class="scroll grid"
        ref={box}
        onScroll={(e) => {
          const top = (e.currentTarget as HTMLElement).scrollTop;
          setView((v) => (Math.abs(v.top - top) < 1 ? v : { ...v, top }));
        }}
      >
        <div style={{ height: `${height}px`, position: "relative", margin: `0 ${GAP}px` }}>
          {visible.map((it) =>
            it.kind === "header" ? (
              <h2 class="month" key={`h${it.top}`} style={{ transform: `translateY(${it.top}px)`, height: `${it.height}px` }}>
                {it.label}
              </h2>
            ) : (
              <div key={`r${it.top}`}>
                {it.tiles.map((t) => (
                  <Tile key={data.photos[t.index].id} photo={data.photos[t.index]} x={t.x} y={it.top} w={t.w} h={it.height} onOpen={(rect) => select(t.index, rect)} />
                ))}
              </div>
            ),
          )}
        </div>
        <div class="grid-end">
          {data.error && (
            <>
              <p class="error">{data.error}</p>
              <button class="btn" onClick={() => void fetchPage(data.next, data.photos.length === 0)}>
                Retry
              </button>
            </>
          )}
          {data.loading && !data.error && <p class="muted">Loading...</p>}
          {!data.loading && !data.error && data.photos.length === 0 && (
            <p class="muted">{hasFilters(filters) || filters.q.trim() ? "No photos match." : "No photos yet. Link Dropbox from the account screen and wait for the first crawl."}</p>
          )}
        </div>
      </div>
      {openId !== null && (
        <Lightbox
          user={user}
          id={openId}
          photos={data.photos}
          hasMore={data.next !== null}
          loadMore={() => data.next && !data.loading && void fetchPage(data.next, false)}
          from={origin.current?.id === openId ? origin.current.rect : null}
          onMove={(id) => ((origin.current = null), navigate(timelineUrl(filters, id), true))}
          onSearch={(q) => (setOpen(false), navigate(timelineUrl({ ...filters, q })))}
          onClose={() => (open ? (setOpen(false), history.back()) : navigate(timelineUrl(filters), true))}
        />
      )}
    </div>
  );
}
