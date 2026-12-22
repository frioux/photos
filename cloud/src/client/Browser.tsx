import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { SmartMark, FacesResponse, PersonFace, PersonSummary, PhotoRow, PhotosResponse, SmartTag, SmartView, User } from "../shared/types";
import { hiddenTag, smartNoTag, smartTagId, smartYesTag } from "../shared/types";
import { ChooseAlbum } from "./AlbumPicker";
import { SaveAsAlbum } from "./AlbumForm";
import { addToAlbum, removeFromAlbum } from "./albums";
import { api, errorMessage } from "./api";
import { Chips } from "./Chips";
import { ALBUM, apiQuery, browseUrl, hasFilters, mapUrl, parseSearch, PERSON, PHOTOS, restsOnPeopleOrTags, withTag } from "./filters";
import type { Filters } from "./filters";
import { firstVisible, layout, ratio } from "./layout";
import { Lightbox } from "./Lightbox";
import { choosePicture, offerRestore } from "./merge";
import { faceUrl, forgetPeople, loadPeople, thumbUrl } from "./people";
import { PersonList } from "./PeoplePicker";
import { SmartName, Sparkle, useSmartNames } from "./SmartName";
import { leaves, withQuery } from "./smartState";
import { answerCount, changeTags, markSmart, useSmartTags } from "./tags";
import { TeachBanner, TeachBar } from "./Teach";
import { TagList } from "./TagPicker";
import { restoredCount, trashPhotos, useRestored } from "./trash";
import { clock } from "./format";
import { Popover } from "./Popover";
import { go, navigate, useLocation } from "./router";
import { FIELDS, SearchBox } from "./SearchBox";
import { warm } from "./warm";

// Rows are drawn this far (px) above and below the viewport. The pictures of the rows below those, this many viewports
// more, are loaded into the browser's cache (a flick on a phone outruns the drawn rows), and the next page of the list is
// asked for this far (px) before they run out.
const OVERSCAN = 1200;
const WARM_VIEWS = 3;
const PREFETCH = 1200;
const GAP = 4;
const EPOCH = "1970-01-01T00:00:00Z";

interface Loaded {
  // What the pages are of: photos, or the faces on them (then `photos` are the photos those faces are on).
  faceMode: boolean;
  // The screen, mode and filters they were asked for; a page is only added to pages of the same.
  for: string;
  photos: PhotoRow[];
  faces: PersonFace[];
  next: string | null;
  loading: boolean;
  error: string;
}

// The pages and scroll offset of the last list shown, so People and back lands where you were. Dropped after
// KEEP_MS (photos change under it, and a long list is a lot of memory) and when the screen, mode or filters differ. The
// last KEPT_LISTS are kept, by key, so that a person's page opened from the timeline does not push the timeline out.
const KEEP_MS = 5 * 60_000;
// The most face ids one correction request takes (the server's limit).
const CORRECTION_IDS = 500;
// `bin` is the count of restores when it was kept: after a restore the photos it lacks are loaded again.
const KEPT_LISTS = 3;
// How long the notice with Undo for photos put in an album stays.
const NOTICE_MS = 12_000;
// `answers` is the same for a smart tag's lists and the answers given.
const kept = new Map<string, { data: Loaded; top: number; at: number; bin: number; answers: number }>();

const place = (x: number, y: number, w: number, h: number) => ({ transform: `translate(${x}px, ${y}px)`, width: `${w}px`, height: `${h}px` });

// Only one video plays its hover preview at a time: a tile that starts one stops the one before.
let stopPreview: (() => void) | null = null;
const HOVER_MS = 150;
// A preview is for a mouse over a tile: never on a touch screen, and not for people who ask for less motion.
const hoverable = () => matchMedia("(hover: hover) and (pointer: fine)").matches && !matchMedia("(prefers-reduced-motion: reduce)").matches;

