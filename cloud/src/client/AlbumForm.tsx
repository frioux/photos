import { useEffect, useState } from "preact/hooks";
import type { Album } from "../shared/types";
import { forgetAlbums } from "./albums";
import { api, errorMessage } from "./api";
import { storedFilter } from "./filters";
import type { Filters } from "./filters";
import { navigate } from "./router";
import { SmartConditions } from "./SmartName";

const NAME_MAX = 100;
const DESCRIPTION_MAX = 2000;

// A name and, when asked, a description: for a new album, and (with `album`) for changing one's.
export function AlbumForm({ album, describe = false, label, onSave, onCancel }: {
  album?: Album; describe?: boolean; label: string; onSave: (name: string, description: string) => Promise<void>; onCancel: () => void;
}) {
  const [name, setName] = useState(album?.name ?? "");
  const [description, setDescription] = useState(album?.description ?? "");
  const [busy, setBusy] = useState(false);
  return (
    <form
      class="card stack"
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy || !name.trim()) return;
        setBusy(true);
        try {
          await onSave(name, description);
        } finally {
          setBusy(false);
        }
      }}
    >
      <input class="input" autofocus placeholder="Album name" value={name} maxLength={NAME_MAX} onInput={(e) => setName(e.currentTarget.value)} aria-label="Album name" />
      {describe && (
        <textarea class="input" rows={3} placeholder="Description (optional)" value={description} maxLength={DESCRIPTION_MAX} onInput={(e) => setDescription(e.currentTarget.value)} aria-label="Description" />
      )}
      <div class="row">
        <button class="btn primary" type="submit" disabled={busy || !name.trim()}>
          {label}
        </button>
        <button class="btn" type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

// What "Save as album" and "Update album" ask: a name, and for a name and makes the album from the timeline's
// filters, or (with `filters.editing`) gives that album these filters instead.
export function SaveAsAlbum({ filters, onCancel }: { filters: Filters; onCancel: () => void }) {
  const editing = filters.editing;
  const [target, setTarget] = useState<Album | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    if (editing === null) return;
    let live = true;
    api<Album>("GET", `/api/albums/${editing}`)
      .then((a) => live && setTarget(a))
      .catch((e) => live && setError(errorMessage(e)));
    return () => void (live = false);
  }, [editing]);
  const open = (id: number) => (forgetAlbums(), navigate(`/albums/${id}`));
  const save = async (name: string) => {
    try {
      open((await api<Album>("POST", "/api/albums", { name, filter: storedFilter(filters) })).id);
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  const update = async () => {
    try {
      await api("PATCH", `/api/albums/${editing}`, { filter: storedFilter(filters) });
      open(editing!);
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  return (
    <div class="pad stack">
      {filters.smart.length > 0 && (
        <div class="albumsmart">
          <SmartConditions smart={filters.smart} />
          <p class="muted">The album follows your answers{filters.smart.some((s) => s.view === "likely" || s.view === "suggested") && " and its suggestions"} as they change.</p>
        </div>
      )}
      {editing !== null ? (
        <div class="row center-y wrap">
          <button class="btn primary" disabled={!target} onClick={() => void update()}>
            Update album {target?.name ?? ""}
          </button>
          <button class="btn" onClick={onCancel}>
            Cancel
          </button>
        </div>
      ) : (
        <AlbumForm label="Save as album" onSave={save} onCancel={onCancel} />
      )}
      {error && <p class="error">{error}</p>}
    </div>
  );
}

