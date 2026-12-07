import { useEffect, useMemo, useState } from "preact/hooks";
import type { BulkRebuildResult, Change, FaceRef, MergeResult, MixedPerson, PeopleResponse, PersonSummary, RebuildResult, User } from "../shared/types";
import { api, errorMessage } from "./api";
import { Browser } from "./Browser";
import { FilterPanel } from "./FilterPanel";
import { browseUrl, filterQuery, hasFilters, parseSearch, PEOPLE, PERSON } from "./filters";
import type { Filters } from "./filters";
import { PhotoViewer } from "./Lightbox";
import { ChangePicture, clearNotice, differentPair, FaceButton, mergePair, offerUndo, percent, RebuildControl, Side, undoChange, useUndone } from "./merge";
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

const CHANGES_FIRST = 5;

// One line saying what a change did.
function describe(c: Change): string {
  const who = c.person ? personLabel(c.person) : personLabel({ name: c.name });
  const n = `${c.faces.toLocaleString()} ${c.faces === 1 ? "face" : "faces"}`;
  if (c.kind === "rebuild") return `Rebuilt ${who}: ${n} sent back to be sorted`;
  const from = personLabel({ name: c.name });
  if (c.kind === "merge") return `Merged ${from} into ${who}: ${n}`;
  return `Merged automatically: ${from} into ${who}, ${n}${c.score === null ? "" : `, ${percent(c.score)} alike`}`;
}

