import { useEffect, useRef, useState } from "preact/hooks";
import type { FaceCorrectionResult, PhotoDetail, PhotoFace, PhotoRow, User } from "../shared/types";
import { api, errorMessage } from "./api";
import { Crop, PersonList, usePeople, useSimilar } from "./PeoplePicker";
import { forgetPeople } from "./people";
import { go } from "./router";

const thumbUrl = (p: PhotoRow, size: "sm" | "lg") => `/thumb/${p.dropboxId}/${p.thumbVersion}/${size}`;

const SOURCES: Record<string, { label: string; low: boolean }> = {
  media_info: { label: "from the photo's own data", low: false },
  filename: { label: "read from the file name, may be wrong", low: true },
  modified: { label: "the upload date, not necessarily when it was taken", low: true },
};

// A capture time is the camera's wall-clock time written as UTC, so it is shown as is, without a zone shift.
function when(detail: PhotoDetail): string {
  const at = new Date(detail.sortAt);
  const dateOnly = detail.takenSource === "modified" || detail.takenSource === null;
  return at.toLocaleString(undefined, { timeZone: "UTC", dateStyle: "full", ...(dateOnly ? {} : { timeStyle: "medium" }) });
}

// The face the viewer picked: who it is, and (for editors) a way to say who it should be.
function FacePanel({ face, edit, onChanged, onClose }: { face: PhotoFace; edit: boolean; onChanged: () => void; onClose: () => void }) {
  const people = usePeople();
  // Without per-face scores, the face is placed by how alike the person it is now in is to the others.
  const similar = useSimilar(edit ? face.personId : null);
  const [choosing, setChoosing] = useState(false);
  const [error, setError] = useState("");
  const change = async (body: Record<string, unknown>) => {
    setError("");
    try {
      await api<FaceCorrectionResult>("PATCH", `/api/faces/${face.id}`, body);
      forgetPeople();
      setChoosing(false);
      onChanged();
    } catch (e) {
      setError(errorMessage(e));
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
  onMove: (id: number) => void;
  onSearch: (q: string) => void;
  onClose: () => void;
}) {
  const { user, id, photos, hasMore, loadMore, onMove, onSearch, onClose } = props;
  const at = photos.findIndex((p) => p.id === id);
  const prev = at > 0 ? photos[at - 1] : null;
  const next = at >= 0 && at < photos.length - 1 ? photos[at + 1] : null;
  const [detail, setDetail] = useState<PhotoDetail | null>(null);
  const [error, setError] = useState("");
  const touch = useRef<{ x: number; y: number } | null>(null);
  const image = useRef<HTMLImageElement>(null);
  const [rect, setRect] = useState<{ l: number; t: number; w: number; h: number } | null>(null);
  const [showFaces, setShowFaces] = useState(false);
  const [pickedFace, setPickedFace] = useState<number | null>(null);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    setError("");
    setPickedFace(null);
    let live = true;
    api<PhotoDetail>("GET", `/api/photos/${id}`)
      .then((d) => live && setDetail(d))
      .catch((e) => live && setError(errorMessage(e)));
    return () => void (live = false);
  }, [id, reload]);
  useEffect(() => setDetail(null), [id]);

  // The faces' boxes are laid over the image where it is drawn: the <img> is as big as the picture (max-width and
  // max-height only), so its own box is the picture's.
  const measure = () => {
    const i = image.current;
    setRect(i ? { l: i.offsetLeft, t: i.offsetTop, w: i.offsetWidth, h: i.offsetHeight } : null);
  };
  useEffect(() => {
    const i = image.current;
    if (!i) return;
    const ro = new ResizeObserver(measure);
    ro.observe(i);
    ro.observe(i.parentElement!);
    return () => ro.disconnect();
  }, [id, detail === null]);

  // The grid may have more pages when the last loaded photo is reached.
  useEffect(() => {
    if (!next && hasMore) loadMore();
  }, [next, hasMore]);

  // Warm the neighbours' large images.
  useEffect(() => {
    for (const p of [prev, next]) if (p && p.kind === "photo" && p.thumbState === "done") new Image().src = thumbUrl(p, "lg");
  }, [prev?.id, next?.id]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "ArrowLeft" && prev) onMove(prev.id);
      else if (e.key === "ArrowRight" && next) onMove(next.id);
      else if (e.key === "Escape") onClose();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [prev?.id, next?.id, onMove, onClose]);

  const row = at >= 0 ? photos[at] : detail;
  const showsImage = row && row.kind === "photo" && row.thumbState === "done";
  const source = detail?.takenSource ? SOURCES[detail.takenSource] : null;

  return (
    <div class="lightbox" role="dialog" aria-modal="true">
      <div
        class="stage"
        onTouchStart={(e) => (touch.current = { x: e.touches[0].clientX, y: e.touches[0].clientY })}
        onTouchEnd={(e) => {
          const t = touch.current;
          touch.current = null;
          if (!t) return;
          const dx = e.changedTouches[0].clientX - t.x;
          const dy = e.changedTouches[0].clientY - t.y;
          if (Math.abs(dx) > 50 && Math.abs(dx) > 2 * Math.abs(dy)) {
            const to = dx < 0 ? next : prev;
            if (to) onMove(to.id);
          }
        }}
      >
        {showsImage ? <img key={id} ref={image} src={thumbUrl(row, "lg")} alt={detail?.path ?? ""} draggable={false} onLoad={measure} /> : (
          <p class="muted">{row?.kind === "video" ? "Video: no preview. Open the original to play it." : "No preview available."}</p>
        )}
        {rect && detail && detail.faces.length > 0 && (
          <div class={`faceboxes${showFaces ? " show" : ""}`} style={{ left: `${rect.l}px`, top: `${rect.t}px`, width: `${rect.w}px`, height: `${rect.h}px` }}>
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
      </div>
      <div class="info">
        {error && <p class="error">{error}</p>}
        {!detail && !error && <p class="muted">Loading...</p>}
        {detail && (
          <>
            <div>
              <b>{when(detail)}</b>
              {source && <span class={`tag${source.low ? " warn" : ""}`}>{source.label}</span>}
            </div>
            <div class="path">{detail.path}</div>
            {detail.caption && <p class="caption">{detail.caption}</p>}
            {detail.tags.length > 0 && (
              <div class="qtags">
                {detail.tags.map((t) => (
                  <button key={t} class="qtag" onClick={() => onSearch(t)}>
                    {t}
                  </button>
                ))}
              </div>
            )}
            <div class="links">
              <a href={`/api/photos/${id}/original`} target="_blank" rel="noopener">
                Open original
              </a>
              {detail.lat !== null && detail.lon !== null && (
                <a href={`https://maps.apple.com/?ll=${detail.lat},${detail.lon}&q=${encodeURIComponent("Photo")}`} target="_blank" rel="noopener">
                  Map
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
                onChanged={() => setReload((n) => n + 1)}
                onClose={() => setPickedFace(null)}
              />
            )}
          </>
        )}
      </div>
    </div>
  );
}
