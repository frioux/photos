import { useEffect, useState } from "preact/hooks";
import type { BulkRebuildResult, FaceRef, MergeResult, PersonPictures, PersonSummary, RebuildResult } from "../shared/types";
import { api, errorMessage } from "./api";
import { faceUrl, forgetPeople, personLabel } from "./people";
import { navigate, useLocation } from "./router";
import { createStore, useStore } from "./store";

export const percent = (score: number) => `${Math.round(score * 100)}%`;

// Which of two people stays when they are merged: the named one; of two named or two unnamed, the one with more faces.
export function survivor(a: PersonSummary, b: PersonSummary): { keep: PersonSummary; drop: PersonSummary } {
  const keepA = (a.name === null) !== (b.name === null) ? a.name !== null : a.faces !== b.faces ? a.faces > b.faces : a.id < b.id;
  return keepA ? { keep: a, drop: b } : { keep: b, drop: a };
}

// Merges two people and says which stayed. The caller navigates if it must, then calls `offerUndo` (see UndoNotice).
export async function mergePair(a: PersonSummary, b: PersonSummary): Promise<{ keep: PersonSummary; drop: PersonSummary; offerUndo: () => void }> {
  const s = survivor(a, b);
  clearNotice();
  const r = await api<MergeResult>("POST", `/api/people/${s.keep.id}/merge`, { from: s.drop.id });
  forgetPeople();
  return { ...s, offerUndo: () => offerUndo(`Merged ${personLabel(s.drop)} into ${personLabel(s.keep)}.`, r.entries) };
}

// ---- undo ----

// The one notice on screen: what just happened and the log entries that take it back. It belongs to the page it was made
// on, and goes with the next action or when the user leaves that page.
// `restore` takes the action back in place of the log entries (a deletion has none), and `ttl` (ms) dismisses the notice by itself.
interface Notice { text: string; entries: number[]; path: string; restore?: () => Promise<void>; ttl?: number }
const notice = createStore<Notice | null>(null);
// Counts the undos, so that a screen showing people loads them again.
const undone = createStore(0);

export const clearNotice = () => {
  if (notice.get()) notice.set(null);
};

// Call it after any navigation the action causes: the notice stays on the page the user ends up on.
export const offerUndo = (text: string, entries: number[]) => notice.set({ text, entries, path: location.pathname });

// A notice whose Undo is `restore`, which goes by itself after `ttl` ms.
export const offerRestore = (text: string, restore: () => Promise<void>, ttl: number) => notice.set({ text, entries: [], path: location.pathname, restore, ttl });

export const useUndone = () => useStore(undone);

// Takes a change back and returns the person it concerns.
export async function undoChange(id: number): Promise<PersonSummary> {
  const r = await api<{ person: PersonSummary }>("POST", `/api/changes/${id}/undo`, {});
  forgetPeople();
  undone.set(undone.get() + 1);
  return r.person;
}

// Fixed above the bottom edge so that it is in view wherever the page is scrolled. After an Undo it shows the person
// it brought back, except on the People screens, which are not about one person.
export function UndoNotice() {
  const n = useStore(notice);
  const { path } = useLocation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (n && n.path !== path) notice.set(null);
    setError("");
  }, [n?.text, path]);
  // A notice with a lifetime goes when it is up, unless an Undo is under way; a new notice starts its own.
  useEffect(() => {
    if (!n?.ttl || busy) return;
    const timer = setTimeout(() => notice.set(null), n.ttl);
    return () => clearTimeout(timer);
  }, [n, busy]);
  if (!n || n.path !== path) return null;
  const undo = async () => {
    setBusy(true);
    setError("");
    let person: PersonSummary | null = null;
    const left = [...n.entries];
    try {
      if (n.restore) {
        await n.restore();
        notice.set(null);
        return;
      }
      while (left.length) {
        person = await undoChange(left[left.length - 1]);
        left.pop();
      }
      notice.set(null);
      if (person && n.path !== "/people" && n.path !== "/people/review") navigate(`/people/${person.id}`, true);
    } catch (e) {
      if (left.length !== n.entries.length) notice.set({ ...n, entries: left });
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="notice" role="status">
      <div class="grow">
        {n.text}
        {error && <span class="error block">{error}</span>}
      </div>
      {(n.entries.length > 0 || n.restore) && (
        <button class="btn small primary" disabled={busy} onClick={() => void undo()}>
          {busy ? "Undoing..." : "Undo"}
        </button>
      )}
      <button class="btn small" disabled={busy} onClick={() => notice.set(null)}>
        Dismiss
      </button>
    </div>
  );
}

// ---- rebuild ----

const REBUILD_WARNING =
  "Faces the program guessed are sorted again. Faces you placed stay. The name stays, and the group that forms around its picture gets it back. A person with no name and no faces left goes away. You can undo this from People for 30 days.";

