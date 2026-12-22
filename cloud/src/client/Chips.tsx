import type { ComponentChildren } from "preact";
import { Fragment } from "preact";
import { useEffect, useState } from "preact/hooks";
import { MAX_PEOPLE, MAX_PREFIXES, MAX_TAGS } from "../shared/types";
import type { FoldersResponse } from "../shared/types";
import { AlbumList, useAlbums } from "./AlbumPicker";
import { api, errorMessage } from "./api";
import { mapUrl, SORTS, shortcut, span } from "./filters";
import type { Filters } from "./filters";
import { personLabel } from "./people";
import { Crop, PersonList, usePeople } from "./PeoplePicker";
import { Popover } from "./Popover";
import { TagList } from "./TagPicker";
import { navigate } from "./router";
import { SmartName, Sparkle, useSmartNames } from "./SmartName";
import { VIEW_WORDS } from "./smartState";
import { useSmartTags } from "./tags";

const MONTHS = Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(2000, i, 1)).toLocaleDateString(undefined, { month: "long", timeZone: "UTC" }));

// One filter, with the two things you can do to it: open its editor, and drop it.
function Chip({ children, onOpen, openLabel, onRemove, removeLabel, smart = false }: {
  children: ComponentChildren; onOpen: () => void; openLabel?: string; onRemove?: () => void; removeLabel?: string; smart?: boolean;
}) {
  return (
    <span class={`chip${smart ? " smart" : ""}`}>
      <button class="chip-body" onClick={onOpen} aria-label={openLabel}>
        {children}
      </button>
      {onRemove && (
        <button class="chip-x" onClick={onRemove} aria-label={removeLabel ?? "Remove this filter"}>
          &times;
        </button>
      )}
    </span>
  );
}

// Browses the folders a level at a time; Add takes the folder you are in.
function Folders({ excluded, onAdd }: { excluded: boolean; onAdd: (prefix: string) => void }) {
  const [at, setAt] = useState("");
  const [data, setData] = useState<FoldersResponse | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    setData(null);
    api<FoldersResponse>("GET", `/api/folders?prefix=${encodeURIComponent(at)}${excluded ? "&excluded=1" : ""}`)
      .then((r) => live && (setData(r), setError("")))
      .catch((e) => live && setError(errorMessage(e)));
    return () => void (live = false);
  }, [at, excluded]);
  const crumbs = at.split("/").filter(Boolean);
  return (
    <div class="stack">
      <div class="crumbs">
        <button class="link" onClick={() => setAt("")}>
          All folders
        </button>
        {crumbs.map((c, i) => (
          <span key={i}>
            {" / "}
            <button class="link" onClick={() => setAt("/" + crumbs.slice(0, i + 1).join("/"))}>
              {c}
            </button>
          </span>
        ))}
      </div>
      <button class="btn primary" disabled={!at} onClick={() => onAdd(at)}>
        Add {at || "a folder"}
      </button>
      {error && <p class="error">{error}</p>}
      {!data && !error && <p class="muted">Loading...</p>}
      <ul class="list">
        {data?.folders.map((f) => (
          <li key={f.path}>
            <button class="item folder" onClick={() => setAt(f.path)}>
              <span class="grow">{f.name}</span>
              <span class="muted">{f.photos.toLocaleString()}</span>
            </button>
          </li>
        ))}
        {data?.truncated && <li class="muted">Only the first {data.folders.length.toLocaleString()} folders are shown.</li>}
        {data && data.folders.length === 0 && <li class="muted">{at ? "No folders below this one." : "No folders."}</li>}
      </ul>
    </div>
  );
}

type Editing = "add" | "person" | "folder" | "tag" | "album" | "date" | "sort" | null;

// Every album to choose one from (they load when it opens).
function AlbumChoice({ onPick, exclude }: { onPick: (id: number) => void; exclude: number[] }) {
  return <AlbumList albums={useAlbums()} exclude={exclude} onPick={(a) => onPick(a.id)} />;
}

// The album the list is of, as a chip; the albums load when it is first drawn.
function AlbumChip({ id, onOpen, onRemove }: { id: number; onOpen: () => void; onRemove: () => void }) {
  const albums = useAlbums();
  const name = albums?.find((a) => a.id === id)?.name;
  return (
    <Chip onOpen={onOpen} onRemove={onRemove} removeLabel={`Remove the album ${name ?? id}`}>
      <span>{name ?? `Album ${id}`}</span>
    </Chip>
  );
}

