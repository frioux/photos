import type { FaceRef, PersonSummary } from "../shared/types";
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

// A face crop that opens the photo it is on.
export function FaceButton({ face, onOpen, class: cls }: { face: FaceRef; onOpen: (f: FaceRef) => void; class?: string }) {
  return (
    <button class={`facebtn${cls ? ` ${cls}` : ""}`} aria-label="Open this photo" onClick={() => onOpen(face)}>
      <img src={faceUrl(face.id)} alt="" loading="lazy" draggable={false} />
    </button>
  );
}

// One side of a pair: the face that best shows the match, large, and up to two more beneath it. A face opens its photo.
export function Side({ person, faces, onOpen }: { person: PersonSummary; faces: FaceRef[]; onOpen: (f: FaceRef) => void }) {
  const [first, ...rest] = faces;
  return (
    <div class="side">
      {first === undefined ? <span class="crop empty square" /> : <FaceButton class="square" face={first} onOpen={onOpen} />}
      {rest.length > 0 && (
        <div class="more">
          {rest.slice(0, 2).map((f) => <FaceButton key={f.id} face={f} onOpen={onOpen} />)}
        </div>
      )}
      <span class="name">{personLabel(person)}</span>
      <span class="muted">{person.faces.toLocaleString()} {person.faces === 1 ? "face" : "faces"}</span>
    </div>
  );
}
