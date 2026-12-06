import { useEffect, useMemo, useState } from "preact/hooks";
import type { AutoMerge, BulkRebuildResult, FaceRef, MixedPerson, PeopleResponse, PersonSummary, RebuildResult, User } from "../shared/types";
import { api, errorMessage } from "./api";
import { Browser } from "./Browser";
import { FilterPanel } from "./FilterPanel";
import { browseUrl, filterQuery, hasFilters, parseSearch, PEOPLE, PERSON } from "./filters";
import type { Filters } from "./filters";
import { PhotoViewer } from "./Lightbox";
import { differentPair, FaceButton, mergePair, percent, Side } from "./merge";
import { Crop, PersonList, SelectedPeople, useSimilar } from "./PeoplePicker";
import { faceUrl, forgetPeople, loadPeople, personLabel } from "./people";
import { go, navigate, useLocation } from "./router";
import { SearchBox } from "./SearchBox";

// A card opens the person's page under the screen's filters (a name search is only for finding the card).
function Card({ p, filters }: { p: PersonSummary; filters: Filters }) {
  const href = browseUrl(`/people/${p.id}`, PERSON, filters.in === "name" ? { ...filters, q: "", in: "" } : filters, true);
  return (
    <a class={`person${p.hidden ? " dim" : ""}`} href={href} onClick={go(href)}>
      {p.coverFaceId === null ? <span class="crop empty big" /> : <img class="crop big" src={faceUrl(p.coverFaceId)} alt="" loading="lazy" draggable={false} />}
      <span class="name">{personLabel(p)}</span>
      <span class="muted">
        {p.faces.toLocaleString()} {p.faces === 1 ? "face" : "faces"}
        {p.hidden && ", hidden"}
      </span>
    </a>
  );
}

