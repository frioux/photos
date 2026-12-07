import { useEffect, useState } from "preact/hooks";
import type { TrashedPhoto, TrashListResponse, User } from "../shared/types";
import { api, errorMessage } from "./api";
import { thumbUrl } from "./people";
import { allTrashedIds, restorePhotos } from "./trash";
import { relativeTime } from "./format";
import { go } from "./router";

const PAGE = 100;

// How long until the file is deleted from Dropbox.
function left(deleteAt: number, now: number): string {
  const min = Math.ceil((deleteAt - now) / 60_000);
  return min <= 0 ? "Deleting from Dropbox now" : `Deleted from Dropbox in ${min} min`;
}

// The photos users deleted that Dropbox has not deleted yet, newest first. A restore puts a photo back as it was.
export function Bin({ user }: { user: User }) {
  const [photos, setPhotos] = useState<TrashedPhoto[]>([]);
  const [meta, setMeta] = useState<{ next: string | null; total: number; canDelete: boolean | null; error: string | null } | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [now, setNow] = useState(Date.now());
  const allowed = user.role !== "viewer";

  const load = async (cursor: string | null) => {
    setLoading(true);
    setError("");
    try {
      const r = await api<TrashListResponse>("GET", `/api/photos/trash?limit=${PAGE}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      setPhotos((old) => {
        const seen = new Set(cursor ? old.map((p) => p.id) : []);
        return [...(cursor ? old : []), ...r.photos.filter((p) => !seen.has(p.id))];
      });
      setMeta({ next: r.nextCursor, total: r.total, canDelete: r.canDelete, error: r.error });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    if (allowed) void load(null);
  }, [allowed]);
  // The time left is only redrawn, never asked for again.
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);

  const restore = async (ids: number[], all: boolean) => {
    setBusy(true);
    setError("");
    try {
      await restorePhotos(all ? await allTrashedIds() : ids);
      if (all) {
        setPhotos([]);
        setMeta((m) => m && { ...m, next: null, total: 0 });
      } else {
        setPhotos((old) => old.filter((p) => !ids.includes(p.id)));
        setMeta((m) => m && { ...m, total: Math.max(0, m.total - ids.length) });
      }
    } catch (e) {
      setError(errorMessage(e));
      void load(null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="screen">
      <header class="bar">
        <a class="btn small" href="/" onClick={go("/")}>
          Timeline
        </a>
        <h1>Recently deleted</h1>
        <a class="btn small" href="/account" onClick={go("/account")}>
          {user.name}
        </a>
      </header>
      <div class="scroll pad stack">
        {!allowed && <p class="muted">Only editors and owners can see deleted photos.</p>}
        {allowed && (
          <>
            <p class="muted">Deleted photos are hidden at once. An hour later they are deleted from Dropbox, which keeps them in its own deleted files for a while. Restore one before then and nothing is lost.</p>
            {meta && (meta.canDelete === false || meta.error) && (
              <section class="card stack">
                <b class="error">{meta.canDelete === false ? "Dropbox needs write permission; reconnect." : meta.error}</b>
                <p class="muted">
                  {meta.canDelete === false
                    ? "Photos stay here until Dropbox is linked again with permission to delete files. "
                    : "Photos stay here and the delete is tried again. "}
                  {user.role === "owner" ? (
                    <a href="/account" onClick={go("/account")}>
                      Open the account screen
                    </a>
                  ) : (
                    "Ask the owner to link Dropbox again."
                  )}
                </p>
              </section>
            )}
            {error && <p class="error">{error}</p>}
            {error && !meta && !loading && (
              <button class="btn" onClick={() => void load(null)}>
                Retry
              </button>
            )}
            {meta && meta.total > 0 && (
              <div class="row center-y">
                <span class="muted grow">{meta.total.toLocaleString()} waiting</span>
                <button class="btn small primary" disabled={busy} onClick={() => void restore([], true)}>
                  Restore all
                </button>
              </div>
            )}
            <ul class="list">
              {photos.map((p) => (
                <li key={p.id} class="item bin">
                  {p.thumbState === "done" ? (
                    <img class="binthumb" src={thumbUrl(p, "sm")} alt="" loading="lazy" draggable={false} />
                  ) : (
                    <span class="binthumb ph">{p.kind === "video" ? "video" : ""}</span>
                  )}
                  <div class="grow">
                    <div class="binpath">{p.path}</div>
                    <div class="muted">
                      {p.trashedByName ? `Deleted by ${p.trashedByName}` : "Deleted"} {relativeTime(Date.parse(p.trashedAt), now)}
                    </div>
                    <div class="muted">{left(p.deleteAt, now)}</div>
                    {p.error && <div class="error">{p.error}</div>}
                  </div>
                  <button class="btn small" disabled={busy} onClick={() => void restore([p.id], false)}>
                    Restore
                  </button>
                </li>
              ))}
            </ul>
            {loading && <p class="muted">Loading...</p>}
            {!loading && !error && photos.length === 0 && <p class="muted">Nothing was deleted lately.</p>}
            {meta?.next && !loading && (
              <button class="btn" onClick={() => void load(meta.next)}>
                Show more
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}
