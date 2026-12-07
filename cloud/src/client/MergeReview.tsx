import { useEffect, useRef, useState } from "preact/hooks";
import type { FaceRef, MergeSuggestion, User } from "../shared/types";
import { api, errorMessage } from "./api";
import { PhotoViewer } from "./Lightbox";
import { clearNotice, differentPair, mergePair, percent, Side, survivor } from "./merge";
import { personLabel } from "./people";
import { go } from "./router";

// Pairs of people the runner thinks are one person, one at a time: Merge, Different people, or Skip.
// On a desktop: M, D and S (or the right arrow). A face opens the photo it is on, over the pair.
export function MergeReview({ user }: { user: User }) {
  const edit = user.role !== "viewer";
  const [queue, setQueue] = useState<MergeSuggestion[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [more, setMore] = useState(true);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // The last page failed to load: the queue goes on from the same cursor when it is tried again.
  const [failed, setFailed] = useState(false);
  const [merged, setMerged] = useState(0);
  const [skipped, setSkipped] = useState(0);
  const [viewing, setViewing] = useState<FaceRef | null>(null);
  const loadingPage = useRef(false);

  const load = async () => {
    if (loadingPage.current || !more || !edit) return;
    loadingPage.current = true;
    setLoading(true);
    try {
      const r = await api<{ suggestions: MergeSuggestion[]; nextCursor: string | null }>("GET", `/api/merge-suggestions?limit=20${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      setQueue((q) => [...q, ...r.suggestions.filter((s) => !q.some((x) => x.a.id === s.a.id && x.b.id === s.b.id))]);
      setCursor(r.nextCursor);
      setMore(r.nextCursor !== null);
      setFailed(false);
    } catch (e) {
      setError(errorMessage(e));
      setFailed(true);
    } finally {
      loadingPage.current = false;
      setLoading(false);
    }
  };
  useEffect(() => {
    if (queue.length < 3) void load();
  }, [queue.length, more, cursor]);

  const pair = queue[0];
  const act = async (what: "merge" | "different" | "skip") => {
    if (!pair || busy) return;
    setBusy(true);
    setError("");
    try {
      if (what === "merge") {
        const { drop, offerUndo } = await mergePair(pair.a, pair.b);
        offerUndo();
        setMerged((n) => n + 1);
        // Whatever else named the person who is gone is moot, and the survivor's scores are out of date.
        setQueue((q) => q.slice(1).filter((s) => s.a.id !== drop.id && s.b.id !== drop.id));
      } else {
        clearNotice();
        if (what === "different") await differentPair(pair.a, pair.b);
        else setSkipped((n) => n + 1);
        setQueue((q) => q.slice(1));
      }
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  // The keys are the open photo's while one is open.
  const latest = useRef(act);
  latest.current = viewing ? async () => {} : act;
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || (e.target as HTMLElement | null)?.closest("input, textarea")) return;
      const k = e.key.toLowerCase();
      const what = k === "m" ? "merge" : k === "d" ? "different" : k === "s" || k === "arrowright" ? "skip" : null;
      if (what) {
        e.preventDefault();
        void latest.current(what);
      }
    };
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, []);

  const into = pair ? survivor(pair.a, pair.b).keep : null;
  return (
    <div class="screen">
      <header class="bar">
        <a class="btn small" href="/people" onClick={go("/people")}>
          People
        </a>
        <h1>Same person?</h1>
        <span class="muted">{merged ? `${merged} merged` : ""}</span>
      </header>
      <div class="scroll pad stack review">
        {!edit && <p class="muted">Only editors can review merges.</p>}
        {error && <p class="error">{error}</p>}
        {edit && failed && !loading && (
          <button class="btn" onClick={() => (setError(""), void load())}>
            Retry
          </button>
        )}
        {edit && !pair && !failed && (loading || more) && <p class="muted">Loading...</p>}
        {edit && !pair && !loading && !more && !error && !failed && (
          <p class="muted">
            {merged || skipped ? "That is all of them for now." : "Nothing to review. Suggestions appear as the runner compares people."}
            {skipped > 0 && ` ${skipped} skipped.`}
          </p>
        )}
        {pair && into && (
          <>
            <div class="sides">
              <Side person={pair.a} faces={pair.facesA} onOpen={setViewing} />
              <Side person={pair.b} faces={pair.facesB} onOpen={setViewing} />
            </div>
            <p class="muted center-text">
              {percent(pair.score)} alike. Merging keeps {personLabel(into)}.
              {queue.length > 1 && ` ${queue.length - 1}${more ? "+" : ""} more.`}
            </p>
            <div class="actions">
              <button class="btn primary big" disabled={busy} onClick={() => void act("merge")}>
                Merge<span class="key"> (M)</span>
              </button>
              <button class="btn big" disabled={busy} onClick={() => void act("different")}>
                Different people<span class="key"> (D)</span>
              </button>
              <button class="btn big" disabled={busy} onClick={() => void act("skip")}>
                Skip<span class="key"> (S)</span>
              </button>
            </div>
          </>
        )}
      </div>
      {viewing && <PhotoViewer user={user} face={viewing} onClose={() => setViewing(null)} />}
    </div>
  );
}
