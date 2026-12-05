import { useEffect, useState } from "preact/hooks";
import type { Status, User, WorkState } from "../shared/types";
import { api, errorMessage } from "./api";
import { count, relativeTime } from "./format";
import { useAction } from "./hooks";
import { go } from "./router";

const STATES: WorkState[] = ["pending", "done", "failed", "unsupported"];

function Counts({ title, counts }: { title: string; counts: Partial<Record<WorkState, number>> }) {
  return (
    <section class="card">
      <h2>{title}</h2>
      <ul class="kv">
        {STATES.filter((s) => counts[s] !== undefined).map((s) => (
          <li key={s}>
            <span>{s}</span>
            <b>{count(counts[s]!)}</b>
          </li>
        ))}
        {Object.keys(counts).length === 0 && <li class="muted">Nothing yet.</li>}
      </ul>
    </section>
  );
}

export function StatusScreen({ user }: { user: User }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState("");

  const load = () =>
    api<Status>("GET", "/api/status")
      .then((s) => {
        setStatus(s);
        setError("");
      })
      .catch((e) => setError(errorMessage(e)));

  useEffect(() => void load(), []);
  // Work in progress is worth watching (while the page is on screen); otherwise the refresh button will do.
  const working = !!status && (status.crawling || (status.thumbs.pending ?? 0) + (status.meta.pending ?? 0) > 0);
  useEffect(() => {
    if (!working) return;
    const t = setInterval(() => document.visibilityState === "visible" && void load(), 10_000);
    return () => clearInterval(t);
  }, [working]);

  const retry = useAction(async () => {
    await api("POST", "/api/status/retry");
    await load();
  });
  const failures = (status?.thumbs.failed ?? 0) + (status?.meta.failed ?? 0);

  return (
    <div class="screen">
      <header class="bar">
        <a class="btn small" href="/" onClick={go("/")}>
          Timeline
        </a>
        <h1>Status</h1>
        <a class="btn small" href="/account" onClick={go("/account")}>
          {user.name}
        </a>
      </header>
      <div class="scroll pad stack">
        {error && <p class="error">{error}</p>}
        {!status && !error && <p class="muted">Loading...</p>}
        {status && (
          <>
            {!status.linked && (
              <section class="card">
                <h2>Dropbox is not linked</h2>
                <p class="muted">
                  {user.role === "owner" ? "Link it from the account screen to start indexing." : "Ask the owner to link it."}
                </p>
              </section>
            )}
            {status.crawling && (
              <section class="card">
                <h2>Crawling Dropbox</h2>
                <p class="muted">{count(status.photos)} photos and videos found so far.</p>
              </section>
            )}
            <section class="card">
              <h2>Library</h2>
              <ul class="kv">
                <li>
                  <span>Photos and videos</span>
                  <b>{count(status.photos)}</b>
                </li>
                <li>
                  <span>Removed, awaiting purge</span>
                  <b>{count(status.deleted)}</b>
                </li>
                <li>
                  <span>Last sync</span>
                  <b>{status.lastSyncAt === null ? "never" : relativeTime(status.lastSyncAt)}</b>
                </li>
              </ul>
              {status.lastError && <p class="error">{status.lastError}</p>}
            </section>
            <Counts title="Thumbnails" counts={status.thumbs} />
            <Counts title="Dates and places" counts={status.meta} />
            {failures > 0 && (
              <section class="card stack">
                <h2>Failed ({count(failures)})</h2>
                <ul class="list">
                  {status.failed.map((f) => (
                    <li key={`${f.id}${f.stage}`} class="item col">
                      <div class="grow path">{f.path}</div>
                      <div class="muted">
                        {f.stage}: {f.error}
                      </div>
                    </li>
                  ))}
                </ul>
                {failures > status.failed.length && <p class="muted">Showing the first {status.failed.length}.</p>}
                {user.role !== "viewer" && (
                  <>
                    <button class="btn" disabled={retry.busy} onClick={() => void retry.run()}>
                      Retry failed
                    </button>
                    {retry.error && <p class="error">{retry.error}</p>}
                  </>
                )}
              </section>
            )}
            <Counts title="Faces" counts={status.faces} />
            <button class="btn" onClick={() => void load()}>
              Refresh
            </button>
          </>
        )}
      </div>
    </div>
  );
}
