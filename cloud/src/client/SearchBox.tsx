import { useEffect, useState } from "preact/hooks";
import type { Filters } from "./filters";
import { useDebounced } from "./hooks";

// How long typing pauses before the search runs.
const SEARCH_DELAY = 350;

export const FIELDS: [Filters["in"], string][] = [["", "All text"], ["caption", "Caption"], ["tags", "Tags"], ["path", "Path"]];

// The search box and the field it looks in. What is typed reaches the URL (and so the list) after a pause; a search
// that arrives from outside, a tag tapped in the lightbox or the back button, replaces what is shown. The field is
// kept here too, since the URL holds it only with a search.
export function SearchBox({ filters, fields, placeholder, onChange }: {
  filters: Filters;
  fields: [Filters["in"], string][];
  placeholder: string;
  onChange: (f: Filters) => void;
}) {
  const { q, in: field } = filters;
  const [text, setText] = useState(q);
  const [chosen, setChosen] = useState(field);
  // The URL holds the trimmed text: keep the box as typed (a trailing space) when it already says the same.
  useEffect(() => setText((t) => (t.trim() === q.trim() ? t : q)), [q]);
  useEffect(() => {
    if (q.trim()) setChosen(field);
  }, [q, field]);
  const typed = useDebounced(text, SEARCH_DELAY);
  useEffect(() => {
    if (typed.trim() !== q.trim()) onChange({ ...filters, q: typed, in: chosen });
  }, [typed]);
  return (
    <form class="search" role="search" onSubmit={(e) => (e.preventDefault(), onChange({ ...filters, q: text, in: chosen }))}>
      <select
        class="input" aria-label="Search in" value={chosen}
        onChange={(e) => {
          const v = (e.target as HTMLSelectElement).value as Filters["in"];
          setChosen(v);
          if (q.trim()) onChange({ ...filters, in: v });
        }}
      >
        {fields.map(([k, label]) => (
          <option key={k} value={k}>
            {label}
          </option>
        ))}
      </select>
      <input
        class="input" type="search" enterkeyhint="search" placeholder={placeholder} aria-label="Search" maxLength={200}
        autocomplete="off" autocapitalize="off" spellcheck={false} value={text} onInput={(e) => setText((e.target as HTMLInputElement).value)}
      />
    </form>
  );
}
