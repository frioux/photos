import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { SmartMark, FaceCorrectionResult, FaceRef, PhotoDetail, PhotoFace, PhotoRow, SmartView, User } from "../shared/types";
import { ChooseAlbum } from "./AlbumPicker";
import { addToAlbum, forgetAlbums, removeFromAlbum } from "./albums";
import { api, errorMessage } from "./api";
import { trashPhotos } from "./trash";
import { fitBox } from "./fit";
import { offerRestore } from "./merge";
import { Crop, PersonList, usePeople, useSimilar } from "./PeoplePicker";
import { forgetPeople, thumbUrl } from "./people";
import { browseUrl, DATE_LABELS, noFilters, PHOTOS, withTag } from "./filters";
import { AnswerBar, ReviewStrip, SmartSection } from "./SmartPanels";
import { changeTags, markSmart, useSmartTags } from "./tags";
import { TagList } from "./TagPicker";
import { go, navigate } from "./router";

const SOURCES: Record<string, { label: string; low: boolean }> = {
  media_info: { label: "from the photo's own data", low: false },
  exif_original: { label: "from the photo's own data", low: false },
  exif_digitized: { label: "from the photo's own data", low: false },
  exif_modified: { label: "from the photo's own data", low: false },
  gps: { label: "from the GPS fix", low: false },
  filename: { label: "read from the file name, may be wrong", low: true },
  client_modified: { label: "the file's modified date", low: true },
  modified: { label: "upload date", low: true },
};

// Every date the photo has, as one short line each. Camera times are shown as written (no zone shift) with the zone the
// camera said it was in; the GPS time is UTC; the two file dates are only days.
function dateList(detail: PhotoDetail): [string, string, string][] {
  const { sources, exifOffset } = detail.dates;
  return Object.entries(sources).flatMap(([k, iso]) => {
    if (!iso) return [];
    const dayOnly = k === "client_modified" || k === "modified";
    const text = new Date(iso).toLocaleString(undefined, { timeZone: "UTC", dateStyle: "medium", ...(dayOnly ? {} : { timeStyle: "medium" }) });
    return [[k, DATE_LABELS[k] ?? k, k.startsWith("exif_") && exifOffset ? `${text} ${exifOffset}` : k === "gps" ? `${text} UTC` : text] as [string, string, string]];
  });
}

// A capture time is the camera's wall-clock time written as UTC, so it is shown as is, without a zone shift.
function when(detail: PhotoDetail): string {
  const at = new Date(detail.takenAt ?? detail.serverModified);
  const dateOnly = detail.takenSource === "modified" || detail.takenSource === "client_modified" || detail.takenSource === null;
  return at.toLocaleString(undefined, { timeZone: "UTC", dateStyle: "full", ...(dateOnly ? {} : { timeStyle: "medium" }) });
}

const ZOOM_MS = 220;

