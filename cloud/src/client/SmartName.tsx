import type { SmartFilter } from "./filters";
import { VIEW_WORDS } from "./smartState";
import { useSmart } from "./tags";

// The mark that sits before every smart tag's name, so that one is never taken for a tag.
export const Sparkle = () => (
  <svg class="sparkle" viewBox="0 0 16 16" aria-hidden="true">
    <path fill="currentColor" d="M8 0c.7 4.5 3.5 7.3 8 8-4.5.7-7.3 3.5-8 8-.7-4.5-3.5-7.3-8-8 4.5-.7 7.3-3.5 8-8z" />
  </svg>
);

export const SmartName = ({ name }: { name: string }) => (
  <span class="smartname">
    <Sparkle />
    <span>{name}</span>
  </span>
);

// A smart tag's name as a filter shows it: once the smart tags are read, one that is not among them is gone.
export function useSmartNames(): (id: number) => string {
  const { list } = useSmart();
  return (id) => list?.find((t) => t.id === id)?.name ?? (list ? "Deleted smart tag" : "Smart tag");
}

// The smart conditions of an album's filter, to read: each name with what of it is included.
export function SmartConditions({ smart }: { smart: SmartFilter[] }) {
  const name = useSmartNames();
  return (
    <ul class="smartconds" aria-label="Smart tags in this filter">
      {smart.map((s) => (
        <li key={s.id}>
          <SmartName name={name(s.id)} />
          <span class="words">{VIEW_WORDS[s.view]}</span>
        </li>
      ))}
    </ul>
  );
}