// The query, as one wrapping row of chips: a date, folders, tags, people, and the sort. Chips of one kind are an OR of
// each other ("Ada or Ben", "in /trips or /paris"), except tags, which are all needed; kinds are ANDed. An editor drops down under the row and closes
// when it has been used, so nothing here is a panel you open and then close. `children` is the screen's own toggle
// (Faces), at the front; `pinned` is a person the list is already of, who is not offered again, and `albumPinned` says the
// screen is an album's own, so its album is neither a chip nor offered. `place` offers the map:
// the "Map area" chip and Place in + Filter (the map screen is the area itself, and has neither).
export function Chips({ filters, onChange, pinned, albumPinned = false, sort = false, place = true, children }: {
  filters: Filters;
  onChange: (f: Filters) => void;
  pinned?: number;
  albumPinned?: boolean;
  sort?: boolean;
  place?: boolean;
  children?: ComponentChildren;
}) {
  const [editing, setEditing] = useState<Editing>(null);
  const people = usePeople();
  const smartTags = useSmartTags();
  const smartName = useSmartNames();
  const set = (patch: Partial<Filters>) => onChange({ ...filters, ...patch });
  const close = () => setEditing(null);
  // A pick is the end of an edit: the editor closes, as a search box does when you press Return.
  const addPrefix = (prefix: string) => {
    if (!filters.prefixes.includes(prefix)) set({ prefixes: [...filters.prefixes, prefix].slice(0, MAX_PREFIXES) });
    close();
  };
  const addTag = (tag: string) => {
    if (!filters.tags.includes(tag)) set({ tags: [...filters.tags, tag].slice(0, MAX_TAGS) });
    close();
  };
  const addSmart = (id: number) => {
    set({ smart: [...filters.smart, { id, view: "likely" as const }].slice(0, MAX_TAGS) });
    close();
  };
  // Between what a smart tag's chip includes: the suggestions too, or only what was answered Yes.
  const narrow = (id: number) => set({ smart: filters.smart.map((s) => (s.id === id ? { id, view: s.view === "likely" ? ("yes" as const) : ("likely" as const) } : s)) });
  const offered = smartTags.filter((t) => !filters.smart.some((s) => s.id === t.id));
  const addPerson = (id: number) => {
    if (!filters.people.includes(id)) set({ people: [...filters.people, id].slice(0, MAX_PEOPLE) });
    close();
  };
  const { year, month } = shortcut(filters);
  const dates = year !== null ? (month === null ? String(year) : `${MONTHS[month - 1]} ${year}`) : filters.from || filters.to ? `${filters.from || "…"} to ${filters.to || "…"}` : "";
  const pickYear = (value: string) => (value ? set(span(Number(value), month)) : set({ from: "", to: "" }));
  const pickMonth = (value: string) => year !== null && set(span(year, value ? Number(value) : null));

  return (
    <div class="chips" role="group" aria-label="Filters">
      {children}
      {dates && (
        <Chip onOpen={() => setEditing("date")} onRemove={() => set({ from: "", to: "" })} removeLabel={`Remove the dates (${dates})`}>
          {dates}
        </Chip>
      )}
      {filters.prefixes.map((p) => (
        <Chip key={p} onOpen={() => setEditing("folder")} onRemove={() => set({ prefixes: filters.prefixes.filter((x) => x !== p) })} removeLabel={`Remove the folder ${p}`}>
          <span>{p}</span>
        </Chip>
      ))}
      {filters.tags.map((t) => (
        <Chip key={t} onOpen={() => setEditing("tag")} onRemove={() => set({ tags: filters.tags.filter((x) => x !== t) })} removeLabel={`Remove the tag ${t}`}>
          <span>#{t}</span>
        </Chip>
      ))}
      {filters.people.map((id, i) => {
        const p = people?.find((x) => x.id === id);
        return (
          <Fragment key={id}>
            {i > 0 && (
              <button class="chip-sep" aria-label={filters.mode === "any" ? "Any of these people" : "All of these people"} onClick={() => set({ mode: filters.mode === "any" ? "all" : "any" })}>
                {filters.mode === "any" ? "or" : "and"}
              </button>
            )}
            <Chip onOpen={() => setEditing("person")} onRemove={() => set({ people: filters.people.filter((x) => x !== id) })} removeLabel={`Remove ${p ? personLabel(p) : `person ${id}`}`}>
              <Crop id={p?.coverFaceId ?? null} size={24} />
              <span>{p ? personLabel(p) : `#${id}`}</span>
            </Chip>
          </Fragment>
        );
      })}
      {filters.album !== null && !albumPinned && <AlbumChip id={filters.album} onOpen={() => setEditing("album")} onRemove={() => set({ album: null })} />}
      {place && filters.box && (
        <Chip onOpen={() => navigate(mapUrl(filters, pinned))} onRemove={() => set({ box: null })} removeLabel="Remove the map area">
          Map area
        </Chip>
      )}
      {filters.smart.map(({ id, view }) => (
        <Chip
          key={id} smart onOpen={() => narrow(id)} onRemove={() => set({ smart: filters.smart.filter((s) => s.id !== id) })}
          openLabel={`${smartName(id)}, ${VIEW_WORDS[view]}. ${view === "likely" ? "Show only those answered Yes" : "Show suggestions too"}`}
          removeLabel={`Remove the smart tag ${smartName(id)}`}
        >
          <span class="smarttext">
            <SmartName name={smartName(id)} />
            <span class="words">
              {VIEW_WORDS[view]} <span aria-hidden="true">&#8644;</span>
            </span>
          </span>
        </Chip>
      ))}
      {filters.excluded && (
        <Chip onOpen={() => setEditing("add")} onRemove={() => set({ excluded: false })} removeLabel="Leave excluded images out again">
          including excluded
        </Chip>
      )}
      <button class="chip add" onClick={() => setEditing("add")} aria-expanded={editing === "add"}>
        + Filter
      </button>
      {sort && (
        <button class="chip sort" onClick={() => setEditing("sort")} aria-expanded={editing === "sort"}>
          {SORTS.find(([k]) => k === filters.sort)?.[1] ?? SORTS[0][1]}
          {filters.oldest ? ", oldest first" : ""}
        </button>
      )}
      {editing === "add" && (
        <Popover onClose={close}>
          <div class="stack">
            <button class="btn" onClick={() => setEditing("person")}>
              Person
            </button>
            <button class="btn" onClick={() => setEditing("folder")}>
              Folder
            </button>
            <button class="btn" onClick={() => setEditing("tag")}>
              Tag
            </button>
            <button class="btn" onClick={() => setEditing("date")}>
              Date
            </button>
            {!albumPinned && (
              <button class="btn" onClick={() => setEditing("album")}>
                Album
              </button>
            )}
            {place && (
              <button class="btn" onClick={() => navigate(mapUrl(filters, pinned))}>
                Place
              </button>
            )}
            <label class="check">
              <input type="checkbox" checked={filters.excluded} onChange={(e) => set({ excluded: e.currentTarget.checked })} /> Show excluded images
            </label>
            {offered.length > 0 && filters.smart.length < MAX_TAGS && (
              <section class="smartadd" aria-labelledby="smartadd">
                <h2 id="smartadd">
                  <Sparkle /> Smart tags
                </h2>
                <div class="choices">
                  {offered.map((t) => (
                    <button key={t.id} class="smartchip" onClick={() => addSmart(t.id)}>
                      <SmartName name={t.name} />
                    </button>
                  ))}
                </div>
              </section>
            )}
          </div>
        </Popover>
      )}
      {editing === "person" && (
        <Popover onClose={close}>
          {people === null ? (
            <p class="muted">Loading...</p>
          ) : (
            <PersonList people={people} exclude={pinned === undefined ? filters.people : [...filters.people, pinned]} onPick={(p) => addPerson(p.id)} />
          )}
        </Popover>
      )}
      {editing === "folder" && (
        <Popover onClose={close}>
          <Folders excluded={filters.excluded} onAdd={addPrefix} />
        </Popover>
      )}
      {editing === "tag" && (
        <Popover onClose={close}>
          <TagList exclude={filters.tags} onPick={addTag} />
        </Popover>
      )}
      {editing === "album" && (
        <Popover onClose={close}>
          <AlbumChoice onPick={(id) => (set({ album: id }), close())} exclude={filters.album === null ? [] : [filters.album]} />
        </Popover>
      )}
      {editing === "date" && (
        <Popover onClose={close}>
          <div class="stack">
            <div class="row">
              <select class="input" value={year ?? ""} onChange={(e) => pickYear((e.target as HTMLSelectElement).value)} aria-label="Year">
                <option value="">{year === null && (filters.from || filters.to) ? "Custom dates" : "Any year"}</option>
                {Array.from({ length: new Date().getFullYear() - 1989 }, (_, i) => new Date().getFullYear() - i).map((y) => (
                  <option key={y} value={y}>
                    {y}
                  </option>
                ))}
              </select>
              <select class="input" disabled={year === null} value={month ?? ""} onChange={(e) => pickMonth((e.target as HTMLSelectElement).value)} aria-label="Month">
                <option value="">Any month</option>
                {MONTHS.map((m, i) => (
                  <option key={m} value={i + 1}>
                    {m}
                  </option>
                ))}
              </select>
            </div>
            <div class="row">
              <label class="grow">
                <span class="muted">From</span>
                <input class="input" type="date" value={filters.from} onChange={(e) => set({ from: (e.target as HTMLInputElement).value })} />
              </label>
              <label class="grow">
                <span class="muted">To</span>
                <input class="input" type="date" value={filters.to} onChange={(e) => set({ to: (e.target as HTMLInputElement).value })} />
              </label>
            </div>
          </div>
        </Popover>
      )}
      {editing === "sort" && (
        <Popover onClose={close}>
          <ul class="list">
            {([[false, "Newest first"], [true, "Oldest first"]] as const).map(([oldest, label]) => (
              <li key={label}>
                <button class="item folder" onClick={() => (set({ oldest }), close())} aria-pressed={filters.oldest === oldest}>
                  <span class="grow">{label}</span>
                  {filters.oldest === oldest && <span aria-hidden="true">&#10003;</span>}
                </button>
              </li>
            ))}
            {SORTS.map(([k, label]) => (
              <li key={k}>
                <button class="item folder" onClick={() => (set({ sort: k }), close())} aria-pressed={filters.sort === k}>
                  <span class="grow">{label}</span>
                  {filters.sort === k && <span aria-hidden="true">&#10003;</span>}
                </button>
              </li>
            ))}
          </ul>
        </Popover>
      )}
    </div>
  );
}
