import { useEffect, useRef, useState } from "preact/hooks";
import type { TvDevice, TvPhotosResponse, User } from "../shared/types";
import { api, errorMessage } from "./api";
import { relativeTime } from "./format";
import { useAction } from "./hooks";
import { go, navigate } from "./router";
import { Timeline } from "./Timeline";

// What a person typed from the TV's screen, as the dashed form the server shows.
function tidy(typed: string): string {
  const code = typed.replace(/[\s-]/g, "").toUpperCase();
  return code.length > 4 ? `${code.slice(0, 4)}-${code.slice(4, 8)}` : code;
}

type Lookup = { name: string; userCode: string } | "unknown" | "approved" | null;

// The pairing step: the code in the link, or typed. `lookup` is null until something has been looked up.
function Pairing({ search, onApproved }: { search: string; onApproved: () => void }) {
  const fromLink = tidy(new URLSearchParams(search).get("code") ?? "");
  const [typed, setTyped] = useState(fromLink);
  const [found, setFound] = useState<Lookup>(null);
  const [error, setError] = useState("");

  const look = async (code: string) => {
    setError("");
    try {
      setFound(await api<{ name: string; userCode: string }>("GET", `/api/tv/pairings/${encodeURIComponent(code)}`));
    } catch (e) {
      setFound("unknown");
      if (!(e instanceof Error && /no TV/.test(e.message))) setError(errorMessage(e));
    }
  };
  useEffect(() => {
    if (fromLink) void look(fromLink);
  }, [fromLink]);

  const approve = useAction(async () => {
    if (typeof found !== "object" || found === null) return;
    await api("POST", `/api/tv/pairings/${encodeURIComponent(found.userCode)}/approve`);
    setFound("approved");
    onApproved();
  });
  const cancel = async () => {
    if (typeof found === "object" && found !== null) {
      try {
        await api("POST", `/api/tv/pairings/${encodeURIComponent(found.userCode)}/deny`);
      } catch (e) {
        setError(errorMessage(e));
        return;
      }
    }
    setFound(null);
    setTyped("");
    if (fromLink) navigate("/tv", true);
  };

  if (found === "approved") return <p class="card">Approved. The TV will start in a few seconds.</p>;
  if (typeof found === "object" && found !== null) {
    return (
      <section class="card stack">
        <h2>{found.name}</h2>
        <p class="tv-code">{found.userCode}</p>
        <p>Approve only if this code is on your TV's screen right now.</p>
        <div class="row">
          <button class="btn primary" disabled={approve.busy} onClick={approve.run}>
            Approve
          </button>
          <button class="btn" disabled={approve.busy} onClick={() => void cancel()}>
            Cancel
          </button>
        </div>
        {(approve.error || error) && <p class="error">{approve.error || error}</p>}
      </section>
    );
  }
  return (
    <section class="card stack">
      <h2>Add a TV</h2>
      {found === "unknown" && <p class="error">No TV is waiting under that code. It may have expired; the TV shows a new one.</p>}
      <p class="muted">Type the code shown on the TV.</p>
      <form
        class="row"
        onSubmit={(e) => {
          e.preventDefault();
          if (typed) void look(typed);
        }}
      >
        <input
          class="input"
          placeholder="ABCD-EFGH"
          autocapitalize="characters"
          autocomplete="off"
          autocorrect="off"
          spellcheck={false}
          value={typed}
          onInput={(e) => setTyped(tidy(e.currentTarget.value))}
        />
        <button class="btn primary" type="submit" disabled={!typed}>
          Look up
        </button>
      </form>
      {error && <p class="error">{error}</p>}
    </section>
  );
}

// Every page of a source's photos, by id.
async function sourceIds(sourceId: string): Promise<{ id: string; thumb: string }[]> {
  const all: { id: string; thumb: string }[] = [];
  let cursor = "";
  for (;;) {
    const page = await api<TvPhotosResponse>("GET", `/api/tv/sources/${encodeURIComponent(sourceId)}/photos${cursor ? `?cursor=${cursor}` : ""}`);
    all.push(...page.photos);
    if (!page.nextCursor) return all;
    cursor = page.nextCursor;
  }
}

function Device({ device, me, photos, onRemoved }: { device: TvDevice; me: User; photos: (sourceId: string) => Promise<{ id: string; thumb: string }[]>; onRemoved: () => void }) {
  const state = device.state;
  const [opened, setOpened] = useState(false);
  const [error, setError] = useState("");

  const remove = async () => {
    if (!confirm(`Remove ${device.name}? It will stop showing photos.`)) return;
    try {
      await api("DELETE", `/api/tv/devices/${encodeURIComponent(device.id)}`);
      onRemoved();
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  return (
    <li class="item col stack">
      <div class="row">
        <div class="grow">
          <div>{device.name}</div>
          <div class="muted">
            {me.role === "owner" && `Approved by ${device.userName}. `}
            {device.lastSeenAt ? `Last seen ${relativeTime(device.lastSeenAt)}` : "Not seen yet"}
          </div>
        </div>
        <button class="btn small danger" onClick={() => void remove()}>
          Remove
        </button>
      </div>
      {error && <p class="error">{error}</p>}
      {state && (
        <>
          <div class="muted">Showing: {state.sourceName}, a photo every {state.intervalSec} seconds</div>
          <details onToggle={(e) => e.currentTarget.open && setOpened(true)}>
            <summary>What was on</summary>
            {opened && <Timeline state={state} photos={photos} />}
          </details>
        </>
      )}
    </li>
  );
}

export function Tv({ user, search }: { user: User; search: string }) {
  const [devices, setDevices] = useState<TvDevice[] | null>(null);
  const [error, setError] = useState("");
  const cache = useRef(new Map<string, Promise<{ id: string; thumb: string }[]>>());
  const photos = (sourceId: string) => {
    const known = cache.current.get(sourceId);
    if (known) return known;
    const p = sourceIds(sourceId);
    cache.current.set(sourceId, p);
    p.catch(() => cache.current.delete(sourceId));
    return p;
  };
  const load = () =>
    api<{ devices: TvDevice[] }>("GET", "/api/tv/devices")
      .then((r) => setDevices(r.devices))
      .catch((e) => setError(errorMessage(e)));
  useEffect(() => {
    void load();
  }, []);

  return (
    <div class="screen">
      <header class="bar">
        <a class="btn small" href="/account" onClick={go("/account")}>
          Back
        </a>
        <h1>TVs</h1>
      </header>
      <div class="scroll pad stack">
        <Pairing search={search} onApproved={() => void load()} />
        <section class="card stack">
          <h2>Paired TVs</h2>
          {error && <p class="error">{error}</p>}
          {devices && devices.length === 0 && <p class="muted">No TV is paired yet.</p>}
          <ul class="list">
            {(devices ?? []).map((d) => (
              <Device key={d.id + (d.state?.updatedAt ?? 0)} device={d} me={user} photos={photos} onRemoved={() => void load()} />
            ))}
          </ul>
        </section>
      </div>
    </div>
  );
}