// What the runner merged by itself lately: the faces that moved (each opens its photo) and who they joined, with an
// Undo; the owner can turn the merging off.
function AutoMerges({ user, onUndone, onOpen }: { user: User; onUndone: () => void; onOpen: (f: FaceRef) => void }) {
  const [state, setState] = useState<{ enabled: boolean; merges: AutoMerge[] } | null>(null);
  const [error, setError] = useState("");
  const load = () =>
    api<{ enabled: boolean; merges: AutoMerge[] }>("GET", "/api/auto-merges")
      .then(setState)
      .catch((e) => setError(errorMessage(e)));
  useEffect(() => void load(), []);
  const act = async (f: () => Promise<unknown>) => {
    setError("");
    try {
      await f();
      forgetPeople();
      await load();
      onUndone();
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  if (!state || (!state.merges.length && user.role !== "owner" && !error)) return null;
  return (
    <section class="stack">
      <h2>Merged automatically</h2>
      {error && <p class="error">{error}</p>}
      {state.merges.length === 0 && <p class="muted">Nothing lately.</p>}
      <ul class="list">
        {state.merges.map((m) => (
          <li key={m.id} class="item col automerge">
            <div class="moved">
              {m.moved.map((f) => <FaceButton key={f.id} face={f} onOpen={onOpen} />)}
              {m.moved.length > 0 && <span class="muted" aria-label="joined">&rarr;</span>}
              <a href={`/people/${m.into.id}`} onClick={go(`/people/${m.into.id}`)} aria-label={personLabel(m.into)}>
                <Crop id={m.into.coverFaceId} size={44} />
              </a>
            </div>
            <div class="row center-y">
              <span class="grow">
                {m.faces} {m.faces === 1 ? "face" : "faces"} joined <a href={`/people/${m.into.id}`} onClick={go(`/people/${m.into.id}`)}>{personLabel(m.into)}</a>
                <span class="muted block">
                  {percent(m.score)} alike, {new Date(m.at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}
                </span>
              </span>
              <button class="btn small" onClick={() => void act(() => api("POST", `/api/auto-merges/${m.id}/undo`, {}))}>
                Undo
              </button>
            </div>
          </li>
        ))}
      </ul>
      {user.role === "owner" && (
        <label class="check">
          <input type="checkbox" checked={state.enabled} onChange={(e) => void act(() => api("PUT", "/api/auto-merge", { enabled: e.currentTarget.checked }))} /> Merge similar groups automatically
        </label>
      )}
    </section>
  );
}

// Asked before every rebuild, in plain words.
const REBUILD_WARNING =
  "Faces the program guessed go back to be sorted again. Faces you placed stay. If none were placed, the person and its name go away, and the pieces come back as unnamed groups for you to name.";

// People with two or more faces in many photos are probably more than one person (siblings, say): each can be taken
// apart, or all at once.
function MixedUp({ onChanged }: { onChanged: () => void }) {
  const [mixed, setMixed] = useState<MixedPerson[]>([]);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const load = () =>
    api<{ people: MixedPerson[] }>("GET", "/api/people/mixed")
      .then((r) => setMixed(r.people))
      .catch((e) => setError(errorMessage(e)));
  useEffect(() => void load(), []);
  const rebuild = async (ids: number[], what: string) => {
    if (!confirm(`${what}\n\n${REBUILD_WARNING}`)) return;
    setError("");
    try {
      await (ids.length === 1 ? api<RebuildResult>("POST", `/api/people/${ids[0]}/rebuild`, {}) : api<BulkRebuildResult>("POST", "/api/people/rebuild", { ids }));
      forgetPeople();
      await load();
      onChanged();
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  if (!mixed.length && !error) return null;
  return (
    <section class="card stack">
      {error && <p class="error">{error}</p>}
      {mixed.length > 0 && (
        <button class="btn" aria-expanded={open} onClick={() => setOpen(!open)}>
          {mixed.length} {mixed.length === 1 ? "person looks" : "people look"} like more than one person
        </button>
      )}
      {open && (
        <>
          <ul class="list">
            {mixed.map((m) => (
              <li key={m.person.id} class="item col">
                <div class="row center-y">
                  <a href={`/people/${m.person.id}`} onClick={go(`/people/${m.person.id}`)} aria-label={personLabel(m.person)}>
                    <Crop id={m.person.coverFaceId} size={44} />
                  </a>
                  <span class="grow">
                    <a href={`/people/${m.person.id}`} onClick={go(`/people/${m.person.id}`)}>{m.person.name ?? "unnamed"}</a>
                    <span class="muted block">
                      {m.person.faces.toLocaleString()} {m.person.faces === 1 ? "face" : "faces"}, twice in {m.twice.toLocaleString()} {m.twice === 1 ? "photo" : "photos"}
                    </span>
                  </span>
                  <button class="btn small" onClick={() => void rebuild([m.person.id], `Rebuild ${m.person.name ?? "this person"}?`)}>
                    Rebuild
                  </button>
                </div>
              </li>
            ))}
          </ul>
          <button class="btn primary" onClick={() => void rebuild(mixed.map((m) => m.person.id), `Rebuild these ${mixed.length} people?`)}>
            Rebuild all
          </button>
        </>
      )}
    </section>
  );
}

const NAME_FIELDS: [Filters["in"], string][] = [["name", "Name"], ["", "All text"], ["caption", "Caption"], ["tags", "Tags"], ["path", "Path"]];

export function PeopleScreen({ user }: { user: User }) {
  const edit = user.role !== "viewer";
  const { search } = useLocation();
  const { filters } = useMemo(() => parseSearch(search, PEOPLE), [search]);
  const byName = filters.in === "name";
  const word = byName ? filters.q.trim().toLowerCase() : "";
  // A name search is done here, on the people loaded; anything else is asked of the API, which then counts only the faces
  // on the photos the filters keep (and not those in excluded folders, unless asked).
  const narrowed = hasFilters(filters) || (!byName && filters.q.trim() !== "");
  const query = narrowed ? filterQuery(filters) : "";
  const [data, setData] = useState<PeopleResponse | null>(null);
  const [hidden, setHidden] = useState(false);
  const [error, setError] = useState("");
  const [viewing, setViewing] = useState<FaceRef | null>(null);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let live = true;
    api<PeopleResponse>("GET", `/api/people?hidden=1${query ? `&${query}` : ""}`)
      .then((r) => live && (setData(r), setError("")))
      .catch((e) => live && setError(errorMessage(e)));
    return () => void (live = false);
  }, [query, version]);
  const setFilters = (f: Filters) => navigate(browseUrl("/people", PEOPLE, f, false), true);
  const shown = (data?.people ?? []).filter((p) => (hidden || !p.hidden) && (!word || (p.name ?? "").toLowerCase().includes(word)));
  const named = shown.filter((p) => p.name !== null);
  const suggested = word ? [] : shown.filter((p) => p.name === null);
  return (
    <div class="screen">
      <header class="bar">
        <a class="btn small" href="/" onClick={go("/")}>
          Timeline
        </a>
        <h1>People</h1>
        <FilterPanel filters={filters} onChange={setFilters} />
        <a class="btn small" href="/account" onClick={go("/account")}>
          {user.name}
        </a>
      </header>
      <SearchBox filters={filters} fields={NAME_FIELDS} placeholder="Search by name, or in photos" onChange={setFilters} />
      <SelectedPeople filters={filters} onChange={setFilters} />
      <div class="scroll pad stack">
        {error && <p class="error">{error}</p>}
        {!data && !error && <p class="muted">Loading...</p>}
        {data && (
          <>
            <h2>Named</h2>
            {named.length === 0 && <p class="muted">{word || narrowed ? "Nobody matches." : "Nobody is named yet. Open a suggestion below and give it a name."}</p>}
            <div class="people">{named.map((p) => <Card key={p.id} p={p} filters={filters} />)}</div>
            {edit && (
              <a class="btn primary" href="/people/review" onClick={go("/people/review")}>
                Review possible matches
              </a>
            )}
            {edit && <MixedUp key={version} onChanged={() => setVersion((v) => v + 1)} />}
            {edit && <AutoMerges user={user} onUndone={() => setVersion((v) => v + 1)} onOpen={setViewing} />}
            {!word && (
              <>
                <h2>Suggestions</h2>
                {suggested.length === 0 && <p class="muted">{narrowed ? "Nobody matches." : "No groups of similar faces are waiting. They appear as the runner indexes photos."}</p>}
                <div class="people">{suggested.map((p) => <Card key={p.id} p={p} filters={filters} />)}</div>
              </>
            )}
            {data.truncated && <p class="muted">Showing the largest suggestions.</p>}
            <label class="check">
              <input type="checkbox" checked={hidden} onChange={(e) => setHidden(e.currentTarget.checked)} /> Show hidden people
            </label>
          </>
        )}
      </div>
      {viewing && <PhotoViewer user={user} face={viewing} onClose={() => setViewing(null)} />}
    </div>
  );
}

// A person's page is the browser over their faces; what is theirs alone (name, hide, merge, look-alikes) is its tools.
export function PersonScreen({ user, id }: { user: User; id: number }) {
  const edit = user.role !== "viewer";
  const [person, setPerson] = useState<PersonSummary | null>(null);
  const [error, setError] = useState("");
  const [merging, setMerging] = useState(false);
  const [people, setPeople] = useState<PersonSummary[]>([]);
  const [renaming, setRenaming] = useState<string | null>(null);
  // `version` loads the person and the look-alikes again; `listed` the faces.
  const [version, setVersion] = useState(0);
  const [listed, setListed] = useState(0);
  const [viewing, setViewing] = useState<FaceRef | null>(null);
  const similar = useSimilar(edit ? id : null, version);

  useEffect(() => {
    api<PersonSummary>("GET", `/api/people/${id}`)
      .then((p) => (setPerson(p), setError("")))
      .catch((e) => setError(errorMessage(e)));
  }, [id, version]);
  useEffect(() => {
    if (merging) loadPeople(true).then((r) => setPeople(r.people)).catch((e) => setError(errorMessage(e)));
  }, [merging]);

  const patch = async (body: Record<string, unknown>) => {
    try {
      setPerson(await api<PersonSummary>("PATCH", `/api/people/${id}`, body));
      forgetPeople();
      setRenaming(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  // Takes the person apart; if none of their faces were placed by a user they are gone, so back to People.
  const rebuild = async () => {
    if (!person || !confirm(`Rebuild ${person.name ?? "this person"}?\n\n${REBUILD_WARNING}`)) return;
    try {
      const r = await api<RebuildResult>("POST", `/api/people/${id}/rebuild`, {});
      forgetPeople();
      if (r.gone) navigate("/people", true);
      else (setVersion((v) => v + 1), setListed((v) => v + 1));
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  const merge = async (target: PersonSummary) => {
    try {
      await api<PersonSummary>("POST", `/api/people/${target.id}/merge`, { from: id });
      forgetPeople();
      navigate(`/people/${target.id}`, true);
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  // The strip: merge with a look-alike, or say they are different people. A merge may leave this person behind.
  const resolve = async (other: PersonSummary, what: "merge" | "different") => {
    if (!person) return;
    setError("");
    try {
      if (what === "different") {
        await differentPair(person, other);
        setVersion((v) => v + 1);
        return;
      }
      const { keep } = await mergePair(person, other);
      if (keep.id !== id) navigate(`/people/${keep.id}`, true);
      else setListed((v) => v + 1);
      setVersion((v) => v + 1);
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  return (
    <>
      <Browser
        user={user} base={`/people/${id}`} facesDefault person={id} personName={person?.name} title={person ? personLabel(person) : "Person"}
        version={listed} onChanged={() => setVersion((v) => v + 1)}
      >
        {error && <p class="error">{error}</p>}
        {person && (
          <p class="muted">
            {person.faces.toLocaleString()} {person.faces === 1 ? "face" : "faces"}
            {person.hidden && ", hidden from the picker"}
            {person.name === null && ". Not named yet."}
          </p>
        )}
        {edit && person && renaming === null && (
          <div class="row wrap">
            <button class="btn small" onClick={() => setRenaming(person.name ?? "")}>
              {person.name === null ? "Name" : "Rename"}
            </button>
            <button class="btn small" onClick={() => void patch({ hidden: !person.hidden })}>
              {person.hidden ? "Show" : "Hide"}
            </button>
            <button class="btn small" onClick={() => setMerging(true)}>
              Merge into...
            </button>
            <button class="btn small" onClick={() => void rebuild()}>
              Rebuild
            </button>
          </div>
        )}
        {edit && renaming !== null && (
          <form
            class="row"
            onSubmit={(e) => {
              e.preventDefault();
              void patch({ name: renaming });
            }}
          >
            <input class="input" autofocus placeholder="Name" value={renaming} onInput={(e) => setRenaming(e.currentTarget.value)} aria-label="Name" />
            <button class="btn primary" type="submit">
              Save
            </button>
            <button class="btn" type="button" onClick={() => setRenaming(null)}>
              Cancel
            </button>
          </form>
        )}
        {merging && (
          <section class="card stack">
            <h2>Merge into</h2>
            <PersonList people={people} similar={similar} exclude={[id]} onPick={(p) => void merge(p)} />
            <button class="btn" onClick={() => setMerging(false)}>
              Cancel
            </button>
          </section>
        )}
        {edit && person && similar.length > 0 && !merging && (
          <section class="stack">
            <h2>Possibly the same person</h2>
            {similar.slice(0, 3).map((s) => (
              <div key={s.person.id} class="card stack suggestion">
                <div class="sides small">
                  <Side person={person} faces={s.mine} onOpen={setViewing} />
                  <Side person={s.person} faces={s.theirs} onOpen={setViewing} />
                </div>
                <p class="muted center-text">{percent(s.score)} alike</p>
                <div class="row">
                  <button class="btn primary grow" onClick={() => void resolve(s.person, "merge")}>
                    Merge
                  </button>
                  <button class="btn grow" onClick={() => void resolve(s.person, "different")}>
                    Different people
                  </button>
                </div>
              </div>
            ))}
          </section>
        )}
      </Browser>
      {viewing && <PhotoViewer user={user} face={viewing} onClose={() => setViewing(null)} />}
    </>
  );
}