// A Rebuild button that asks in the page (not in a dialog the browser may suppress), shows that it is working, and
// says what happened; an error shows right here. `onDone` runs before the Undo notice is made, so it can navigate.
export function RebuildControl({ ids, subject, label = "Rebuild", primary, onDone }: {
  ids: number[];
  subject: string;
  label?: string;
  primary?: boolean;
  onDone?: (r: RebuildResult | BulkRebuildResult) => void;
}) {
  const [stage, setStage] = useState<"idle" | "asking" | "busy">("idle");
  const [error, setError] = useState("");
  const run = async () => {
    setStage("busy");
    setError("");
    try {
      const r = ids.length === 1 ? await api<RebuildResult>("POST", `/api/people/${ids[0]}/rebuild`, {}) : await api<BulkRebuildResult>("POST", "/api/people/rebuild", { ids });
      forgetPeople();
      setStage("idle");
      onDone?.(r);
      const sent = r.released === 0 ? "no guessed faces to send back" : `sent ${r.released.toLocaleString()} faces back to be sorted${r.kept ? `, kept ${r.kept.toLocaleString()}` : ""}`;
      offerUndo(`Rebuilt ${subject}: ${sent}.`, r.entries);
    } catch (e) {
      setStage("asking");
      setError(errorMessage(e));
    }
  };
  if (stage === "idle") {
    return (
      <>
        <button class={`btn small${primary ? " primary" : ""}`} onClick={() => (clearNotice(), setError(""), setStage("asking"))}>
          {label}
        </button>
        {error && <span class="error block">{error}</span>}
      </>
    );
  }
  return (
    <div class="card stack rebuild">
      <p>Rebuild {subject}? {REBUILD_WARNING}</p>
      {error && <p class="error">{error}</p>}
      <div class="row">
        <button class="btn primary" disabled={stage === "busy"} onClick={() => void run()}>
          {stage === "busy" ? "Rebuilding..." : "Rebuild"}
        </button>
        <button class="btn" disabled={stage === "busy"} onClick={() => (setStage("idle"), setError(""))}>
          Cancel
        </button>
      </div>
    </div>
  );
}

// ---- the picture ----

// Makes a face the person's picture. The face is then one the user placed, so a rebuild keeps it.
export async function choosePicture(personId: number, faceId: number): Promise<PersonSummary> {
  clearNotice();
  const p = await api<PersonSummary>("PATCH", `/api/people/${personId}`, { coverFaceId: faceId });
  forgetPeople();
  offerUndo("Picture changed.", []);
  return p;
}

// The panel for changing a person's picture: the current one, then faces to pick from (tapping one sets it at once).
// `onDone` gets the person as it is now.
export function ChangePicture({ id, onDone, onCancel }: { id: number; onDone: (p: PersonSummary) => void; onCancel: () => void }) {
  const [pictures, setPictures] = useState<PersonPictures | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    api<PersonPictures>("GET", `/api/people/${id}/pictures`)
      .then(setPictures)
      .catch((e) => setError(errorMessage(e)));
  }, [id]);
  const pick = async (f: FaceRef) => {
    setBusy(true);
    setError("");
    try {
      onDone(await choosePicture(id, f.id));
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };
  return (
    <section class="card stack picture">
      <h2>Change picture</h2>
      {error && <p class="error">{error}</p>}
      {!pictures && !error && <p class="muted">Loading...</p>}
      {pictures && (
        <>
          <div class="row center-y">
            {pictures.cover ? <img class="current" src={faceUrl(pictures.cover.id)} alt="Current picture" draggable={false} /> : <span class="current crop empty" />}
            <span class="muted grow">Current picture</span>
          </div>
          <h3>{pictures.fromRunner ? "Suggested" : "Sharpest faces"}</h3>
          {pictures.faces.length === 0 && <p class="muted">No faces to suggest. Choose any face of this person with Select, then Use as picture.</p>}
          <div class="picks">
            {pictures.faces.map((f) => (
              <button key={f.id} class="facebtn" disabled={busy} aria-label="Use this face as the picture" onClick={() => void pick(f)}>
                <img src={faceUrl(f.id)} alt="" loading="lazy" draggable={false} />
              </button>
            ))}
          </div>
          <p class="muted">
            {pictures.fromRunner ? "These are the most typical faces, from across the years. " : "Better suggestions come once the runner has looked at this person. "}
            The picture is also what this person is rebuilt around, so choose a clear face that is really them. Any face can be chosen: select it on this page and tap Use as picture.
          </p>
        </>
      )}
      <button class="btn" disabled={busy} onClick={onCancel}>
        Cancel
      </button>
    </section>
  );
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
