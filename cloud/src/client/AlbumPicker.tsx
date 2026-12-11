import { useEffect, useState } from "preact/hooks";
import type { Album } from "../shared/types";
import { loadAlbums } from "./albums";

// Every album, or null while they load (and for a while after a failure: the pickers then have none to offer).
export function useAlbums(): Album[] | null {
  const [albums, setAlbums] = useState<Album[] | null>(null);
  useEffect(() => {
    let live = true;
    loadAlbums()
      .then((r) => live && setAlbums(r.albums))
      .catch(() => live && setAlbums([]));
    return () => void (live = false);
  }, []);
  return albums;
}

// Type to find an album, tap to choose it. With `onNew` the typed name can be made into a new one (Return does, when no album
// is exactly that); `exclude` are album ids not offered.
export function AlbumList({ albums, onPick, onNew, exclude = [] }: { albums: Album[] | null; onPick: (a: Album) => void; onNew?: (name: string) => void; exclude?: number[] }) {
  const [text, setText] = useState("");
  const q = text.trim().toLowerCase();
  const shown = (albums ?? []).filter((a) => !exclude.includes(a.id) && a.name.toLowerCase().includes(q));
  const exact = q ? shown.find((a) => a.name.toLowerCase() === q) : undefined;
  const enter = () => (exact ? onPick(exact) : q && onNew?.(text.trim()));
  return (
    <div class="stack">
      <input
        class="input" placeholder={onNew ? "Find or name an album" : "Find an album"} value={text} maxLength={100} aria-label="Find an album" enterkeyhint="done"
        onInput={(e) => setText(e.currentTarget.value)} onKeyDown={(e) => e.key === "Enter" && !e.isComposing && enter()}
      />
      {onNew && q && !exact && (
        <button class="btn" onClick={() => onNew(text.trim())}>
          New album "{text.trim()}"
        </button>
      )}
      <ul class="list">
        {shown.map((a) => (
          <li key={a.id}>
            <button class="item folder" onClick={() => onPick(a)}>
              <span class="grow">{a.name}</span>
              <span class="muted">{a.photos.toLocaleString()}</span>
            </button>
          </li>
        ))}
        {albums === null && <li class="muted">Loading...</li>}
        {albums !== null && shown.length === 0 && <li class="muted">{q ? "No album by that name." : "No albums yet."}</li>}
      </ul>
    </div>
  );
}

// The simple albums to put photos in, or a name to make a new one; `onPick` gets the album's id or the new name, and the name.
export function SimpleAlbumList({ exclude, onPick }: { exclude: number[]; onPick: (target: number | string, name: string) => void }) {
  const albums = useAlbums();
  return <AlbumList albums={albums && albums.filter((a) => a.simple)} exclude={exclude} onPick={(a) => onPick(a.id, a.name)} onNew={(name) => onPick(name, name)} />;
}
