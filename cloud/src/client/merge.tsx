import type { PersonSummary } from "../shared/types";
import { api } from "./api";
import { faceUrl, forgetPeople, personLabel } from "./people";

export const percent = (score: number) => `${Math.round(score * 100)}%`;

// Which of two people stays when they are merged: the named one; of two named or two unnamed, the one with more faces.
export function survivor(a: PersonSummary, b: PersonSummary): { keep: PersonSummary; drop: PersonSummary } {
  const keepA = (a.name === null) !== (b.name === null) ? a.name !== null : a.faces !== b.faces ? a.faces > b.faces : a.id < b.id;
  return keepA ? { keep: a, drop: b } : { keep: b, drop: a };
}

export async function mergePair(a: PersonSummary, b: PersonSummary): Promise<{ keep: PersonSummary; drop: PersonSummary }> {
  const s = survivor(a, b);
  await api<PersonSummary>("POST", `/api/people/${s.keep.id}/merge`, { from: s.drop.id });
  forgetPeople();
  return s;
}

export async function differentPair(a: PersonSummary, b: PersonSummary): Promise<void> {
  await api("POST", `/api/people/${a.id}/different`, { other: b.id });
  forgetPeople();
}

// One side of a pair: the face that best shows the match, large, and up to two more beneath it.
export function Side({ person, faces }: { person: PersonSummary; faces: number[] }) {
  const [first, ...rest] = faces;
  return (
    <div class="side">
      {first === undefined ? <span class="crop empty square" /> : <img class="square" src={faceUrl(first)} alt="" draggable={false} />}
      {rest.length > 0 && (
        <div class="more">
          {rest.slice(0, 2).map((f) => <img key={f} src={faceUrl(f)} alt="" loading="lazy" draggable={false} />)}
        </div>
      )}
      <span class="name">{personLabel(person)}</span>
      <span class="muted">{person.faces.toLocaleString()} {person.faces === 1 ? "face" : "faces"}</span>
    </div>
  );
}