// The photo, drawn in one box of the picture's own shape that fits the stage, so the two layers and the faces'
// boxes (`children`, laid over the whole box) cover exactly the same rectangle. The small thumbnail (the grid's own
// URL, so already cached) is the lower layer and shows at once, scaled up; the large one fades in over it when it
// has loaded. The component is keyed by photo, so a load that finishes after moving on lands on nothing. `from` is
// the grid tile's rectangle: the first picture grows out of it. A video is the same box with its player over the
// posters (which are not there while the runner has not made them); a file the browser cannot play leaves the poster and a note.
// `onReady` is told once, when there is something to see: an image loaded and decoded (or failed, or there is none).
// Until then the lightbox keeps this one invisible (`pending`) over the picture it is moving on from (`held`).
function Picture(props: { photo: PhotoRow; alt: string; from: DOMRect | null; pending: boolean; held: boolean; onReady: () => void; children: ComponentChildren }) {
  const { photo, alt, from, pending, held, onReady, children } = props;
  const holder = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const grown = useRef(false);
  const [avail, setAvail] = useState({ w: 0, h: 0 });
  // The small thumbnail's own shape, for a photo whose size is not known (or is stored unrotated).
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [state, setState] = useState<"loading" | "loaded" | "failed">("loading");
  const video = photo.kind === "video";
  const poster = photo.thumbState === "done";
  const [unplayable, setUnplayable] = useState(false);
  const player = useRef<HTMLVideoElement | null>(null);
  // Moving on or closing stops the video and lets go of its download.
  useEffect(
    () => () => {
      const v = player.current;
      if (!v) return;
      v.pause();
      v.removeAttribute("src");
      v.load();
    },
    [],
  );
  useEffect(() => {
    if (held) player.current?.pause();
  }, [held]);

  const ready = useRef(false);
  const settle = () => {
    if (ready.current) return;
    ready.current = true;
    onReady();
  };
  // Decoded before it is shown, so that the swap paints the picture and not an empty box.
  const decoded = (img: HTMLImageElement) => void (img.decode ? img.decode().then(settle, settle) : settle());
  useEffect(() => {
    if (!poster) settle();
  }, []);

  useLayoutEffect(() => {
    const el = holder.current!;
    const measure = () => setAvail({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const size = natural ? fitBox(natural.w, natural.h, avail.w, avail.h) : fitBox(photo.width ?? (video ? 16 : 4), photo.height ?? (video ? 9 : 3), avail.w, avail.h);
  // With no stored size the box is 4:3 until the small image loads, so the faces wait for the real shape.
  const shaped = natural !== null || (!!photo.width && !!photo.height);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !from || !size || grown.current) return;
    grown.current = true;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches || !el.animate) return;
    const to = el.getBoundingClientRect();
    const origin = "0 0";
    el.animate(
      [
        { transformOrigin: origin, transform: `translate(${from.left - to.left}px, ${from.top - to.top}px) scale(${from.width / to.width}, ${from.height / to.height})` },
        { transformOrigin: origin, transform: "none" },
      ],
      { duration: ZOOM_MS, easing: "ease-out" },
    );
  }, [size?.w, size?.h]);

  return (
    <div class={`pic${pending ? " pending" : ""}`} ref={holder} aria-hidden={held || undefined}>
      {size && (
        <div class="picbox" ref={box} style={{ width: `${size.w}px`, height: `${size.h}px` }}>
          {poster && (
            <img
              class="sm" src={thumbUrl(photo, "sm")} alt="" draggable={false}
              onLoad={(e) => {
                const i = e.currentTarget as HTMLImageElement;
                if (i.naturalWidth && i.naturalHeight) setNatural({ w: i.naturalWidth, h: i.naturalHeight });
                decoded(i);
              }}
              onError={settle}
            />
          )}
          {poster && state !== "failed" && (
            <img class={`lg${state === "loaded" ? " in" : ""}`} src={thumbUrl(photo, "lg")} data-photo={held ? undefined : photo.id} alt={alt} draggable={false}
              onLoad={(e) => (setState("loaded"), decoded(e.currentTarget as HTMLImageElement))} onError={() => (setState("failed"), settle())}
            />
          )}
          {video && !unplayable && (
            <video
              ref={(v) => void (v && (player.current = v))} controls playsInline preload="metadata" poster={poster ? thumbUrl(photo, "lg") : undefined} src={`/api/photos/${photo.id}/original`}
              aria-label={alt} onError={() => setUnplayable(true)}
              onLoadedMetadata={(e) => {
                const v = e.currentTarget as HTMLVideoElement;
                if (!natural && !photo.width && v.videoWidth && v.videoHeight) setNatural({ w: v.videoWidth, h: v.videoHeight });
              }}
            />
          )}
          {shaped && children}
        </div>
      )}
      {poster && state === "failed" && <p class="muted picnote">The large version did not load.</p>}
      {unplayable && (
        <p class="muted videonote">
          This browser can't play this video.{" "}
          <a href={`/api/photos/${photo.id}/original`} target="_blank" rel="noopener">
            Open original
          </a>
        </p>
      )}
    </div>
  );
}