// What changed lately (merges the runner made, yours, and rebuilds), newest first, each with an Undo; the faces that
// moved open their photos. The owner can turn the automatic merging off.
function Changes({ user, onOpen }: { user: User; onOpen: (f: FaceRef) => void }) {
  const [state, setState] = useState<{ enabled: boolean; changes: Change[] } | null>(null);
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState("");
  const undone = useUndone();
  useEffect(() => {
    api<{ enabled: boolean; changes: Change[] }>("GET", "/api/changes")
      .then(setState)
      .catch((e) => setError(errorMessage(e)));
  }, [undone]);
  const undo = async (id: number) => {
    setBusy(id);
    setError("");
    clearNotice();
    try {
      await undoChange(id);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };
  const toggle = async (enabled: boolean) => {
    setError("");
    try {
      await api("PUT", "/api/auto-merge", { enabled });
      setState((st) => st && { ...st, enabled });
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  if (!state || (!state.changes.length && user.role !== "owner" && !error)) return null;
  const shown = all ? state.changes : state.changes.slice(0, CHANGES_FIRST);
  return (
    <section class="stack changes">
      <h2>Recent changes</h2>
      {error && <p class="error">{error}</p>}
      {state.changes.length === 0 && <p class="muted">Nothing lately.</p>}
      <ul class="list">
        {shown.map((c) => (
          <li key={c.id} class="item col automerge">
            {c.moved.length > 0 && (
              <div class="moved">
                {c.moved.map((f) => <FaceButton key={f.id} face={f} onOpen={onOpen} />)}
                {c.person && (
                  <>
                    <span class="muted" aria-label="joined">&rarr;</span>
                    <a href={`/people/${c.person.id}`} onClick={go(`/people/${c.person.id}`)} aria-label={personLabel(c.person)}>
                      <Crop id={c.person.coverFaceId} size={44} />
                    </a>
                  </>
                )}
              </div>
            )}
            <div class="row center-y">
              <span class="grow">
                {describe(c)}
                <span class="muted block">{new Date(c.at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</span>
              </span>
              <button class="btn small" disabled={busy !== null} onClick={() => void undo(c.id)}>
                {busy === c.id ? "Undoing..." : "Undo"}
              </button>
            </div>
          </li>
        ))}
      </ul>
      {state.changes.length > CHANGES_FIRST && (
        <button class="btn small more-btn" onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `Show ${state.changes.length - CHANGES_FIRST} more`}
        </button>
      )}
      {user.role === "owner" && (
        <label class="check">
          <input type="checkbox" checked={state.enabled} onChange={(e) => void toggle(e.currentTarget.checked)} /> Merge similar groups automatically
        </label>
      )}
    </section>
  );
}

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
  const done = () => {
    void load();
    onChanged();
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
                <div class="row center-y wrap">
                  <a href={`/people/${m.person.id}`} onClick={go(`/people/${m.person.id}`)} aria-label={personLabel(m.person)}>
                    <Crop id={m.person.coverFaceId} size={44} />
                  </a>
                  <span class="grow">
                    <a href={`/people/${m.person.id}`} onClick={go(`/people/${m.person.id}`)}>{m.person.name ?? "unnamed"}</a>
                    <span class="muted block">
                      {m.person.faces.toLocaleString()} {m.person.faces === 1 ? "face" : "faces"}, twice in {m.twice.toLocaleString()} {m.twice === 1 ? "photo" : "photos"}
                    </span>
                  </span>
                  <RebuildControl ids={[m.person.id]} subject={personLabel(m.person)} onDone={done} />
                </div>
              </li>
            ))}
          </ul>
          <RebuildControl ids={mixed.map((m) => m.person.id)} subject={`these ${mixed.length} people`} label="Rebuild all" primary onDone={done} />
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
  const [attempt, setAttempt] = useState(0);
  const undone = useUndone();
  useEffect(() => {
    let live = true;
    api<PeopleResponse>("GET", `/api/people?hidden=1${query ? `&${query}` : ""}`)
      .then((r) => live && (setData(r), setError("")))
      .catch((e) => live && setError(errorMessage(e)));
    return () => void (live = false);
  }, [query, version, undone, attempt]);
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
        {!data && error && (
          <button class="btn" onClick={() => (setError(""), setAttempt((a) => a + 1))}>
            Retry
          </button>
        )}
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
            {edit && <MixedUp key={`${version}-${undone}`} onChanged={() => setVersion((v) => v + 1)} />}
            {edit && <Changes user={user} onOpen={setViewing} />}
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
  const [changing, setChanging] = useState(false);
  const [people, setPeople] = useState<PersonSummary[]>([]);
  const [renaming, setRenaming] = useState<string | null>(null);
  // A merge or a verdict on a look-alike is on its way: a second tap would merge a person who is already gone.
  const [busy, setBusy] = useState(false);
  // `version` loads the person and the look-alikes again; `listed` the faces.
  const [version, setVersion] = useState(0);
  const [listed, setListed] = useState(0);
  const [viewing, setViewing] = useState<FaceRef | null>(null);
  const undone = useUndone();
  const similar = useSimilar(edit ? id : null, version + undone);

  useEffect(() => {
    api<PersonSummary>("GET", `/api/people/${id}`)
      .then((p) => (setPerson(p), setError("")))
      .catch((e) => setError(errorMessage(e)));
  }, [id, version, undone]);
  useEffect(() => {
    if (merging) loadPeople(true).then((r) => setPeople(r.people)).catch((e) => setError(errorMessage(e)));
  }, [merging]);

  const patch = async (body: Record<string, unknown>) => {
    clearNotice();
    try {
      setPerson(await api<PersonSummary>("PATCH", `/api/people/${id}`, body));
      forgetPeople();
      setRenaming(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  // An unnamed person with no faces left is gone after a rebuild, so back to People.
  const rebuilt = (r: RebuildResult | BulkRebuildResult) => {
    if (r.gone === true) navigate("/people", true);
    else (setVersion((v) => v + 1), setListed((v) => v + 1));
  };
  const merge = async (target: PersonSummary) => {
    if (busy) return;
    setBusy(true);
    clearNotice();
    try {
      const r = await api<MergeResult>("POST", `/api/people/${target.id}/merge`, { from: id });
      forgetPeople();
      navigate(`/people/${target.id}`, true);
      offerUndo(`Merged ${personLabel(person ?? { name: null })} into ${personLabel(target)}.`, r.entries);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  // The strip: merge with a look-alike, or say they are different people. A merge may leave this person behind.
  const resolve = async (other: PersonSummary, what: "merge" | "different") => {
    if (!person || busy) return;
    setBusy(true);
    setError("");
    clearNotice();
    try {
      if (what === "different") {
        await differentPair(person, other);
        setVersion((v) => v + 1);
        return;
      }
      const { keep, offerUndo: offer } = await mergePair(person, other);
      if (keep.id !== id) navigate(`/people/${keep.id}`, true);
      else setListed((v) => v + 1);
      setVersion((v) => v + 1);
      offer();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Browser
        user={user} base={`/people/${id}`} facesDefault person={id} personName={person?.name} title={person ? personLabel(person) : "Person"}
        version={listed + undone} onChanged={() => setVersion((v) => v + 1)}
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
            {person.coverFaceId !== null && (
              <button class="btn small" aria-expanded={changing} onClick={() => (clearNotice(), setChanging(!changing))}>
                Change picture
              </button>
            )}
            <button class="btn small" onClick={() => setMerging(true)}>
              Merge into...
            </button>
            <RebuildControl ids={[id]} subject={personLabel(person)} onDone={rebuilt} />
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
        {edit && changing && (
          <ChangePicture
            id={id}
            onCancel={() => setChanging(false)}
            onDone={(p) => (setPerson(p), setChanging(false), setError(""), setListed((v) => v + 1))}
          />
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
                  <button class="btn primary grow" disabled={busy} onClick={() => void resolve(s.person, "merge")}>
                    Merge
                  </button>
                  <button class="btn grow" disabled={busy} onClick={() => void resolve(s.person, "different")}>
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
