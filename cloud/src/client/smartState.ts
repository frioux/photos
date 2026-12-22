// What every screen says about a smart tag, and where its screens are: no DOM, so it is tested on its own.
import { SMART_MIN_YES } from "../shared/types";
import type { SmartMark, SmartTag, SmartView } from "../shared/types";
import { count } from "./format";

const plural = (n: number, one: string) => `${count(n)} ${n === 1 ? one : `${one}s`}`;

// The yes examples still to be given. Those marked and not yet read by the runner count as given (`needed` counts only the
// read ones), though never more of them than are marked yes. Videos are never read, so never count.
export const stillNeeded = (t: SmartTag): number => Math.max(0, t.needed - Math.min(t.waiting, t.yes));

// How far the first examples have got, of SMART_MIN_YES.
export const givenExamples = (t: SmartTag): number => SMART_MIN_YES - stillNeeded(t);

export interface SmartState {
  text: string;
  // What there is to do about it.
  action: "examples" | "review" | null;
}

export function smartState(t: SmartTag): SmartState {
  if (t.needed > 0) {
    const more = stillNeeded(t);
    const waiting = t.waiting > 0 ? `${plural(t.waiting, "example")} waiting for the runner` : "";
    if (!more) return { text: waiting, action: null };
    return { text: `Needs ${plural(more, "more example")}${waiting && ` · ${waiting}`}`, action: "examples" };
  }
  const review = t.model && t.suggested > 0 ? "review" : null;
  if (t.work?.state === "training") return { text: "Learning…", action: review };
  if (t.work?.state === "scoring") return { text: `Scoring ${count(t.work.done)} of ${count(t.work.total)}`, action: review };
  if (!t.model) return { text: "Waiting for the runner to read more of the library", action: null };
  const found = t.suggested ? plural(t.suggested, "suggestion") : "nothing to review";
  return { text: `Learnt from ${count(t.model.yes)} yes and ${count(t.model.no)} no · ${found}`, action: review };
}

export const reviewLabel = (n: number, edit: boolean): string => `${edit ? "Review" : "See"} ${plural(n, "suggestion")}`;

export const VIEW_WORDS: Record<SmartView, string> = { suggested: "suggestions", yes: "answered Yes", no: "answered No", likely: "with suggestions" };

// Whether a photo given this mark leaves a list of a smart tag's `view`: a suggestion goes once marked. (A cleared
// answer under "likely" may or may not still be a suggestion: the list is asked again to find out.)
export const leaves = (view: SmartView, mark: SmartMark): boolean =>
  view === "suggested" ? mark !== null : view === "likely" ? mark === "no" : mark !== view;

// A smart tag's page on one of its views; suggestions are what it opens on.
export const smartPath = (id: number, view: SmartView = "suggested"): string => (view === "suggested" ? `/smart/${id}` : `/smart/${id}?view=${view}`);

export function viewOf(search: string): SmartView {
  const view = new URLSearchParams(search).get("view");
  return view === "yes" || view === "no" ? view : "suggested";
}

// A URL with one more piece of query: what a screen keeps in every URL it writes.
export const withQuery = (url: string, extra: string): string => (extra ? `${url}${url.includes("?") ? "&" : "?"}${extra}` : url);