// The face the viewer picked: who it is, and (for editors) a way to say who it should be.
function FacePanel({ face, edit, onChanged, onClose }: { face: PhotoFace; edit: boolean; onChanged: () => void; onClose: () => void }) {
  const people = usePeople();
  // Without per-face scores, the face is placed by how alike the person it is now in is to the others.
  const [choosing, setChoosing] = useState(false);
  const similar = useSimilar(edit && choosing ? face.personId : null);
  const [error, setError] = useState("");
  const changing = useRef(false);
  const change = async (body: Record<string, unknown>) => {
    if (changing.current) return;
    changing.current = true;
    setError("");
    try {
      await api<FaceCorrectionResult>("PATCH", `/api/faces/${face.id}`, body);
      forgetPeople();
      setChoosing(false);
      onChanged();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      changing.current = false;
    }
  };
  return (
    <div class="facepanel stack">
      <div class="row center-y">
        <Crop id={face.id} size={48} />
        <div class="grow">
          {face.personId === null ? <span class="muted">Not identified</span> : <a href={`/people/${face.personId}`} onClick={go(`/people/${face.personId}`)}>{face.personName ?? "Unnamed"}</a>}
        </div>
        <button class="btn small" onClick={onClose}>
          Done
        </button>
      </div>
      {edit && !choosing && (
        <div class="row wrap">
          <button class="btn small" onClick={() => setChoosing(true)}>
            {face.personId === null ? "Who is this?" : "Someone else"}
          </button>
          {face.personId !== null && (
            <button class="btn small danger" onClick={() => void change({ reject: true })}>
              Not {face.personName ?? "this person"}
            </button>
          )}
        </div>
      )}
      {edit && choosing && (
        <>
          <PersonList people={people ?? []} similar={similar} exclude={face.personId === null ? [] : [face.personId]} onPick={(p) => void change({ personId: p.id })} onNew={(name) => void change({ newPerson: name })} />
          <button class="btn small" onClick={() => setChoosing(false)}>
            Cancel
          </button>
        </>
      )}
      {error && <p class="error">{error}</p>}
    </div>
  );
}

