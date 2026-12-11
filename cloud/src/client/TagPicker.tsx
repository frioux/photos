import { useEffect, useState } from "preact/hooks";
import { cleanTag } from "../shared/types";
import type { TagCount, TagsResponse } from "../shared/types";
import { api } from "./api";

const WAIT_MS = 200;

// Type to find a tag, tap to choose it; each shows how many photos have it, so that a person sees when a tag is already in
// use. `create` (editors adding a tag) offers the typed tag as new when no tag is exactly it. `exclude` are tags not offered.
export function TagList({ onPick, create = false, exclude = [] }: { onPick: (tag: string) => void; create?: boolean; exclude?: string[] }) {
  const [text, setText] = useState("");
  const [found, setFound] = useState<TagCount[]>([]);
  const q = cleanTag(text);
  useEffect(() => {
    if (!q) return setFound([]);
    let live = true;
    const timer = setTimeout(() => {
      api<TagsResponse>("GET", `/api/tags?q=${encodeURIComponent(q)}`)
        .then((r) => live && setFound(r.tags))
        .catch(() => live && setFound([]));
    }, WAIT_MS);
    return () => (live = false, clearTimeout(timer));
  }, [q]);
  const shown = found.filter((t) => !exclude.includes(t.tag));
  const exact = shown.find((t) => t.tag === q);
  const fresh = create && q !== "" && !exact && !exclude.includes(q);
  // Return takes the tag that is exactly the text, else adds it as new, else (a filter) the first suggestion.
  const enter = () => (exact ? onPick(exact.tag) : fresh ? onPick(q) : !create && shown[0] && onPick(shown[0].tag));
  return (
    <div class="stack">
      <input
        class="input" placeholder="Type a tag" value={text} onInput={(e) => setText(e.currentTarget.value)} aria-label="Find a tag" enterkeyhint="done"
        autocapitalize="none" autocorrect="off" maxLength={40} onKeyDown={(e) => e.key === "Enter" && !e.isComposing && enter()}
      />
      {fresh && (
        <button class="btn" onClick={() => onPick(q)}>
          New tag "{q}"
        </button>
      )}
      <ul class="list">
        {shown.map((t) => (
          <li key={t.tag}>
            <button class="item folder" onClick={() => onPick(t.tag)}>
              <span class="grow">{t.tag}</span>
              <span class="muted">{t.photos.toLocaleString()}</span>
            </button>
          </li>
        ))}
        {shown.length === 0 && <li class="muted">{q ? "No tag starts that way." : "Type to find a tag."}</li>}
      </ul>
    </div>
  );
}