// While choosing photos a tap marks the tile instead of opening the photo. `smart` is choosing to answer for a smart tag,
// which looks different; `answer` is the answer the photo already has while teaching one. `guess` names the smart tags
// for which the photo is here only as a suggestion.
function Tile({ photo, x, y, w, h, choosing, on, smart, answer, guess, onOpen }: {
  photo: PhotoRow; x: number; y: number; w: number; h: number; choosing: boolean; on: boolean; smart: boolean; answer?: "yes" | "no"; guess?: string; onOpen: (from: DOMRect) => void;
}) {
  const pic = photo.thumbState === "done";
  const video = photo.kind === "video";
  const [previewing, setPreviewing] = useState(false);
  const timer = useRef(0);
  const off = useRef(() => {
    clearTimeout(timer.current);
    setPreviewing(false);
  }).current;
  useEffect(() => () => {
    clearTimeout(timer.current);
    if (stopPreview === off) stopPreview = null;
  }, []);
  const enter = () => {
    if (!video || !photo.preview || !hoverable()) return;
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      stopPreview?.();
      stopPreview = off;
      setPreviewing(true);
    }, HOVER_MS);
  };
  return (
    <button
      class={`tile${on ? " on" : ""}${smart ? " smartpick" : ""}`} style={place(x, y, w, h)} onClick={(e) => onOpen(e.currentTarget.getBoundingClientRect())}
      aria-label={answer ? `${photo.path}, answered ${answer}` : guess ? `${photo.path}, suggested for ${guess}, not answered` : photo.path}
      aria-pressed={choosing ? on : undefined} onMouseEnter={enter} onMouseLeave={off}
    >
      {pic ? (
        <img src={thumbUrl(photo, "sm")} data-photo={photo.id} decoding="async" alt="" draggable={false} onError={(e) => ((e.currentTarget as HTMLElement).style.visibility = "hidden")} />
      ) : (
        <span class="ph">{video ? "" : photo.thumbState === "pending" ? "..." : "no preview"}</span>
      )}
      {previewing && (
        <video
          src={thumbUrl(photo, "preview")} muted loop playsInline autoplay preload="auto" disablePictureInPicture
          ref={(v) => {
            if (v) {
              v.muted = true;
              void v.play().catch(() => undefined);
            }
          }}
          onError={off}
        />
      )}
      {video && <span class="badge">&#9654; {photo.duration !== null ? clock(photo.duration) : "video"}</span>}
      {on && !smart && <span class="badge tick">&#10003;</span>}
      {answer && <span class={`answered ${answer}`}>{answer === "yes" ? "\u2713" : "\u2715"}</span>}
      {guess && !answer && (
        <span class="maybe">
          <Sparkle />
        </span>
      )}
    </button>
  );
}

// A face crop; a tick marks one a person placed. While choosing faces a tap marks it instead of opening its photo.
function FaceTile({ face, x, y, size, choosing, on, onTap }: {
  face: PersonFace; x: number; y: number; size: number; choosing: boolean; on: boolean; onTap: (from: DOMRect) => void;
}) {
  return (
    <button
      class={`tile${on ? " on" : ""}`} style={place(x, y, size, size)} onClick={(e) => onTap(e.currentTarget.getBoundingClientRect())}
      aria-pressed={choosing ? on : undefined} aria-label={choosing ? "Select this face" : "Open this photo"}
    >
      <img src={faceUrl(face.id)} decoding="async" alt="" draggable={false} onError={(e) => ((e.currentTarget as HTMLElement).style.visibility = "hidden")} />
      {face.assignedBy === "user" && <span class="badge tick">&#10003;</span>}
    </button>
  );
}

// One way of browsing, with the same search, filters, grid and lightbox on every screen. It lists photos, or the faces
// on them (`faces`, whose default is the screen's), under the filters in the URL; `person` pins the faces (and photos)
// to one person. `children` are the screen's own tools and scroll with the grid, above it. `version` loads the list
// again when it changes; `onChanged` is told when a correction changed who the faces are, or photos left an album.
// `album` pins the list to an album's photos (oldest first unless the URL says otherwise) and says whether it is a simple
// one, where photos can be taken out and any photo made the cover. `smart` pins the list to one view of a smart tag (its
// page, where choosing and the lightbox answer for it, and a photo whose answer no longer fits leaves). `teach` is the
// library with every tap choosing a photo to answer for. `empty` says why there is nothing, and when `refresh` changes an
// empty list is loaded again.
export function Browser({ user, base, facesDefault, person, personName, album, smart, teach, title, version = 0, onChanged, empty, refresh = "", children }: {
  user: User;
  base: string;
  facesDefault: boolean;
  person?: number;
  album?: { id: number; simple: boolean };
  smart?: { tag: SmartTag; view: SmartView };
  teach?: { tag: SmartTag; setup: boolean };
  empty?: ComponentChildren;
  refresh?: string;
  personName?: string | null;
  title: string;
  version?: number;
  onChanged?: () => void;
  children?: ComponentChildren;
}) {
  const d = album ? ALBUM : facesDefault ? PERSON : PHOTOS;
  const edit = user.role !== "viewer";
  const { search } = useLocation();
  const { filters: parsed, faces, photo: openId } = useMemo(() => parseSearch(search, d), [search, d]);
  const filters = useMemo(
    () => (album ? { ...parsed, album: album.id } : smart ? { ...parsed, smart: [{ id: smart.tag.id, view: smart.view }] } : parsed),
    [parsed, album?.id, smart?.tag.id, smart?.view],
  );
  const smartTags = useSmartTags();
  const smartName = useSmartNames();
  // One smart tag's suggestions alone are by likelihood, so not sorted nor laid out by date.
  const ranked = filters.smart.length === 1 && filters.smart[0].view === "suggested";
  // Whether answers given may change what this list holds: it, or its album, may be filtered by a smart tag.
  const restsOnAnswers = filters.smart.length > 0 || filters.album !== null;
  const query = apiQuery(filters, person);
  const key = `${base}|${faces ? "faces" : "photos"}|${query}`;
  const shownKey = `${key}#${version}`;
  const k = kept.get(shownKey);
  const back = k && k.bin === restoredCount() && (!restsOnAnswers || k.answers === answerCount()) && Date.now() - k.at < KEEP_MS ? k : null;
  const [data, setData] = useState<Loaded>(
    back ? { ...back.data, for: shownKey } : { faceMode: faces, for: shownKey, photos: [], faces: [], next: null, loading: true, error: "" },
  );
  const [open, setOpen] = useState(false);
  const [menu, setMenu] = useState(false);
  const [view, setView] = useState({ width: 0, height: 0, top: back ? back.top : 0, offset: 0 });
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [picking, setPicking] = useState(false);
  const [tagging, setTagging] = useState(false);
  // The box that answers for the selection from the ordinary list, and the smart tag chosen in it.
  const [marking, setMarking] = useState(false);
  const [teachId, setTeachId] = useState<number | null>(null);
  const teaching = smartTags.find((t) => t.id === teachId) ?? (smartTags.length === 1 ? smartTags[0] : undefined);
  // While teaching: the answers the photos already have (null until read), and whether one is being saved.
  const [answered, setAnswered] = useState<Map<number, "yes" | "no"> | null>(null);
  const [answering, setAnswering] = useState(false);
  const choosing = teach !== undefined || selecting;
  const [albuming, setAlbuming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [people, setPeople] = useState<PersonSummary[]>([]);
  const [actionError, setActionError] = useState("");
  // The key whose pages are shown, and the offset still to scroll to once the grid has its height.
  const shown = useRef<string | null>(back ? shownKey : null);
  const restore = useRef<number | null>(back ? back.top : null);
  const latest = useRef({ key: shownKey, data, top: view.top });
  latest.current = { key: shownKey, data, top: view.top };
  const box = useRef<HTMLDivElement>(null);
  const head = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const generation = useRef(0);
  // The tile the open photo was tapped in: only the picture opened from it grows out of it.
  const origin = useRef<{ id: number; rect: DOMRect } | null>(null);
  const hasHead = children != null;
  // A face or a tag was changed in the lightbox: the list is loaded again once the lightbox is closed, so that the open
  // photo keeps its neighbours, and only when faces or tags decide what is listed.
  const corrected = useRef(false);
  // Photos were put in this album or taken out of it in the lightbox: the list is loaded again once it is closed.
  const albumChanged = useRef(false);

  // `cover` (a reload after a correction) keeps the list on screen until the new one is in, and loads pages until it
  // is as long as the one it replaces, so that the grid keeps its height and the scroll position.
  const pageInFlight = useRef(false);
  const fetchPage = async (cursor: string | null, replace: boolean, cover = 0) => {
    // Two asks for the next page in one render are one request; a reload replaces whatever is in flight.
    if (!replace && pageInFlight.current) return;
    pageInFlight.current = true;
    const mine = replace ? ++generation.current : generation.current;
    setData((d) => ({ ...(replace && !cover ? { faceMode: faces, for: shownKey, photos: [], faces: [], next: null } : d), loading: true, error: "" }));
    try {
      const get = async (c: string | null) => {
        const url = `/api/${faces ? "faces" : "photos"}?${cover ? apiQuery(filters, person, Math.min(Math.max(cover, 200), 500)) : query}${c ? `&cursor=${encodeURIComponent(c)}` : ""}`;
        return faces ? await api<FacesResponse>("GET", url) : { ...(await api<PhotosResponse>("GET", url)), faces: [] };
      };
      let r = await get(cursor);
      const got: { photos: PhotoRow[]; faces: PersonFace[] } = { photos: r.photos, faces: r.faces };
      while (cover && r.nextCursor && (faces ? got.faces : got.photos).length < cover) {
        if (mine !== generation.current) return;
        r = await get(r.nextCursor);
        got.photos = [...got.photos, ...r.photos];
        got.faces = [...got.faces, ...r.faces];
      }
      if (mine !== generation.current) return;
      setData((d) => {
        const old: { photos: PhotoRow[]; faces: PersonFace[] } = replace ? { photos: [], faces: [] } : d;
        // A photo's faces may straddle two pages, and then both carry the photo.
        const seen = new Set<number>(old.photos.map((p) => p.id));
        const fseen = new Set<number>(old.faces.map((f) => f.id));
        return {
          faceMode: faces, for: shownKey, photos: [...old.photos, ...got.photos.filter((p) => !seen.has(p.id) && seen.add(p.id))],
          faces: [...old.faces, ...got.faces.filter((f) => !fseen.has(f.id) && fseen.add(f.id))], next: r.nextCursor, loading: false, error: "",
        };
      });
    } catch (e) {
      // A reload that failed leaves nothing listed: what was shown is out of date, and Retry loads it all again.
      if (mine === generation.current) setData((d) => ({ ...d, ...(cover ? { photos: [], faces: [], next: null } : {}), loading: false, error: errorMessage(e) }));
    } finally {
      // A request overtaken by a reload leaves the flag to the reload.
      if (mine === generation.current) pageInFlight.current = false;
    }
  };
  // Loads the list again where it is: what is shown stays until the new list is in.
  const reload = () => {
    const l = latest.current.data;
    void fetchPage(null, true, faces ? l.faces.length : l.photos.length);
  };

  useEffect(() => {
    if (shown.current === shownKey) return;
    shown.current = shownKey;
    setSelected(new Set());
    setPicking(false);
    if (!faces) setSelecting(false);
    void fetchPage(null, true);
    box.current?.scrollTo(0, 0);
  }, [shownKey]);

  // Photos were brought back from the bin: they belong in this list somewhere, so it is loaded again.
  const restored = useRestored();
  const seenRestored = useRef(restored);
  useEffect(() => {
    if (seenRestored.current === restored) return;
    seenRestored.current = restored;
    reload();
  }, [restored]);

  const seenRefresh = useRef(refresh);
  useEffect(() => {
    if (seenRefresh.current === refresh) return;
    seenRefresh.current = refresh;
    if (!latest.current.data.photos.length && !latest.current.data.loading) reload();
  }, [refresh]);

  // Which photos are already answered: every one, a page at a time. They are given by hand, so there are never many.
  useEffect(() => {
    if (!teach) return;
    let live = true;
    void (async () => {
      const found = new Map<number, "yes" | "no">();
      try {
        for (const view of ["yes", "no"] as const) {
          let cursor: string | null = null;
          do {
            const r: PhotosResponse = await api("GET", `/api/photos?limit=500&excluded=1&smart=${teach.tag.id}:${view}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
            for (const p of r.photos) found.set(p.id, view);
            cursor = r.nextCursor;
          } while (cursor && live);
        }
        if (live) setAnswered(found);
      } catch (e) {
        if (live) setActionError(errorMessage(e));
      }
    })();
    return () => void (live = false);
  }, [teach?.tag.id, restored]);

  // Choosing is of faces or of photos, not both: switching what is listed ends it.
  useEffect(() => setSelecting(false), [faces]);
  useEffect(() => void (selecting || (setTagging(false), setAlbuming(false))), [selecting]);

  useEffect(() => {
    if (openId !== null) return;
    // (A smart tag's own page drops what an answer moves out, and keeps its order.)
    const stale = albumChanged.current || (corrected.current && (faces || person !== undefined || restsOnPeopleOrTags(filters) || (!smart && restsOnAnswers)));
    albumChanged.current = corrected.current = false;
    if (!stale) return;
    onChanged?.();
    reload();
  }, [openId]);

  // On leaving, keep what is loaded (not a page still in flight).
  useEffect(
    () => () => {
      const l = latest.current;
      kept.delete(l.key);
      if (!l.data.photos.length) return;
      const entry = { data: { ...l.data, loading: false, error: "" }, top: l.top, at: Date.now(), bin: restoredCount(), answers: answerCount() };
      kept.set(l.key, entry);
      setTimeout(() => kept.get(l.key) === entry && kept.delete(l.key), KEEP_MS);
      if (kept.size > KEPT_LISTS) kept.delete(kept.keys().next().value!);
    },
    [],
  );

  // The scroller's size, where it is scrolled, and where the grid starts in it (the screen's tools are above it).
  useEffect(() => {
    const el = box.current!;
    const measure = () =>
      // (The observer can fire once more while the screen is being taken down.)
      grid.current &&
      setView((v) => {
        const m = { width: el.clientWidth, height: el.clientHeight, offset: grid.current!.offsetTop };
        return v.width === m.width && v.height === m.height && v.offset === m.offset ? v : { ...v, ...m };
      });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    if (head.current) ro.observe(head.current);
    return () => ro.disconnect();
  }, [hasHead]);

  const inner = Math.max(0, view.width - 2 * GAP);
  const size = view.width < 600 ? 0 : view.width < 1200 ? 1 : 2;
  const target = (data.faceMode ? [92, 130, 160] : [110, 160, 200])[size];
  const { items, height } = useMemo(() => {
    // A face is grouped by the month of its photo.
    const at = new Map(data.photos.map((p) => [p.id, p.sortAt]));
    const boxes = data.faceMode ? data.faces.map((f) => ({ sortAt: at.get(f.photoId) ?? EPOCH, ratio: 1 })) : data.photos.map((p) => ({ sortAt: p.sortAt, ratio: ratio(p) }));
    return layout(boxes, inner, target, GAP, !ranked);
  }, [data.photos, data.faces, data.faceMode, inner, target, ranked]);

  useEffect(() => {
    // Wait for the real measurement: until the columns have a width every row is 0 high and the offset would be clamped.
    if (restore.current === null || !view.width || !height) return;
    box.current?.scrollTo(0, restore.current);
    restore.current = null;
  }, [height, view.width]);

  // Where the viewport is in the grid's own coordinates.
  const top = view.top - view.offset;
  const ahead = OVERSCAN + WARM_VIEWS * view.height;
  const wantMore = data.next !== null && data.for === shownKey && !data.loading && !data.error && top + view.height + ahead + PREFETCH > height;
  useEffect(() => {
    if (wantMore) void fetchPage(data.next, false);
  }, [wantMore, data.next]);

  const from = firstVisible(items, top - OVERSCAN);
  const visible: typeof items = [];
  for (let i = from; i < items.length && items[i].top < top + view.height + OVERSCAN; i++) visible.push(items[i]);

  // Each time a row is drawn at the bottom, the rows to warm are those below it.
  const below = from + visible.length;
  useEffect(() => {
    if (!view.width || (navigator as { connection?: { saveData?: boolean } }).connection?.saveData) return;
    const urls: string[] = [];
    for (let i = below; i < items.length && items[i].top < top + view.height + ahead; i++) {
      const it = items[i];
      if (it.kind === "header") continue;
      for (const t of it.tiles) {
        if (data.faceMode) urls.push(faceUrl(data.faces[t.index].id));
        else if (data.photos[t.index].thumbState === "done") urls.push(thumbUrl(data.photos[t.index], "sm"));
      }
    }
    warm(urls);
  }, [items, below, view.width, view.height]);
  useEffect(() => () => warm([]), []);

  // An album's own screen has its album in the path, not the query, as a smart tag's page has its filter. What is in
  // every URL of the screen is the smart tag's view, or that the teaching is part of setting up.
  const keep = smart ? (smart.view === "suggested" ? "" : `view=${smart.view}`) : teach?.setup ? "setup=1" : "";
  const url = (f: Filters, photo: number | null = null, mode = faces) =>
    withQuery(browseUrl(base, d, album ? { ...f, album: null } : smart ? { ...f, smart: [] } : f, mode, photo), keep);
  const openPhoto = (photoId: number, rect: DOMRect) => {
    origin.current = { id: photoId, rect };
    setOpen(true);
    navigate(url(filters, photoId));
  };
  const setFilters = (f: Filters) => navigate(url(f), true);
  const toggle = (id: number) =>
    setSelected((s) => {
      const n = new Set(s);
      if (!n.delete(id)) n.add(id);
      return n;
    });

  useEffect(() => {
    if (picking) loadPeople(true).then((r) => setPeople(r.people)).catch((e) => setActionError(errorMessage(e)));
  }, [picking]);

  // Each body corrects the faces it names, in requests of at most CORRECTION_IDS (the server's limit). Afterwards the
  // people are asked for again and the list is loaded again. When a request fails, the faces of the ones before it are
  // corrected: the list is loaded again, and only the faces not yet corrected stay selected.
  const acting = useRef(false);
  const act = async (bodies: Record<string, unknown>[]) => {
    if (acting.current) return;
    acting.current = true;
    try {
      await correct(bodies);
    } finally {
      acting.current = false;
    }
  };
  const correct = async (bodies: Record<string, unknown>[]) => {
    setActionError("");
    const done = new Set<number>();
    let error = "";
    try {
      for (const first of bodies) {
        let body = first;
        const ids = body.ids as number[];
        for (let i = 0; i < ids.length; i += CORRECTION_IDS) {
          const chunk = ids.slice(i, i + CORRECTION_IDS);
          const r = await api<{ person: { id: number } | null }>("PATCH", "/api/faces", { ...body, ids: chunk });
          // A new person is made by the first request; the rest of the faces go to that person, not to a namesake.
          if (body.newPerson !== undefined && r.person) body = { personId: r.person.id };
          chunk.forEach((id) => done.add(id));
        }
      }
    } catch (e) {
      error = errorMessage(e);
    }
    if (error) setActionError(error);
    if (!done.size) return;
    forgetPeople();
    if (error) setSelected((s) => new Set([...s].filter((i) => !done.has(i))));
    else {
      setSelected(new Set());
      setSelecting(false);
      setPicking(false);
    }
    onChanged?.();
    reload();
  };
  const setAsPicture = async () => {
    setActionError("");
    try {
      await choosePicture(person!, [...selected][0]);
    } catch (e) {
      setActionError(errorMessage(e));
      return;
    }
    setSelected(new Set());
    setSelecting(false);
    onChanged?.();
    reload();
  };
  // Photos put in the bin leave the list at once, without loading it again. The bin offers the one Undo.
  const dropPhotos = (gone: number[]) => {
    const out = new Set(gone);
    setData((d) => ({ ...d, photos: d.photos.filter((p) => !out.has(p.id)), faces: d.faces.filter((f) => !out.has(f.photoId)) }));
    setSelected((s) => new Set([...s].filter((i) => !out.has(i))));
  };
  const deleteSelected = async () => {
    setActionError("");
    const { done, error } = await trashPhotos([...selected]);
    dropPhotos(done);
    if (error) return setActionError(error);
    setSelecting(false);
  };
  // Tags are added to the selection from the picker; with one visible tag in the filter, that tag can be taken off it
  // (the photos then leave the list, which the filter needs it for).
  const filterTag = filters.tags.filter((t) => !hiddenTag(t)).length === 1 ? filters.tags.find((t) => !hiddenTag(t))! : null;
  const tagSelected = async (change: { add?: string[]; remove?: string[] }) => {
    setActionError("");
    setTagging(false);
    const { done, error } = await changeTags([...selected], change);
    if (change.remove) dropPhotos(done);
    if (error) return setActionError(error);
    setSelected(new Set());
    setSelecting(false);
  };
  // Whether a photo given this mark for this smart tag leaves the list: it is the smart tag's, or filtered by a mark's tag.
  const marksLeave = (id: number, mark: SmartMark) =>
    filters.smart.some((s) => s.id === id && leaves(s.view, mark)) ||
    filters.tags.some((t) => smartTagId(t) === id && t !== (mark === "yes" ? smartYesTag(id) : mark === "no" ? smartNoTag(id) : ""));
  // Answers for the selection for a smart tag, or takes the answer off.
  const markSelected = async (id: number, mark: SmartMark) => {
    setActionError("");
    setMarking(false);
    setAnswering(true);
    const { done, error } = await markSmart([...selected], id, mark);
    setAnswering(false);
    if (marksLeave(id, mark)) dropPhotos(done);
    // What stays may have changed its badge, and a cleared answer may have left: the list is asked again.
    if (!smart && restsOnAnswers && done.length) {
      onChanged?.();
      reload();
    }
    if (teach) {
      setAnswered((a) => {
        const next = new Map(a);
        for (const photo of done) mark === null ? next.delete(photo) : next.set(photo, mark);
        return next;
      });
      // Teaching goes on; what was not saved stays chosen.
      const saved = new Set(done);
      setSelected((s) => new Set([...s].filter((i) => !saved.has(i))));
    }
    if (error) return setActionError(error);
    if (teach) return;
    setSelected(new Set());
    setSelecting(false);
  };
  const cancelSelecting = () => (setSelecting(false), setSelected(new Set()), setTagging(false), setMarking(false));
  // Puts the selection in a simple album, or in a new one named so (then that album opens). The notice can take them out again.
  const albumSelected = async (target: number | string, name: string) => {
    setActionError("");
    setAlbuming(false);
    const picked = [...selected];
    const r = await addToAlbum(target, picked);
    if (r.error) setActionError(r.error);
    if (!r.done.length || r.album === null) return;
    setSelected(new Set());
    setSelecting(false);
    if (typeof target === "string") return navigate(`/albums/${r.album}`);
    const to = r.album;
    offerRestore(`Added ${r.done.length.toLocaleString()} ${r.done.length === 1 ? "photo" : "photos"} to ${name}`, async () => void (await removeFromAlbum(to, r.done, true)), NOTICE_MS);
  };
  // Takes the selection out of this album (an album with a filter hides them); they leave the list. The notice can bring them back.
  const unalbum = async () => {
    setActionError("");
    const to = album!.id;
    const { done, error } = await removeFromAlbum(to, [...selected]);
    dropPhotos(done);
    if (done.length) {
      onChanged?.();
      offerRestore(
        `Removed ${done.length.toLocaleString()} ${done.length === 1 ? "photo" : "photos"} from ${title}`,
        async () => {
          if ((await addToAlbum(to, done)).done.length) (onChanged?.(), reload());
        },
        NOTICE_MS,
      );
    }
    if (error) return setActionError(error);
    setSelecting(false);
  };
  const setAsCover = async () => {
    setActionError("");
    try {
      await api("PATCH", `/api/albums/${album!.id}`, { coverPhotoId: [...selected][0] });
    } catch (e) {
      return setActionError(errorMessage(e));
    }
    setSelected(new Set());
    setSelecting(false);
  };
  const ids = [...selected];
  // "Save as album" is for the timeline with something to save, or being set to an album's filter.
  const saveable = edit && base === "/" && !faces && filters.album === null && (hasFilters(filters) || filters.q.trim() !== "" || filters.editing !== null);
  // Confirm the chosen faces for the pinned person; with none pinned, where they already are (a face nobody has is skipped).
  const confirm = () => {
    if (person !== undefined) return void act([{ ids, personId: person }]);
    const by = new Map<number, number[]>();
    for (const f of data.faces) if (selected.has(f.id) && f.personId !== null) by.set(f.personId, [...(by.get(f.personId) ?? []), f.id]);
    void act([...by].map(([personId, faceIds]) => ({ ids: faceIds, personId })));
  };
  const confirmable = person !== undefined ? selected.size : data.faces.filter((f) => selected.has(f.id) && f.personId !== null).length;

  return (
    <div class={`screen wide${smart || teach ? " smartscreen" : ""}`}>
      {teach ? (
        <TeachBanner tag={teach.tag} setup={teach.setup} />
      ) : smart ? (
        <header class="bar">
          <a class="btn small" href="/smart" onClick={go("/smart")}>
            Smart tags
          </a>
          <h1>Smart tag</h1>
          {edit && !selecting && (
            <button class="btn small" disabled={data.photos.length === 0} onClick={() => (setActionError(""), setSelecting(true))}>
              Select
            </button>
          )}
        </header>
      ) : (
        <header class="bar">
          <h1>{title}</h1>
          {!selecting && (
            <a class="btn small" href={mapUrl(filters, person)} onClick={go(mapUrl(filters, person))}>
              Map
            </a>
          )}
          {edit && !selecting && (
            <button class="btn small" disabled={(faces ? data.faces : data.photos).length === 0} onClick={() => (setActionError(""), setSelecting(true))}>
              Select
            </button>
          )}
          <button class="btn small" aria-label="More" aria-expanded={menu} onClick={() => setMenu(!menu)}>
            &hellip;
          </button>
          {menu && (
            <Popover onClose={() => setMenu(false)}>
              <div class="stack">
                <a class="btn" href="/people" onClick={go("/people")}>
                  People
                </a>
                <a class="btn" href="/albums" onClick={go("/albums")}>
                  Albums
                </a>
                <a class="btn" href="/smart" onClick={go("/smart")}>
                  Smart tags
                </a>
                {saveable && (
                  <button class="btn" onClick={() => (setMenu(false), setSaving(true))}>
                    {filters.editing !== null ? "Update album" : "Save as album"}
                  </button>
                )}
                {edit && (
                  <a class="btn" href="/trash" onClick={go("/trash")}>
                    Recently deleted
                  </a>
                )}
                <a class="btn" href="/status" onClick={go("/status")}>
                  Status
                </a>
                <a class="btn" href="/account" onClick={go("/account")}>
                  {user.name}
                </a>
              </div>
            </Popover>
          )}
        </header>
      )}
      {!smart && <SearchBox filters={filters} fields={FIELDS} placeholder="Search captions, tags and folders" onChange={setFilters} />}
      {saving && <SaveAsAlbum filters={filters} onCancel={() => setSaving(false)} />}
      {/* The map is another screen, so teaching does not offer it. */}
      {!smart && (
        <Chips filters={filters} onChange={setFilters} pinned={person} albumPinned={album !== undefined} sort={!ranked} place={!teach}>
          {facesDefault && (
            <button class={`chip${faces ? " primary" : ""}`} aria-pressed={faces} onClick={() => navigate(url(filters, null, !faces), true)}>
              Faces
            </button>
          )}
        </Chips>
      )}
      {selecting && smart && (
        <div class="selbar smartsel">
          <div class="row wrap center-y">
            <span class="grow">
              {selected.size} selected for <SmartName name={smart.tag.name} />
            </span>
          </div>
          <div class="row wrap">
            <button class="btn smart" disabled={!selected.size || answering} onClick={() => void markSelected(smart.tag.id, "yes")}>
              Yes
            </button>
            <button class="btn smartline" disabled={!selected.size || answering} onClick={() => void markSelected(smart.tag.id, "no")}>
              No
            </button>
            <button class="btn smartline" disabled={!selected.size || answering} onClick={() => void markSelected(smart.tag.id, null)}>
              Clear answer
            </button>
          </div>
          <div class="row wrap">
            <button class="btn danger" disabled={!selected.size} onClick={() => void deleteSelected()}>
              Delete
            </button>
            <button class="btn" onClick={cancelSelecting}>
              Cancel
            </button>
          </div>
          {actionError && <p class="error">{actionError}</p>}
        </div>
      )}
      {selecting && !faces && !smart && !teach && (
        <div class="selbar">
          <div class="row wrap center-y">
            <span class="muted grow">{selected.size} selected</span>
            <button class="btn small" disabled={!selected.size} onClick={() => (setMarking(false), setTagging(!tagging))} aria-expanded={tagging}>
              Tag&hellip;
            </button>
            <button class="btn small smartline" disabled={!selected.size} onClick={() => (setTagging(false), setAlbuming(false), setMarking(!marking))} aria-expanded={marking}>
              <Sparkle /> Teach&hellip;
            </button>
            {filterTag !== null && (
              <button class="btn small" disabled={!selected.size} onClick={() => void tagSelected({ remove: [filterTag] })}>
                Remove tag {filterTag}
              </button>
            )}
            <button class="btn small" disabled={!selected.size} onClick={() => setAlbuming(!albuming)} aria-expanded={albuming}>
              Add to album&hellip;
            </button>
            {album && (
              <button class="btn small" disabled={!selected.size} onClick={() => void unalbum()}>
                Remove from album
              </button>
            )}
            {album && (
              <button class="btn small" disabled={selected.size !== 1} onClick={() => void setAsCover()}>
                Use as cover
              </button>
            )}
            <button class="btn small danger" disabled={!selected.size} onClick={() => void deleteSelected()}>
              Delete
            </button>
            <button class="btn small" onClick={cancelSelecting}>
              Cancel
            </button>
          </div>
          {actionError && <p class="error">{actionError}</p>}
          {tagging && (
            <section class="stack pickbox">
              <h2>Tag {selected.size}</h2>
              <TagList create onPick={(tag) => void tagSelected({ add: [tag] })} />
            </section>
          )}
          {marking && (
            <section class="stack teachbox">
              <h2>
                <Sparkle /> Teach a smart tag with {selected.size} {selected.size === 1 ? "photo" : "photos"}
              </h2>
              {smartTags.length === 0 ? (
                <>
                  <p>There are no smart tags yet.</p>
                  <a class="btn smart" href="/smart/new" onClick={go("/smart/new")}>
                    New smart tag
                  </a>
                </>
              ) : (
                <>
                  <div class="choices" role="group" aria-label="Smart tag">
                    {smartTags.map((t) => (
                      <button key={t.id} class="smartchip" aria-pressed={t.id === teaching?.id} onClick={() => setTeachId(t.id)}>
                        <SmartName name={t.name} />
                      </button>
                    ))}
                  </div>
                  <p>{teaching ? `Do they show ${teaching.name}?` : "Choose which one."}</p>
                  <div class="row">
                    <button class="btn smart" disabled={!teaching || !selected.size} onClick={() => void markSelected(teaching!.id, "yes")}>
                      Yes
                    </button>
                    <button class="btn smartline" disabled={!teaching || !selected.size} onClick={() => void markSelected(teaching!.id, "no")}>
                      No
                    </button>
                    <button class="btn smartline" disabled={!teaching || !selected.size} onClick={() => void markSelected(teaching!.id, null)}>
                      Clear answer
                    </button>
                  </div>
                </>
              )}
            </section>
          )}
          {albuming && (
            <section class="stack pickbox">
              <h2>Add {selected.size} to an album</h2>
              <ChooseAlbum exclude={album ? [album.id] : []} onPick={(t, name) => void albumSelected(t, name)} />
            </section>
          )}
        </div>
      )}
      {selecting && faces && (
        <div class="selbar">
          <div class="row wrap center-y">
            <span class="muted grow">{selected.size} selected</span>
            <button class="btn small clip" disabled={!confirmable} onClick={confirm}>
              {person !== undefined && personName ? `This is ${personName}` : "Confirm"}
            </button>
            {person !== undefined && (
              <button class="btn small" disabled={selected.size !== 1} onClick={() => void setAsPicture()}>
                Use as picture
              </button>
            )}
            <button class="btn small" disabled={!selected.size} onClick={() => setPicking(!picking)} aria-expanded={picking}>
              Move to...
            </button>
            <button class="btn small danger" disabled={!selected.size} onClick={() => void act([{ ids, reject: true }])}>
              Not this person
            </button>
            <button class="btn small" onClick={() => (setSelecting(false), setSelected(new Set()), setPicking(false))}>
              Cancel
            </button>
          </div>
          {actionError && <p class="error">{actionError}</p>}
          {picking && (
            <section class="stack pickbox">
              <h2>Move {selected.size} to</h2>
              <PersonList
                people={people}
                exclude={person !== undefined ? [person] : []}
                onPick={(p) => void act([{ ids, personId: p.id }])}
                onNew={(name) => void act([{ ids, newPerson: name }])}
              />
            </section>
          )}
        </div>
      )}
      <div
        class="scroll grid"
        ref={box}
        inert={openId !== null}
        onScroll={(e) => {
          const top = (e.currentTarget as HTMLElement).scrollTop;
          setView((v) => (Math.abs(v.top - top) < 1 ? v : { ...v, top }));
        }}
      >
        {hasHead && (
          <div ref={head} class="pad stack">
            {children}
          </div>
        )}
        <div ref={grid} style={{ height: `${height}px`, position: "relative", margin: `0 ${GAP}px` }}>
          {visible.map((it) =>
            it.kind === "header" ? (
              <h2 class="month" key={`h${it.top}`} style={{ transform: `translateY(${it.top}px)`, height: `${it.height}px` }}>
                {it.label}
              </h2>
            ) : (
              <div key={`r${it.top}`}>
                {it.tiles.map((t) => {
                  if (!data.faceMode) {
                    const p = data.photos[t.index];
                    return (
                      <Tile
                        key={p.id} photo={p} x={t.x} y={it.top} w={t.w} h={it.height} choosing={choosing} on={selected.has(p.id)}
                        smart={smart !== undefined || teach !== undefined} answer={teach ? answered?.get(p.id) : undefined}
                        // A smart tag's page says it for every photo of its suggestions.
                        guess={smart ? undefined : p.suggestedFor?.map(smartName).join(" and ")}
                        onOpen={(rect) => (choosing ? toggle(p.id) : openPhoto(p.id, rect))}
                      />
                    );
                  }
                  const f = data.faces[t.index];
                  return (
                    <FaceTile
                      key={f.id} face={f} x={t.x} y={it.top} size={t.w} choosing={selecting} on={selected.has(f.id)}
                      onTap={(rect) => (selecting ? toggle(f.id) : openPhoto(f.photoId, rect))}
                    />
                  );
                })}
              </div>
            ),
          )}
        </div>
        <div class="grid-end">
          {data.error && (
            <>
              <p class="error">{data.error}</p>
              <button class="btn" disabled={data.loading} onClick={() => void fetchPage(data.next, data.photos.length === 0)}>
                Retry
              </button>
            </>
          )}
          {data.loading && !data.error && <p class="muted">Loading...</p>}
          {!data.loading && !data.error && data.photos.length === 0 && empty}
          {!data.loading && !data.error && data.photos.length === 0 && !empty && (
            <p class="muted">
              {hasFilters({ ...filters, album: null }) || filters.q.trim()
                ? `No ${faces ? "faces" : "photos"} match.`
                : album
                  ? album.simple
                    ? "No photos in this album yet. Select photos on the timeline and add them."
                    : "No photos match this album's filter or were added to it."
                : faces
                  ? "No faces."
                  : "No photos yet. Link Dropbox from the account screen and wait for the first crawl."}
            </p>
          )}
        </div>
      </div>
      {teach && (
        <TeachBar
          tag={teach.tag} chosen={selected.size} answered={[...selected].filter((i) => answered?.has(i)).length}
          video={data.photos.some((p) => p.kind === "video" && selected.has(p.id))} busy={answering || answered === null} error={actionError}
          onAnswer={(mark) => void markSelected(teach.tag.id, mark)} onDone={() => navigate(`/smart/${teach.tag.id}`)}
        />
      )}
      {openId !== null && (
        <Lightbox
          user={user}
          id={openId}
          photos={data.photos}
          hasMore={data.next !== null}
          loadMore={() => data.next && !data.loading && void fetchPage(data.next, false)}
          album={album && { id: album.id, name: title }}
          onChanged={() => (corrected.current = true)}
          onAlbumChanged={() => album && (albumChanged.current = true)}
          onRemoved={dropPhotos}
          marksLeave={marksLeave}
          review={smart && { id: smart.tag.id, name: smart.tag.name, view: smart.view }}
          from={origin.current?.id === openId ? origin.current.rect : null}
          onMove={(id) => ((origin.current = null), navigate(url(filters, id), true))}
          onTag={(tag) => (setOpen(false), navigate(url(withTag(filters, tag))))}
          onClose={() => (open ? (setOpen(false), history.back()) : navigate(url(filters), true))}
        />
      )}
    </div>
  );
}
