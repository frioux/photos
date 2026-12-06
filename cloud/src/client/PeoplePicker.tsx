import { useEffect, useState } from "preact/hooks";
import type { PersonSummary } from "../shared/types";
import type { Filters } from "./filters";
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

// Type to filter, tap to choose. `onNew` (editors) offers to make a person of the typed name.
export function PersonList({ people, onPick, onNew, exclude = [] }: {
  people: PersonSummary[];
  onPick: (p: PersonSummary) => void;
  onNew?: (name: string) => void;
  exclude?: number[];
}) {
  const [text, setText] = useState("");
  const q = text.trim().toLowerCase();
  const shown = people.filter((p) => !p.hidden && !exclude.includes(p.id) && (q ? (p.name ?? "").toLowerCase().includes(q) : p.name !== null)).slice(0, 50);
  return (
    <div class="stack">
      <input class="input" placeholder="Type a name" value={text} onInput={(e) => setText(e.currentTarget.value)} aria-label="Find a person" />
      <ul class="list">
        {shown.map((p) => (
          <li key={p.id}>
            <button class="item folder" onClick={() => onPick(p)}>
              <Crop id={p.coverFaceId} />
              <span class="grow">{personLabel(p)}</span>
              <span class="muted">{p.faces.toLocaleString()}</span>
            </button>
          </li>
        ))}
        {shown.length === 0 && <li class="muted">{q ? "Nobody by that name." : "No named people yet."}</li>}
      </ul>
      {onNew && q && (
        <button class="btn" onClick={() => onNew(text.trim())}>
          New person "{text.trim()}"
        </button>
      )}
    </div>
  );
}

// The people a search is for, as chips; shown under the header so the state is visible with the panel closed.
export function SelectedPeople({ filters, onChange }: { filters: Filters; onChange: (f: Filters) => void }) {
  const people = usePeople();
  if (!filters.people.length) return null;
  return (
    <div class="chips" role="group" aria-label="People">
      {filters.people.map((id) => {
        const p = people?.find((x) => x.id === id);
        return (
          <button key={id} class="chip" onClick={() => onChange({ ...filters, people: filters.people.filter((x) => x !== id) })} aria-label={`Remove ${p ? personLabel(p) : "person"}`}>
            <Crop id={p?.coverFaceId ?? null} size={24} />
            <span>{p ? personLabel(p) : `#${id}`}</span>
            <span aria-hidden="true">&times;</span>
          </button>
        );
      })}
      {filters.people.length > 1 && (
        <span class="seg" role="group" aria-label="Match">
          {(["all", "any"] as const).map((m) => (
            <button key={m} class={`btn small${filters.mode === m ? " primary" : ""}`} aria-pressed={filters.mode === m} onClick={() => onChange({ ...filters, mode: m })}>
              {m === "all" ? "All of them" : "Any of them"}
            </button>
          ))}
        </span>
      )}
    </div>
  );
}

// In the filter panel: pick the people to look for.
export function PeoplePicker({ filters, onChange }: { filters: Filters; onChange: (f: Filters) => void }) {
  const people = usePeople();
  if (people !== null && !people.some((p) => !p.hidden && p.name !== null)) return null;
  return (
    <div class="stack">
      <h3>People</h3>
      {people === null ? <p class="muted">Loading...</p> : (
        <PersonList people={people} exclude={filters.people} onPick={(p) => onChange({ ...filters, people: [...filters.people, p.id].slice(0, 10) })} />
      )}
    </div>
  );
}
