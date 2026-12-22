import { useEffect, useMemo, useState } from "preact/hooks";
import type { Album, AlbumsResponse, User } from "../shared/types";
import { AlbumForm } from "./AlbumForm";
import { describeFilter, forgetAlbums, loadAlbums } from "./albums";
import { api, errorMessage } from "./api";
import { Browser } from "./Browser";
import { browseUrl, filtersOf, PHOTOS } from "./filters";
import { SmartConditions } from "./SmartName";
import { usePeople } from "./PeoplePicker";
import { thumbUrl } from "./people";
import { go, navigate } from "./router";

const count = (n: number) => `${n.toLocaleString()} ${n === 1 ? "photo" : "photos"}`;

// The albums as cards, with the cover, the name and how many photos.
export function AlbumsScreen({ user }: { user: User }) {
  const edit = user.role !== "viewer";
  const [data, setData] = useState<AlbumsResponse | null>(null);
  const [error, setError] = useState("");
  const [creating, setCreating] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    loadAlbums(attempt > 0)
      .then((r) => (setData(r), setError("")))
      .catch((e) => setError(errorMessage(e)));
  }, [attempt]);
  const create = async (name: string, description: string) => {
    try {
      const a = await api<Album>("POST", "/api/albums", { name, description });
      forgetAlbums();
      navigate(`/albums/${a.id}`);
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  return (
    <div class="screen">
      <header class="bar">
        <a class="btn small" href="/" onClick={go("/")}>
          Photos
        </a>
        <h1>Albums</h1>
        {edit && (
          <button class="btn small" onClick={() => setCreating(true)} disabled={creating}>
            New album
          </button>
        )}
      </header>
      <div class="scroll pad stack">
        {creating && <AlbumForm describe label="Create" onSave={create} onCancel={() => setCreating(false)} />}
        {error && <p class="error">{error}</p>}
        {!data && error && (
          <button class="btn" onClick={() => (setError(""), setAttempt((a) => a + 1))}>
            Retry
          </button>
        )}
        {!data && !error && <p class="muted">Loading...</p>}
        {data && data.albums.length === 0 && <p class="muted">No albums yet.{edit ? " Make one here, or save a search from the timeline." : ""}</p>}
        {data && (
          <div class="albums">
            {data.albums.map((a) => (
              <a key={a.id} class="albumcard" href={`/albums/${a.id}`} onClick={go(`/albums/${a.id}`)}>
                {a.coverThumb ? <img src={thumbUrl(a.coverThumb, "sm")} alt="" loading="lazy" draggable={false} /> : <span class="cover empty" />}
                <span class="name">{a.name}</span>
                <span class="muted">{count(a.photos)}</span>
              </a>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// An album's page is the browser over its photos (oldest first), with what is the album's alone as its tools.
export function AlbumScreen({ user, id }: { user: User; id: number }) {
  const edit = user.role !== "viewer";
  const [album, setAlbum] = useState<Album | null>(null);
  const [error, setError] = useState("");
  const [renaming, setRenaming] = useState(false);
  // Counts the changes made from the lists, so that the album (its photos' count) is read again.
  const [fetched, setFetched] = useState(0);
  const people = usePeople();
  useEffect(() => {
    api<Album>("GET", `/api/albums/${id}`)
      .then((a) => (setAlbum(a), setError("")))
      .catch((e) => setError(errorMessage(e)));
  }, [id, fetched]);
  const stored = useMemo(() => (album && !album.simple ? filtersOf(album.filter) : null), [album?.filter, album?.simple]);

  const rename = async (name: string, description: string) => {
    try {
      setAlbum(await api<Album>("PATCH", `/api/albums/${id}`, { name, description }));
      forgetAlbums();
      setRenaming(false);
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  const remove = async () => {
    if (!album || !confirm(`Delete the album ${album.name}? The photos stay where they are.`)) return;
    try {
      await api("DELETE", `/api/albums/${id}`);
      forgetAlbums();
      navigate("/albums", true);
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  const editFilter = () => navigate(browseUrl("/", PHOTOS, { ...stored!, editing: id }, false));

  return (
    <Browser
      user={user} base={`/albums/${id}`} facesDefault={false} album={{ id, simple: album?.simple ?? false }} title={album?.name ?? "Album"}
      onChanged={() => (forgetAlbums(), setFetched((v) => v + 1))}
    >
      {error && <p class="error">{error}</p>}
      {album && (
        <>
          {album.description && <p class="description">{album.description}</p>}
          <p class="muted">
            {count(album.photos)}, oldest first.
            {stored && ` A filter album: ${describeFilter(stored, people) || (stored.smart.length ? "what its smart tags include" : "every photo")}. Photos can also be added or removed by hand.`}
          </p>
          {stored && stored.smart.length > 0 && <SmartConditions smart={stored.smart} />}
        </>
      )}
      {edit && album && !renaming && (
        <div class="row wrap">
          <button class="btn small" onClick={() => setRenaming(true)}>
            Rename
          </button>
          {stored && (
            <button class="btn small" onClick={editFilter}>
              Edit filter
            </button>
          )}
          <button class="btn small danger" onClick={() => void remove()}>
            Delete album
          </button>
        </div>
      )}
      {edit && album && renaming && <AlbumForm album={album} describe label="Save" onSave={rename} onCancel={() => setRenaming(false)} />}
    </Browser>
  );
}
