import { useEffect, useState } from "preact/hooks";
import type { ClutterStatus, User } from "../shared/types";
import { api, errorMessage } from "./api";
import { Browser } from "./Browser";
import { count } from "./format";

// The app's guesses at clutter: the ordinary browser pinned to them, under a line saying what they are, or why there are
// none yet.
export function ClutterScreen({ user }: { user: User }) {
  const [status, setStatus] = useState<ClutterStatus | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    api<ClutterStatus>("GET", "/api/clutter").then(setStatus, (e) => setError(errorMessage(e)));
  }, []);
  return (
    <Browser user={user} base="/clutter" facesDefault={false} clutter title="Clutter">
      <p class="muted">The app's guesses at clutter, likeliest first. Mark each one; deleting is up to you.</p>
      {error && <p class="error">{error}</p>}
      {status && status.needed > 0 && (
        <p class="muted">
          It needs {count(status.needed)} more {status.needed === 1 ? "photo" : "photos"} marked Clutter before it can guess.
          {status.waiting > 0 && ` ${count(status.waiting)} marked so far ${status.waiting === 1 ? "is" : "are"} still to be read by the runner.`}
        </p>
      )}
      {status && status.needed === 0 && status.work && <p class="muted">It is still learning from the latest marks; come back in a little while for more.</p>}
      {status && status.needed === 0 && !status.work && !status.model && <p class="muted">It is waiting for more of the library to be read by the runner.</p>}
    </Browser>
  );
}
