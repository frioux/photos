// The smart tags' parts of the lightbox: the answer bar of a review, and the section of the ordinary lightbox.
import { useState } from "preact/hooks";
import type { PhotoSmartTag, SmartMark, SmartTag, SmartView } from "../shared/types";
import { go } from "./router";
import { SmartName, Sparkle } from "./SmartName";
import { smartPath, VIEW_WORDS } from "./smartState";

type Answer = (tag: { id: number; name: string }, mark: SmartMark) => void;

export function ReviewStrip({ name, view }: { name: string; view: SmartView }) {
  return (
    <div class="reviewstrip">
      Reviewing <SmartName name={name} />
      <span class="view">{VIEW_WORDS[view]}</span>
    </div>
  );
}

// The one question of a review. `entry` is how the photo stands to the smart tag; `ready` that it has been read.
export function AnswerBar({ id, name, view, entry, ready, error, onAnswer }: {
  id: number; name: string; view: SmartView; entry: PhotoSmartTag | undefined; ready: boolean; error: string; onAnswer: Answer;
}) {
  const score = view === "suggested" ? (entry?.score ?? null) : null;
  return (
    <div class="answerbar" role="group" aria-label={`Is this ${name}?`}>
      <p class="question">
        <span>
          Is this <b>{name}</b>?
        </span>
        {score !== null && <span class="muted">Looks like it · {Math.round(score * 100)}%</span>}
      </p>
      {error && <p class="error">{error}</p>}
      <div class="pair">
        {(["yes", "no"] as const).map((m) => (
          <button key={m} class="btn answer" disabled={!ready} aria-pressed={entry?.mark === m} onClick={() => onAnswer({ id, name }, entry?.mark === m ? null : m)}>
            {entry?.mark === m && <span aria-hidden="true">{m === "yes" ? "✓" : "✕"}</span>}
            {m === "yes" ? "Yes" : "No"}
            <kbd aria-hidden="true">{m === "yes" ? "Y" : "N"}</kbd>
          </button>
        ))}
      </div>
    </div>
  );
}

// In the ordinary lightbox: what the photo has been answered Yes for, what is suggested for it, and (editors) every smart
// tag to teach. Apart from the tags, and in another shape, since these are answers and not tags.
export function SmartSection({ tags, of, edit, error, onAnswer }: {
  tags: SmartTag[]; of: PhotoSmartTag[]; edit: boolean; error: string; onAnswer: Answer;
}) {
  const [teaching, setTeaching] = useState(false);
  const yes = of.filter((t) => t.mark === "yes");
  const suggested = of.filter((t) => t.mark === null && t.score !== null);
  if (!tags.length || (!edit && !yes.length && !suggested.length)) return null;
  return (
    <section class="smartsection" aria-label="Smart tags">
      <h3>
        <Sparkle /> Smart tags
      </h3>
      <div class="smartchips">
        {yes.map((t) => (
          <a key={t.id} class="smartchip" href={smartPath(t.id, "yes")} onClick={go(smartPath(t.id, "yes"))}>
            <SmartName name={t.name} />
          </a>
        ))}
        {suggested.map((t) => (
          <span key={t.id} class="smartchip suggested">
            <a href={smartPath(t.id)} onClick={go(smartPath(t.id))}>
              <SmartName name={`${t.name}?`} />
            </a>
            {edit && (
              <>
                <button onClick={() => onAnswer(t, "yes")} aria-label={`Yes, this is ${t.name}`}>
                  &#10003;
                </button>
                <button onClick={() => onAnswer(t, "no")} aria-label={`No, this is not ${t.name}`}>
                  &#10005;
                </button>
              </>
            )}
          </span>
        ))}
        {edit && (
          <button class="btn smartline" aria-expanded={teaching} onClick={() => setTeaching(!teaching)}>
            <Sparkle /> Teach&hellip;
          </button>
        )}
      </div>
      {edit && teaching && (
        <ul class="teachlist">
          {tags.map((t) => {
            const mark = of.find((s) => s.id === t.id)?.mark ?? null;
            return (
              <li key={t.id} role="group" aria-label={`Is this ${t.name}?`}>
                <SmartName name={t.name} />
                {(["yes", "no"] as const).map((m) => (
                  <button key={m} class="btn answer" aria-pressed={mark === m} onClick={() => onAnswer(t, mark === m ? null : m)}>
                    {m === "yes" ? "Yes" : "No"}
                  </button>
                ))}
              </li>
            );
          })}
        </ul>
      )}
      {error && <p class="error">{error}</p>}
    </section>
  );
}