export function Lightbox(props: {
  user: User;
  id: number;
  photos: PhotoRow[];
  hasMore: boolean;
  loadMore: () => void;
  // Told after a face correction, so that the grid behind can show who the faces are now.
  onChanged?: () => void;
  // Told when photos leave the list from here (put in the bin, or marked where `marksLeave`), so that the grid behind
  // leaves them out.
  onRemoved?: (ids: number[]) => void;
  // Whether a photo given this mark for this smart tag leaves the list.
  marksLeave?: (id: number, mark: SmartMark) => boolean;
  // Opened from a smart tag's page: the lightbox is a review of it, with its one question always to hand.
  review?: { id: number; name: string; view: SmartView };
  onMove: (id: number) => void;
  // A tag was tapped: show the photos that have it.
  onTag: (tag: string) => void;
  // Where the grid tile of the photo that was tapped is, for the picture to grow out of.
  from: DOMRect | null;
  // A face of the photo to open on: the boxes are shown and this one is picked.
  face?: number;
  // The album whose screen this is: editors can make the photo its cover, and take it out of the album or put it in.
  album?: { id: number; name: string };
  // Told when the photo was put in an album or taken out of one, so that the grid behind is loaded again once this closes.
  onAlbumChanged?: () => void;
  onClose: () => void;
}) {
  const { user, id, photos, hasMore, loadMore, onChanged, onAlbumChanged, onRemoved, onMove, onTag, from, onClose } = props;
  const edit = user.role !== "viewer";
  const at = photos.findIndex((p) => p.id === id);
  const prev = at > 0 ? photos[at - 1] : null;
  const next = at >= 0 && at < photos.length - 1 ? photos[at + 1] : null;
  const [detail, setDetail] = useState<PhotoDetail | null>(null);
  const [error, setError] = useState("");
  const touch = useRef<{ x: number; y: number } | null>(null);
  const [showFaces, setShowFaces] = useState(props.face !== undefined);
  const [pickedFace, setPickedFace] = useState<number | null>(props.face ?? null);
  const [reload, setReload] = useState(0);
  const [tagging, setTagging] = useState(false);
  const [tagError, setTagError] = useState("");
  const [markError, setMarkError] = useState("");
  const smartTags = useSmartTags();
  const [albuming, setAlbuming] = useState(false);
  const [albumError, setAlbumError] = useState("");
  const [coverSet, setCoverSet] = useState(false);
  const started = useRef(false);

  useEffect(() => {
    setError("");
    // Not on the first load: that would drop the face it was opened on.
    if (started.current) setPickedFace(null);
    started.current = true;
    let live = true;
    api<PhotoDetail>("GET", `/api/photos/${id}${props.album ? `?album=${props.album.id}` : ""}`)
      .then((d) => live && setDetail(d))
      .catch((e) => live && setError(errorMessage(e)));
    return () => void (live = false);
  }, [id, reload]);
  useEffect(() => (setDetail(null), setTagging(false), setTagError(""), setMarkError(""), setAlbuming(false), setAlbumError(""), setCoverSet(false)), [id]);

  // Puts this photo in an album (or a new one), or shows it there again, then reads it again for the albums it is in.
  const putInAlbum = async (target: number | string) => {
    setAlbuming(false);
    const { done, error } = await addToAlbum(target, [id]);
    setAlbumError(error);
    if (done.length) (setReload((n) => n + 1), onAlbumChanged?.());
  };
  // Takes this photo out of the album whose screen this is (hides it there, if its filter matches it). It stays on screen
  // so that the Undo has something to bring back; the grid behind loses it when this closes.
  const takeOut = async () => {
    const album = props.album!;
    setAlbumError("");
    const { done, error } = await removeFromAlbum(album.id, [id]);
    setAlbumError(error);
    if (!done.length) return;
    setReload((n) => n + 1);
    onAlbumChanged?.();
    offerRestore(`Removed from ${album.name}`, async () => {
      await addToAlbum(album.id, done);
      setReload((n) => n + 1);
      onAlbumChanged?.();
    }, 12_000);
  };
  const useAsCover = async () => {
    setAlbumError("");
    try {
      await api("PATCH", `/api/albums/${props.album!.id}`, { coverPhotoId: id });
      forgetAlbums();
      setCoverSet(true);
    } catch (e) {
      setAlbumError(errorMessage(e));
    }
  };

  // Adds or removes one tag of this photo, then reads it again; the grid behind is told, for a list that needs the tag.
  const tag = async (change: { add?: string[]; remove?: string[] }) => {
    setTagError("");
    setTagging(false);
    const { done, error } = await changeTags([id], change);
    if (error) setTagError(error);
    if (done.length) (setReload((n) => n + 1), onChanged?.());
  };

  // Answers for this photo for a smart tag, or takes the answer off (null). Shown at once, then the photo is read again.
  // The grid behind is told, for a list filtered by the answer. Where an answered photo leaves the list, this moves on as
  // after a delete.
  const marking = useRef(false);
  const current = useRef(id);
  current.current = id;
  const mark = async (tag: { id: number; name: string }, to: SmartMark) => {
    // Not before this photo has been read, nor for the one moved on from.
    if (!edit || marking.current || detail?.id !== id) return;
    marking.current = true;
    setMarkError("");
    setDetail((d) => d && { ...d, smart: [...d.smart.filter((t) => t.id !== tag.id), { id: tag.id, name: tag.name, mark: to, score: null }] });
    const onward = next ?? prev;
    const { done, error } = await markSmart([id], tag.id, to);
    marking.current = false;
    if (error) setMarkError(error);
    if (!done.length) return setReload((n) => n + 1);
    onChanged?.();
    if (!props.marksLeave?.(tag.id, to)) return setReload((n) => n + 1);
    onRemoved?.(done);
    // Unless the viewer moved on while it was being saved.
    if (current.current !== id) return;
    if (onward) onMove(onward.id);
    else onClose();
  };

  // The grid may have more pages: the next one is asked for a few photos before the last loaded one, so that there is
  // a next photo to swipe to by the time it is reached.
  useEffect(() => {
    if (at >= 0 && at >= photos.length - 5 && hasMore) loadMore();
  }, [at, hasMore, photos.length]);

  // Warm the neighbours' images: the small one too, which the grid may not have loaded yet.
  useEffect(() => {
    for (const p of [prev, next]) if (p && p.thumbState === "done") for (const size of ["sm", "lg"] as const) new Image().src = thumbUrl(p, size);
  }, [prev?.id, next?.id]);

  // Puts this photo in the bin (the notice with Undo is the bin's), then shows the next one, else the previous one, else
  // closes. The grid is told, not loaded again. One delete at a time.
  const deleting = useRef(false);
  const remove = async () => {
    if (!edit || deleting.current) return;
    deleting.current = true;
    setError("");
    const to = next ?? prev;
    const { done, error: failed } = await trashPhotos([id]);
    deleting.current = false;
    if (failed) return setError(failed);
    onRemoved?.(done);
    if (to) onMove(to.id);
    else onClose();
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target instanceof HTMLElement ? e.target : null;
      const typing = !!target?.closest("input, textarea, select, [contenteditable]");
      // The arrows of a focused player seek in the video, and those of a text box move in its text.
      const ownArrows = typing || target instanceof HTMLVideoElement;
      if (e.key === "ArrowLeft" && prev) {
        if (!ownArrows) onMove(prev.id);
      } else if (e.key === "ArrowRight" && next) {
        if (!ownArrows) onMove(next.id);
      }
      else if (e.key === "Escape") onClose();
      else if (edit && props.review && ["y", "n"].includes(e.key.toLowerCase()) && !e.metaKey && !e.ctrlKey && !e.altKey && !e.repeat) {
        if (typing) return;
        e.preventDefault();
        const to = e.key.toLowerCase() === "y" ? "yes" : "no";
        void mark(props.review, detail?.smart.find((s) => s.id === props.review!.id)?.mark === to ? null : to);
      }
      else if (e.key === "Tab" && dialog.current) {
        // Tab cycles within the dialog; the page behind is not reachable.
        const items = [...dialog.current.querySelectorAll<HTMLElement>("a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), video[controls], [tabindex]:not([tabindex='-1'])")].filter((el) => el.getClientRects().length);
        const first = items[0];
        const last = items[items.length - 1];
        const at = document.activeElement;
        if (!first) e.preventDefault();
        else if (!dialog.current.contains(at) || at === dialog.current || (e.shiftKey && at === first)) (e.preventDefault(), (e.shiftKey ? last : first).focus());
        else if (!e.shiftKey && at === last) (e.preventDefault(), first.focus());
      }
      else if (edit && ["d", "Delete", "Backspace"].includes(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.repeat) {
        // Not while typing, or on a control that the key means something to.
        if (typing) return;
        e.preventDefault();
        void remove();
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [prev?.id, next?.id, onMove, onClose, id, edit, onRemoved, detail, props.review?.id]);

  const row = at >= 0 ? photos[at] : detail;
  const showsImage = row && (row.kind === "video" || row.thumbState === "done");
  const source = detail?.takenSource ? SOURCES[detail.takenSource] : null;

  // The picture last seen stays up under the one moved to until that one has something to show, so that moving on
  // does not flash the black behind them. Not for long: the buttons and the text below are already the new photo's.
  const [shown, setShown] = useState<PhotoRow | null>(null);
  const held = shown && shown.id !== id && showsImage ? shown : null;
  useEffect(() => {
    if (!row) return;
    if (!showsImage) return setShown(row);
    const t = setTimeout(() => setShown(row), 1000);
    return () => clearTimeout(t);
  }, [id, row === null]);

  // The dialog takes focus when it opens (without scrolling the page behind), and gives it back to what had it.
  const dialog = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const before = document.activeElement;
    dialog.current?.focus({ preventScroll: true });
    return () => before instanceof HTMLElement && before.isConnected && before.focus({ preventScroll: true });
  }, []);

  return (
    <div class={`lightbox${props.review ? " review" : ""}`} role="dialog" aria-modal="true" tabIndex={-1} ref={dialog}>
      {props.review && <ReviewStrip name={props.review.name} view={props.review.view} />}
      <div
        class="stage"
        onTouchStart={(e) => {
          touch.current = e.touches.length === 1 ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null;
          // A drag along a video's own controls (its scrubber) is not a swipe to the next one.
          const el = e.target instanceof HTMLVideoElement ? e.target : null;
          if (el && touch.current && touch.current.y > el.getBoundingClientRect().bottom - 64) touch.current = null;
        }}
        onTouchEnd={(e) => {
          const t = touch.current;
          touch.current = null;
          // Zoomed in, a drag pans the picture; it is not a swipe to the next one. A pinch that ended a hair short of
          // all the way out looks unzoomed, and still swipes.
          if (!t || (window.visualViewport?.scale ?? 1) > 1.1) return;
          const dx = e.changedTouches[0].clientX - t.x;
          const dy = e.changedTouches[0].clientY - t.y;
          if (Math.abs(dx) > 50 && Math.abs(dx) > 2 * Math.abs(dy)) {
            const to = dx < 0 ? next : prev;
            if (to) onMove(to.id);
          }
        }}
      >
        {held && (
          <Picture key={held.id} photo={held} alt="" from={null} pending={false} held onReady={nothing}>
            {null}
          </Picture>
        )}
        {showsImage ? (
          <Picture key={id} photo={row} alt={detail?.path ?? ""} from={from} pending={held !== null} held={false} onReady={() => setShown(row)}>
            {detail && detail.faces.length > 0 && (
              <div class={`faceboxes${showFaces ? " show" : ""}`}>
                {detail.faces.map((f) => (
                  <button
                    key={f.id}
                    class={`facebox${pickedFace === f.id ? " on" : ""}`}
                    style={{ left: `${f.x * 100}%`, top: `${f.y * 100}%`, width: `${f.w * 100}%`, height: `${f.h * 100}%` }}
                    aria-label={f.personName ?? "Unidentified face"}
                    onClick={() => (setPickedFace(f.id), setShowFaces(true))}
                  >
                    {f.personName && <span class="label">{f.personName}</span>}
                  </button>
                ))}
              </div>
            )}
          </Picture>
        ) : (
          row && <p class="muted">No preview available.</p>
        )}
        {prev && (
          <button class="nav left" aria-label="Previous" onClick={() => onMove(prev.id)}>
            &#8249;
          </button>
        )}
        {next && (
          <button class="nav right" aria-label="Next" onClick={() => onMove(next.id)}>
            &#8250;
          </button>
        )}
        <button class="close" aria-label="Close" onClick={onClose}>
          &times;
        </button>
        {edit && (
          <button class="trash" aria-label="Delete photo" onClick={() => void remove()}>
            Delete
          </button>
        )}
      </div>
      <div class={`info${pickedFace !== null ? " picking" : ""}`}>
        {error && <p class="error">{error}</p>}
        {!detail && !error && <p class="muted">Loading...</p>}
        {detail && (
          <>
            {!props.review && <SmartSection key={detail.id} tags={smartTags} of={detail.smart} edit={edit} error={markError} onAnswer={(t, m) => void mark(t, m)} />}
            <div>
              <b>{when(detail)}</b>
              {source && <span class={`tag${source.low ? " warn" : ""}`}>{source.label}</span>}
            </div>
            <ul class="dates muted">
              {dateList(detail).map(([k, label, text]) => (
                <li key={k} class={k === detail.takenSource ? "used" : ""}>
                  <span>{label}</span> {text}
                </li>
              ))}
            </ul>
            <div class="path">{detail.path}</div>
            {detail.caption && <p class="caption">{detail.caption}</p>}
            {(detail.tags.length > 0 || edit) && (
              <div class="qtags">
                {detail.tags.map((t) => (
                  <span key={t} class="qtag">
                    <button onClick={() => onTag(t)}>{t}</button>
                    {edit && (
                      <button class="x" onClick={() => void tag({ remove: [t] })} aria-label={`Remove the tag ${t}`}>
                        &times;
                      </button>
                    )}
                  </span>
                ))}
                {edit && (
                  <span class="qtag add">
                    <button onClick={() => setTagging(!tagging)} aria-expanded={tagging}>
                      + Tag
                    </button>
                  </span>
                )}
              </div>
            )}
            {edit && tagging && (
              <div class="facepanel stack">
                <TagList create exclude={detail.tags} onPick={(t) => void tag({ add: [t] })} />
                <button class="btn small" onClick={() => setTagging(false)}>
                  Cancel
                </button>
              </div>
            )}
            {tagError && <p class="error">{tagError}</p>}
            {(detail.albums.length > 0 || detail.hiddenFrom.length > 0 || edit) && (
              <div class="links">
                {detail.albums.length > 0 && <span class="muted">In</span>}
                {detail.albums.map((a) => (
                  <a key={a.id} href={`/albums/${a.id}`} onClick={go(`/albums/${a.id}`)}>
                    {a.name}
                  </a>
                ))}
                {edit && (
                  <button class="link" onClick={() => setAlbuming(!albuming)} aria-expanded={albuming}>
                    Add to album
                  </button>
                )}
                {edit && props.album !== undefined && detail.inAlbum === true && (
                  <button class="link" onClick={() => void takeOut()}>
                    Remove from album
                  </button>
                )}
                {edit && props.album !== undefined && detail.inAlbum === false && (
                  <button class="link" onClick={() => void putInAlbum(props.album!.id)}>
                    {detail.hiddenFrom.some((a) => a.id === props.album!.id) ? "Show in this album" : "Add to this album"}
                  </button>
                )}
                {edit && props.album !== undefined && detail.inAlbum === true && (
                  <button class="link" onClick={() => void useAsCover()}>
                    Use as cover
                  </button>
                )}
              </div>
            )}
            {detail.hiddenFrom.filter((a) => a.id !== props.album?.id).map((a) => (
              <div key={a.id} class="links">
                <span class="muted">Hidden from</span>
                <a href={`/albums/${a.id}`} onClick={go(`/albums/${a.id}`)}>
                  {a.name}
                </a>
                {edit && (
                  <button class="link" onClick={() => void putInAlbum(a.id)}>
                    Show again
                  </button>
                )}
              </div>
            ))}
            {edit && albuming && (
              <div class="facepanel stack">
                <ChooseAlbum
                  exclude={[...detail.albums.map((a) => a.id), ...(detail.inAlbum && props.album ? [props.album.id] : [])]}
                  onPick={(t) => void putInAlbum(t)}
                />
                <button class="btn small" onClick={() => setAlbuming(false)}>
                  Cancel
                </button>
              </div>
            )}
            {coverSet && <p class="muted">This is now the album's cover.</p>}
            {albumError && <p class="error">{albumError}</p>}
            <div class="links">
              <a href={`/api/photos/${id}/original`} target="_blank" rel="noopener">
                Open original
              </a>
              {detail.lat !== null && detail.lon !== null && (
                <a href={`https://maps.apple.com/?ll=${detail.lat},${detail.lon}&q=${encodeURIComponent("Photo")}`} target="_blank" rel="noopener">
                  Map
                </a>
              )}
              {detail.lat !== null && detail.lon !== null && (
                <a href={`/map?view=${detail.lat},${detail.lon},15`} onClick={go(`/map?view=${detail.lat},${detail.lon},15`)}>
                  Show on map
                </a>
              )}
              {detail.width && detail.height && <span class="muted">{detail.width} x {detail.height}</span>}
              {detail.faces.length > 0 && (
                <button class="link" aria-pressed={showFaces} onClick={() => setShowFaces(!showFaces)}>
                  {showFaces ? "Hide faces" : `Show faces (${detail.faces.length})`}
                </button>
              )}
            </div>
            {detail.faces.some((f) => f.personName) && (
              <div class="who">
                {[...new Map(detail.faces.filter((f) => f.personId !== null).map((f) => [f.personId, f])).values()].map((f) => (
                  <a key={f.personId} href={`/?people=${f.personId}`} onClick={go(`/?people=${f.personId}`)}>
                    {f.personName ?? "Unnamed"}
                  </a>
                ))}
              </div>
            )}
            {pickedFace !== null && detail.faces.find((f) => f.id === pickedFace) && (
              <FacePanel
                key={pickedFace}
                face={detail.faces.find((f) => f.id === pickedFace)!}
                edit={user.role !== "viewer"}
                onChanged={() => (setReload((n) => n + 1), onChanged?.())}
                onClose={() => setPickedFace(null)}
              />
            )}
          </>
        )}
      </div>
      {props.review && edit && (
        <AnswerBar
          id={props.review.id} name={props.review.name} view={props.review.view} ready={detail?.id === id} error={markError}
          entry={detail?.id === id ? detail.smart.find((s) => s.id === props.review!.id) : undefined} onAnswer={(t, m) => void mark(t, m)}
        />
      )}
    </div>
  );
}

const nothing = () => {};

// One photo over whatever screen is showing, opened from a face crop: the boxes are on and that face is picked.
export function PhotoViewer({ user, face, onClose }: { user: User; face: FaceRef; onClose: () => void }) {
  return (
    <Lightbox
      key={face.id} user={user} id={face.photoId} face={face.id} photos={[]} hasMore={false} loadMore={nothing} onMove={nothing} from={null} onClose={onClose}
      onTag={(tag) => navigate(browseUrl("/", PHOTOS, withTag(noFilters, tag), false))}
    />
  );
}
