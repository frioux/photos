import { useEffect, useRef, useState } from "preact/hooks";
import type { AutoMerge, FaceCorrectionResult, FaceRef, PeopleResponse, PersonFace, PersonFacesResponse, PersonSummary, User } from "../shared/types";
import { api, errorMessage } from "./api";
import { PhotoViewer } from "./Lightbox";
import { differentPair, FaceButton, mergePair, percent, Side } from "./merge";
import { Crop, PersonList, useSimilar } from "./PeoplePicker";
import { faceUrl, forgetPeople, loadPeople, personLabel } from "./people";
import { go, navigate } from "./router";

function Card({ p }: { p: PersonSummary }) {
  return (
    <a class={`person${p.hidden ? " dim" : ""}`} href={`/people/${p.id}`} onClick={go(`/people/${p.id}`)}>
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

export function PeopleScreen({ user }: { user: User }) {
  const edit = user.role !== "viewer";
  const [data, setData] = useState<PeopleResponse | null>(null);
  const [hidden, setHidden] = useState(false);
  const [error, setError] = useState("");
  const [viewing, setViewing] = useState<FaceRef | null>(null);
  const reload = () =>
    loadPeople(true)
      .then(setData)
      .catch((e) => setError(errorMessage(e)));
  useEffect(() => void reload(), []);
  const shown = (data?.people ?? []).filter((p) => hidden || !p.hidden);
  const named = shown.filter((p) => p.name !== null);
  const suggested = shown.filter((p) => p.name === null);
  return (
    <div class="screen">
      <header class="bar">
        <a class="btn small" href="/" onClick={go("/")}>
          Timeline
        </a>
        <h1>People</h1>
        <a class="btn small" href="/account" onClick={go("/account")}>
          {user.name}
        </a>
      </header>
      <div class="scroll pad stack">
        {error && <p class="error">{error}</p>}
        {!data && !error && <p class="muted">Loading...</p>}
        {data && (
          <>
            <h2>Named</h2>
            {named.length === 0 && <p class="muted">Nobody is named yet. Open a suggestion below and give it a name.</p>}
            <div class="people">{named.map((p) => <Card key={p.id} p={p} />)}</div>
            {edit && (
              <a class="btn primary" href="/people/review" onClick={go("/people/review")}>
                Review possible matches
              </a>
            )}
            {edit && <AutoMerges user={user} onUndone={() => void reload()} onOpen={setViewing} />}
            <h2>Suggestions</h2>
            {suggested.length === 0 && <p class="muted">No groups of similar faces are waiting. They appear as the runner indexes photos.</p>}
            <div class="people">{suggested.map((p) => <Card key={p.id} p={p} />)}</div>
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

type Picking = "move" | "merge" | null;

export function PersonScreen({ user, id }: { user: User; id: number }) {
  const edit = user.role !== "viewer";
  const [person, setPerson] = useState<PersonSummary | null>(null);
  const [faces, setFaces] = useState<PersonFace[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [picking, setPicking] = useState<Picking>(null);
  const [people, setPeople] = useState<PersonSummary[]>([]);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const [viewing, setViewing] = useState<FaceRef | null>(null);
  const similar = useSimilar(edit ? id : null, version);
  const loadingPage = useRef(false);

  const load = async (cursor: string | null) => {
    if (loadingPage.current) return;
    loadingPage.current = true;
    setLoading(true);
    try {
      const r = await api<PersonFacesResponse>("GET", `/api/people/${id}/faces${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
      setPerson(r.person);
      setFaces((f) => (cursor ? [...f, ...r.faces] : r.faces));
      setNext(r.nextCursor);
      setError("");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      loadingPage.current = false;
      setLoading(false);
    }
  };
  useEffect(() => void load(null), [id]);
  useEffect(() => {
    if (picking) loadPeople(true).then((r) => setPeople(r.people)).catch((e) => setError(errorMessage(e)));
  }, [picking]);

  const toggle = (faceId: number) =>
    setSelected((s) => {
      const n = new Set(s);
      if (!n.delete(faceId)) n.add(faceId);
      return n;
    });
  const done = async () => {
    forgetPeople();
    setSelected(new Set());
    setSelecting(false);
    setPicking(null);
    setFaces([]);
    await load(null);
  };

  const act = async (body: Record<string, unknown>) => {
    setError("");
    try {
      await api<FaceCorrectionResult>("PATCH", "/api/faces", { ids: [...selected], ...body });
      await done();
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  const patch = async (body: Record<string, unknown>) => {
    try {
      setPerson(await api<PersonSummary>("PATCH", `/api/people/${id}`, body));
      forgetPeople();
      setRenaming(null);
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
      else await done();
      setVersion((v) => v + 1);
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  const open = (f: PersonFace) => setViewing(f);

  // The next page is asked for as the end of the list comes within a few rows of the screen, as the timeline does.
  // After a failure it waits for the button instead, so a broken connection is not asked over and over.
  const more = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = more.current;
    if (!el || !next || error) return;
    const seen = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && void load(next), {
      root: el.closest(".scroll"),
      rootMargin: "0px 0px 800px 0px",
    });
    seen.observe(el);
    return () => seen.disconnect();
  }, [next, error, faces.length]);

  return (
    <div class="screen">
      <header class="bar">
        <a class="btn small" href="/people" onClick={go("/people")}>
          People
        </a>
        <h1>{person ? personLabel(person) : "Person"}</h1>
        {person && (
          <a class="btn small" href={`/?people=${id}`} onClick={go(`/?people=${id}`)}>
            Photos
          </a>
        )}
      </header>
      <div class="scroll pad stack">
        {error && <p class="error">{error}</p>}
        {person && (
          <p class="muted">
            {person.faces.toLocaleString()} {person.faces === 1 ? "face" : "faces"}
            {person.hidden && ", hidden from the picker"}
            {person.name === null && ". Not named yet."}
          </p>
        )}
        {edit && person && renaming === null && !selecting && (
          <div class="row wrap">
            <button class="btn small" onClick={() => setRenaming(person.name ?? "")}>
              {person.name === null ? "Name" : "Rename"}
            </button>
            <button class="btn small" onClick={() => void patch({ hidden: !person.hidden })}>
              {person.hidden ? "Show" : "Hide"}
            </button>
            <button class="btn small" onClick={() => setPicking("merge")}>
              Merge into...
            </button>
            <button class="btn small" disabled={faces.length === 0} onClick={() => setSelecting(true)}>
              Select faces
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
        {selecting && (
          <div class="row wrap sticky">
            <span class="muted grow">{selected.size} selected</span>
            <button class="btn small clip" disabled={!selected.size} onClick={() => void act({ personId: id })}>
              {person?.name ? `This is ${person.name}` : "Confirm"}
            </button>
            <button class="btn small" disabled={!selected.size} onClick={() => setPicking("move")}>
              Move to...
            </button>
            <button class="btn small danger" disabled={!selected.size} onClick={() => void act({ reject: true })}>
              Not this person
            </button>
            <button class="btn small" onClick={() => (setSelecting(false), setSelected(new Set()))}>
              Cancel
            </button>
          </div>
        )}
        {picking && (
          <section class="card stack">
            <h2>{picking === "move" ? `Move ${selected.size} to` : "Merge into"}</h2>
            <PersonList
              people={people}
              similar={similar}
              exclude={[id]}
              onPick={(p) => (picking === "move" ? void act({ personId: p.id }) : void merge(p))}
              onNew={picking === "move" ? (name) => void act({ newPerson: name }) : undefined}
            />
            <button class="btn" onClick={() => setPicking(null)}>
              Cancel
            </button>
          </section>
        )}
        {edit && person && similar.length > 0 && !selecting && !picking && (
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
        <div class="faces-grid">
          {faces.map((f) => (
            <button
              key={f.id}
              class={`facetile${selected.has(f.id) ? " on" : ""}`}
              onClick={() => (selecting ? toggle(f.id) : open(f))}
              aria-pressed={selecting ? selected.has(f.id) : undefined}
              aria-label={selecting ? "Select this face" : "Open this photo"}
            >
              <img src={faceUrl(f.id)} alt="" loading="lazy" draggable={false} />
              {f.assignedBy === "user" && <span class="badge">&#10003;</span>}
            </button>
          ))}
        </div>
        {loading && <p class="muted">Loading...</p>}
        {!loading && faces.length === 0 && !error && <p class="muted">No faces.</p>}
        {next && !loading && error && (
          <button class="btn" onClick={() => void load(next)}>
            More faces
          </button>
        )}
        <div ref={more} />
      </div>
      {viewing && <PhotoViewer user={user} face={viewing} onClose={() => setViewing(null)} />}
    </div>
  );
}
