// Teaching a smart tag: the banner over the library and the bar that answers for the tiles chosen. Both are in the smart
// colour, so that choosing photos here is never taken for choosing them to tag or move.
import { SMART_MIN_YES } from "../shared/types";
import type { SmartMark, SmartTag } from "../shared/types";
import { SmartName } from "./SmartName";
import { givenExamples } from "./smartState";

// Where someone setting up a smart tag is.
export function Steps({ at }: { at: 1 | 2 }) {
  return (
    <ol class="steps" aria-label="Setting up a smart tag">
      {["Name", "Examples", "Review"].map((label, i) => (
        <li key={label} class={i + 1 === at ? "on" : ""} aria-current={i + 1 === at ? "step" : undefined}>
          <b>{i + 1}</b> {label}
        </li>
      ))}
    </ol>
  );
}

export function TeachBanner({ tag, setup }: { tag: SmartTag; setup: boolean }) {
  const given = givenExamples(tag);
  const enough = given >= SMART_MIN_YES;
  return (
    <header class="teachbanner">
      {setup && <Steps at={2} />}
      <h1>
        Teaching <SmartName name={tag.name} />
      </h1>
      <p>Tap photos, then answer: does each one show it?</p>
      <p class="progress" role="status">
        {!enough && (
          <>
            <progress max={SMART_MIN_YES} value={given} aria-hidden="true" />
            <b>
              {given} of {SMART_MIN_YES} examples
            </b>
          </>
        )}
        {enough && <b>Enough to start. More examples make it better.</b>}
      </p>
    </header>
  );
}

// `answered` is how many of the chosen have an answer to clear; `video` that one of them is a video.
export function TeachBar({ tag, chosen, answered, video, busy, error, onAnswer, onDone }: {
  tag: SmartTag; chosen: number; answered: number; video: boolean; busy: boolean; error: string; onAnswer: (mark: SmartMark) => void; onDone: () => void;
}) {
  const off = busy || !chosen;
  return (
    <div class="teachbar">
      {error && <p class="error">{error}</p>}
      {video && <p class="note">A video keeps its answer, but only photos teach it.</p>}
      <div class="pair">
        <button class="btn smart" disabled={off} onClick={() => onAnswer("yes")}>
          <span class="clip">Yes, {tag.name}</span>
          <small>({chosen})</small>
        </button>
        <button class="btn smartline" disabled={off} onClick={() => onAnswer("no")}>
          <span class="clip">Not {tag.name}</span>
          <small>({chosen})</small>
        </button>
      </div>
      <div class="pair">
        {answered > 0 && (
          <button class="btn" disabled={off} onClick={() => onAnswer(null)}>
            Clear answer ({answered})
          </button>
        )}
        <button class="btn" onClick={onDone}>
          Done
        </button>
      </div>
    </div>
  );
}
