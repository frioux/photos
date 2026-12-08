import { useEffect, useState } from "preact/hooks";
import type { PersonSummary, SimilarPerson } from "../shared/types";
import { api } from "./api";
import { percent } from "./merge";
import { faceUrl, loadPeople, personLabel } from "./people";

export function Crop({ id, size = 40 }: { id: number | null; size?: number }) {
  return id === null ? (
    <span class="crop empty" style={{ width: `${size}px`, height: `${size}px` }} />
  ) : (
    <img class="crop" src={faceUrl(id)} width={size} height={size} alt="" loading="lazy" draggable={false} />
  );
}

export function usePeople(): PersonSummary[] | null {
  const [people, setPeople] = useState<PersonSummary[] | null>(null);
  useEffect(() => {
    let live = true;
    loadPeople()
      .then((r) => live && setPeople(r.people))
      .catch(() => live && setPeople([]));
    return () => void (live = false);
  }, []);
  return people;
}

// Who `id` looks like, most alike first (editors only: viewers get nothing). `version` makes it load again.
export function useSimilar(id: number | null, version = 0): SimilarPerson[] {
  const [similar, setSimilar] = useState<SimilarPerson[]>([]);
  useEffect(() => {
    setSimilar([]);
    if (id === null) return;
    let live = true;
    api<{ similar: SimilarPerson[] }>("GET", `/api/people/${id}/similar?limit=100`)
      .then((r) => live && setSimilar(r.similar))
      .catch(() => {}); // the order is a help, not a need
    return () => void (live = false);
  }, [id, version]);
  return similar;
}

// Type to filter, tap to choose. `onNew` (editors) offers to make a person of the typed name. `similar` puts the
// people most like the one (or the faces) at hand first, with how alike, and the rest follow alphabetically.
export function PersonList({ people, onPick, onNew, exclude = [], similar = [] }: {
  people: PersonSummary[];
  onPick: (p: PersonSummary) => void;
  onNew?: (name: string) => void;
  exclude?: number[];
  similar?: SimilarPerson[];
}) {
  const [text, setText] = useState("");
  const q = text.trim().toLowerCase();
  const scores = new Map(similar.map((s) => [s.person.id, s.score]));
  const name = (p: PersonSummary) => p.name ?? "";
  const shown = people
    .filter((p) => !p.hidden && !exclude.includes(p.id) && (q ? name(p).toLowerCase().includes(q) : p.name !== null || scores.has(p.id)))
    .sort((a, b) => (scores.get(b.id) ?? -1) - (scores.get(a.id) ?? -1) || name(a).localeCompare(name(b), undefined, { sensitivity: "base" }) || a.id - b.id)
    .slice(0, 50);
  // Return takes the person of exactly that name, else makes one. The offer to make one sits above the list, where
  // a long list of near matches cannot push it out of sight.
  const exact = q ? shown.find((p) => name(p).toLowerCase() === q) : undefined;
  const enter = () => (exact ? onPick(exact) : q && onNew?.(text.trim()));
  return (
    <div class="stack">
      <input
        class="input" placeholder="Type a name" value={text} onInput={(e) => setText(e.currentTarget.value)} aria-label="Find a person" enterkeyhint="done"
        onKeyDown={(e) => e.key === "Enter" && !e.isComposing && enter()}
      />
      {onNew && q && !exact && (
        <button class="btn" onClick={() => onNew(text.trim())}>
          New person "{text.trim()}"
        </button>
      )}
      <ul class="list">
        {shown.map((p) => (
          <li key={p.id}>
            <button class="item folder" onClick={() => onPick(p)}>
              <Crop id={p.coverFaceId} />
              <span class="grow">{personLabel(p)}</span>
              {scores.has(p.id) && <span class="muted score" title="How alike">{percent(scores.get(p.id)!)}</span>}
              <span class="muted">{p.faces.toLocaleString()}</span>
            </button>
          </li>
        ))}
        {shown.length === 0 && <li class="muted">{q ? "Nobody by that name." : "No named people yet."}</li>}
      </ul>
    </div>
  );
}
