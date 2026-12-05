import { useEffect, useRef, useState } from "preact/hooks";
import type { PhotoDetail, PhotoRow } from "../shared/types";
import { api, errorMessage } from "./api";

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

export function Lightbox(props: {
  id: number;
  photos: PhotoRow[];
  hasMore: boolean;
  loadMore: () => void;
  onMove: (id: number) => void;
  onClose: () => void;
}) {
  const { id, photos, hasMore, loadMore, onMove, onClose } = props;
  const at = photos.findIndex((p) => p.id === id);
  const prev = at > 0 ? photos[at - 1] : null;
  const next = at >= 0 && at < photos.length - 1 ? photos[at + 1] : null;
  const [detail, setDetail] = useState<PhotoDetail | null>(null);
  const [error, setError] = useState("");
  const touch = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    setDetail(null);
    setError("");
    let live = true;
    api<PhotoDetail>("GET", `/api/photos/${id}`)
      .then((d) => live && setDetail(d))
      .catch((e) => live && setError(errorMessage(e)));
    return () => void (live = false);
  }, [id]);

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
        {showsImage ? <img key={id} src={thumbUrl(row, "lg")} alt={detail?.path ?? ""} draggable={false} /> : (
          <p class="muted">{row?.kind === "video" ? "Video: no preview. Open the original to play it." : "No preview available."}</p>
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
            </div>
          </>
        )}
      </div>
    </div>
  );
}
