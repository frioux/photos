import type { User } from "../shared/types";
import { Browser } from "./Browser";
import { count } from "./format";
import { useSmartTags } from "./tags";

// A smart tag's suggestions: the ordinary browser pinned to them, under a line saying what they are, or why there are
// none yet.
export function SmartScreen({ user, id }: { user: User; id: number }) {
  const tag = useSmartTags().find((t) => t.id === id);
  const name = tag?.name ?? "Smart tag";
  return (
    <Browser user={user} base={`/smart/${id}`} facesDefault={false} smart={id} title={name}>
      <p class="muted">The app's guesses at {name.toLowerCase()}, likeliest first. Mark each one; deleting is up to you.</p>
      {tag && tag.needed > 0 && (
        <p class="muted">
          It needs {count(tag.needed)} more {tag.needed === 1 ? "photo" : "photos"} marked {tag.name} before it can guess.
          {tag.waiting > 0 && ` ${count(tag.waiting)} marked so far ${tag.waiting === 1 ? "is" : "are"} still to be read by the runner.`}
        </p>
      )}
      {tag && tag.needed === 0 && tag.work && <p class="muted">It is still learning from the latest marks; come back in a little while for more.</p>}
      {tag && tag.needed === 0 && !tag.work && !tag.model && <p class="muted">It is waiting for more of the library to be read by the runner.</p>}
    </Browser>
  );
}
