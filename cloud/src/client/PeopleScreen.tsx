import { useEffect, useRef, useState } from "preact/hooks";
import type { FaceCorrectionResult, PeopleResponse, PersonFace, PersonFacesResponse, PersonSummary, User } from "../shared/types";
import { api, errorMessage } from "./api";
import { PersonList } from "./PeoplePicker";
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

export function PeopleScreen({ user }: { user: User }) {
  const [data, setData] = useState<PeopleResponse | null>(null);
  const [hidden, setHidden] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    loadPeople(true)
      .then(setData)
      .catch((e) => setError(errorMessage(e)));
  }, []);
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

  const open = (f: PersonFace) => navigate(`/?photo=${f.photoId}`);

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
              exclude={[id]}
              onPick={(p) => (picking === "move" ? void act({ personId: p.id }) : void merge(p))}
              onNew={picking === "move" ? (name) => void act({ newPerson: name }) : undefined}
            />
            <button class="btn" onClick={() => setPicking(null)}>
              Cancel
            </button>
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
        {next && !loading && (
          <button class="btn" onClick={() => void load(next)}>
            More faces
          </button>
        )}
      </div>
    </div>
  );
}
