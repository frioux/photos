import { useEffect, useState } from "preact/hooks";
import type { CaptionStatus, ClutterStatus, QueueDepth, Rate, RunnerStatus, Status, User, WorkState } from "../shared/types";
import { CLUTTER_NO, CLUTTER_YES, NO_THUMBNAIL } from "../shared/types";
import { api, errorMessage } from "./api";
import { count, relativeTime } from "./format";
import { useAction } from "./hooks";
import { DATE_LABELS } from "./filters";
import { go } from "./router";
import { SearchExcludes } from "./SearchExcludes";

const NO_THUMBNAIL_URL = `/?tag=${NO_THUMBNAIL}&excluded=1`;
// The marked photos, wherever they are (the counts include the excluded folders).
const CLUTTER_URL = `/?tag=${CLUTTER_YES}&excluded=1`;
const NOT_CLUTTER_URL = `/?tag=${CLUTTER_NO}&excluded=1`;
const STATES: WorkState[] = ["pending", "done", "failed", "unsupported"];

function Counts({ title, counts, rate }: { title: string; counts: Partial<Record<WorkState, number>>; rate?: Rate }) {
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
        {rate?.perMinute != null && (
          <li>
            <span>Recently</span>
            <b>
              {count(rate.perMinute)}/min
              {rate.dropboxMs !== null && `, Dropbox call ${count(rate.dropboxMs)} ms`}
              {rate.r2Ms !== null && `, R2 write ${count(rate.r2Ms)} ms`}
            </b>
          </li>
        )}
      </ul>
    </section>
  );
}

// Where photos' dates come from, in the order that decides which one a photo takes: the first it has. The owner moves
// them; each move is saved at once and re-dates every photo (no call to Dropbox).
function DateSources({ dates, order, owner, onChanged }: { dates: Record<string, number>; order: string[]; owner: boolean; onChanged: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const swap = async (i: number, by: -1 | 1) => {
    const next = [...order];
    [next[i], next[i + by]] = [next[i + by], next[i]];
    setBusy(true);
    setError("");
    try {
      await api("PUT", "/api/date-order", { order: next });
      await onChanged();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section class="card stack">
      <h2>Dates by source</h2>
      <p class="muted">A photo takes the first of these that it has.</p>
      <ul class="kv">
        {order.map((k, i) => (
          <li key={k}>
            <span>{DATE_LABELS[k] ?? k}</span>
            <b>
              {count(dates[k] ?? 0)}
              {owner && (
                <>
                  {" "}
                  <button class="btn small" disabled={i === 0 || busy} aria-label={`Move ${DATE_LABELS[k] ?? k} up`} onClick={() => void swap(i, -1)}>
                    &uarr;
                  </button>{" "}
                  <button class="btn small" disabled={i === order.length - 1 || busy} aria-label={`Move ${DATE_LABELS[k] ?? k} down`} onClick={() => void swap(i, 1)}>
                    &darr;
                  </button>
                </>
              )}
            </b>
          </li>
        ))}
        {dates.unknown !== undefined && (
          <li>
            <span>Not dated yet</span>
            <b>{count(dates.unknown)}</b>
          </li>
        )}
      </ul>
      {error && <p class="error">{error}</p>}
    </section>
  );
}

// How the runner's code stands against the Worker's (the caller has checked the runner knows its own).
function runnerCode(r: RunnerStatus): string {
  if (r.source === r.wantedSource) return "up to date";
  if (r.updateFailed?.source === r.wantedSource) return `update failed: ${r.updateFailed.error}`;
  return r.selfUpdate ? "update pending" : "out of date, updated by hand";
}

function Queue({ title, q }: { title: string; q: QueueDepth }) {
  return (
    <li>
      <span>{title}</span>
      <b>
        {count(q.ready)} ready, {count(q.leased)} with the runner
        {q.waiting > 0 && `, ${count(q.waiting)} waiting to retry`}
        {q.failed > 0 && `, ${count(q.failed)} failed`}
      </b>
    </li>
  );
}

const dollars = (n: number) => `$${n.toFixed(n < 1 ? 4 : 2)}`;

// The classifier of clutter: what its model was trained on and how many photos it suggests, and what it is doing.
function ClutterLines({ c }: { c: ClutterStatus }) {
  return (
    <>
      <li>
        <span>Guessing at clutter</span>
        <b>
          {c.model ? (
            <a href="/clutter" onClick={go("/clutter")}>
              {count(c.suggested)} suggested
            </a>
          ) : c.needed > 0 ? (
            `needs ${count(c.needed)} more marked as clutter`
          ) : (
            "no model yet"
          )}
          {c.work?.state === "training" && ", training"}
          {c.work?.state === "scoring" && `, scoring ${count(c.work.done)} of ${count(c.work.total)}`}
        </b>
      </li>
      {c.model && (
        <li>
          <span>Learnt from</span>
          <b>
            {count(c.model.clutter)} clutter, {count(c.model.not)} not, {count(c.model.background)} others, {relativeTime(c.model.trainedAt)}
          </b>
        </li>
      )}
    </>
  );
}

// Captions from Claude Haiku (sent in batches by the Worker): progress, spend, and the daily cap the owner can change.
function Captions({ c, owner, onChanged }: { c: CaptionStatus; owner: boolean; onChanged: () => Promise<void> }) {
  const [cap, setCap] = useState(String(c.perDay));
  useEffect(() => setCap(String(c.perDay)), [c.perDay]);
  const save = useAction(async () => {
    await api("PUT", "/api/captions/cap", { perDay: Number(cap) });
    await onChanged();
  });
  if (!c.enabled) {
    return (
      <section class="card">
        <h2>Captions</h2>
        <p class="muted">Off. They start when the ANTHROPIC_API_KEY secret is set.</p>
      </section>
    );
  }
  const valid = /^[0-9]{1,8}$/.test(cap) && Number(cap) !== c.perDay;
  return (
    <>
      <Counts title="Captions" counts={c.counts} />
      <section class="card stack">
        <h2>Caption batches</h2>
        <ul class="kv">
          <li>
            <span>Ready for the next batch</span>
            <b>{count(c.queued)}</b>
          </li>
          <li>
            <span>
              In {count(c.batches)} open {c.batches === 1 ? "batch" : "batches"} at Anthropic
            </span>
            <b>{count(c.inBatch)}</b>
          </li>
          {c.waiting > 0 && (
            <li>
              <span>Waiting to retry</span>
              <b>{count(c.waiting)}</b>
            </li>
          )}
          <li>
            <span>Sent today (UTC), of the cap</span>
            <b>
              {count(c.today)} of {count(c.perDay)}
            </b>
          </li>
        </ul>
        {c.capReached && <p class="error">The daily cap is reached: no more photos are sent until tomorrow (UTC) or the cap is raised.</p>}
        {c.error && <p class="error">{c.error}</p>}
        {owner && (
          <form class="cap-form" onSubmit={(e) => (e.preventDefault(), valid && void save.run())}>
            <label for="cap">Photos per day</label>
            <input id="cap" class="input" inputMode="numeric" value={cap} onInput={(e) => setCap((e.target as HTMLInputElement).value)} />
            <button class="btn small" disabled={!valid || save.busy}>
              Set
            </button>
            <span class="muted">0 pauses captions</span>
          </form>
        )}
        {save.error && <p class="error">{save.error}</p>}
        <h3>Spend</h3>
        <ul class="kv">
          <li>
            <span>Answers received</span>
            <b>{count(c.messages)}</b>
          </li>
          <li>
            <span>Tokens in / out</span>
            <b>
              {count(c.inputTokens)} / {count(c.outputTokens)}
            </b>
          </li>
          <li>
            <span>Per photo, in / out</span>
            <b>{c.avgInputTokens === null ? "not yet known" : `${count(Math.round(c.avgInputTokens))} / ${count(Math.round(c.avgOutputTokens ?? 0))}`}</b>
          </li>
          <li>
            <span>Estimated cost (batch price)</span>
            <b>{dollars(c.costUsd)}</b>
          </li>
        </ul>
      </section>
    </>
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
  // No polling: each status is a full scan of the library. Refresh when the page comes back on screen; the button does the rest.
  useEffect(() => {
    const back = () => document.visibilityState === "visible" && void load();
    document.addEventListener("visibilitychange", back);
    return () => document.removeEventListener("visibilitychange", back);
  }, []);

  const retry = useAction(async () => {
    await api("POST", "/api/status/retry");
    await load();
  });
  const failures = (status?.thumbs.failed ?? 0) + (status?.meta.failed ?? 0) + (status?.queues.render.failed ?? 0) + (status?.queues.video.failed ?? 0) + (status?.queues.locate.failed ?? 0) + (status?.queues.faces.failed ?? 0) + (status?.queues.embed.failed ?? 0) + (status?.captions.counts.failed ?? 0);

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
        {!status && error && (
          <button class="btn" onClick={() => void load()}>
            Retry
          </button>
        )}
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
            {status.linked && (status.trash.canDelete === false || status.trash.error) && (
              <section class="card">
                <h2>Dropbox cannot delete</h2>
                <p class="error">{status.trash.canDelete === false ? "Dropbox needs write permission; reconnect." : status.trash.error}</p>
                <p class="muted">{user.role === "owner" ? "Link Dropbox again from the account screen." : "Ask the owner to link Dropbox again."}</p>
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
                {status.noThumbnail > 0 && (
                  <li>
                    <span>With no thumbnail, left out of lists</span>
                    <b>
                      <a href={NO_THUMBNAIL_URL} onClick={go(NO_THUMBNAIL_URL)}>
                        {count(status.noThumbnail)}
                      </a>
                    </b>
                  </li>
                )}
                <li>
                  <span>Examples for finding clutter</span>
                  <b>
                    <a href={CLUTTER_URL} onClick={go(CLUTTER_URL)}>
                      {count(status.clutter.yes)} clutter
                    </a>
                    {", "}
                    <a href={NOT_CLUTTER_URL} onClick={go(NOT_CLUTTER_URL)}>
                      {count(status.clutter.no)} not
                    </a>
                    {status.clutter.kept > 0 && `, ${count(status.clutter.kept)} kept from deleted`}
                    {status.clutter.waiting > 0 && `, ${count(status.clutter.waiting)} waiting for embedding`}
                  </b>
                </li>
                <ClutterLines c={status.clutter} />
                <li>
                  <span>Removed, awaiting purge</span>
                  <b>{count(status.deleted)}</b>
                </li>
                <li>
                  <span>Deleted by users, waiting for Dropbox</span>
                  <b>{count(status.trash.pending)}</b>
                </li>
                <li>
                  <span>Last sync</span>
                  <b>{status.lastSyncAt === null ? "never" : relativeTime(status.lastSyncAt)}</b>
                </li>
              </ul>
              {status.lastError && <p class="error">{status.lastError}</p>}
            </section>
            <Counts title="Thumbnails" counts={status.thumbs} rate={status.rates.thumbs} />
            <Counts title="Dates and places" counts={status.meta} rate={status.rates.meta} />
            <DateSources dates={status.dates} order={status.dateOrder} owner={user.role === "owner"} onChanged={load} />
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
            <section class="card">
              <h2>Runner</h2>
              <ul class="kv">
                <li>
                  <span>State</span>
                  <b class={status.runner.online ? "" : "muted"}>{status.runner.online ? "online" : status.runner.seenAt === null ? "never seen" : `offline, last seen ${relativeTime(status.runner.seenAt)}`}</b>
                </li>
                <li>
                  <span>Waker</span>
                  <b class={status.waker.connected ? "" : "muted"}>
                    {status.waker.connected ? (status.waker.wanted ? `connected, waking the machine: ${status.waker.reason}` : "connected, no wake wanted") : "not connected"}
                  </b>
                </li>
                {status.runner.source !== null && (
                  <li>
                    <span>Code</span>
                    <b class={status.runner.source === status.runner.wantedSource ? "muted" : ""}>{runnerCode(status.runner)}</b>
                  </li>
                )}
                {status.runner.report && status.runner.report.kinds.length > 0 && (
                  <li>
                    <span>Does</span>
                    <b>{status.runner.report.kinds.join(", ")}</b>
                  </li>
                )}
                {Object.entries(status.runner.report?.models ?? {}).map(([k, m]) => (
                  <li key={k}>
                    <span>Model for {k}</span>
                    <b>{m}</b>
                  </li>
                ))}
                {Object.entries(status.runner.report?.working ?? {}).map(([k, n]) => (
                  <li key={k}>
                    <span>Working on {k}</span>
                    <b>
                      {count(n)}
                      {status.runner.report?.rate[k] ? `, ${status.runner.report.rate[k]}/min` : ""}
                    </b>
                  </li>
                ))}
              </ul>
              {status.runner.report?.status && <p class="muted">{status.runner.report.status}</p>}
              <h3>Queues</h3>
              <ul class="kv">
                <Queue title="Rendering" q={status.queues.render} />
                <Queue title="Videos" q={status.queues.video} />
                <Queue title="Video locations" q={status.queues.locate} />
                <Queue title="Faces" q={status.queues.faces} />
                <Queue title="Embeddings" q={status.queues.embed} />
                <li>
                  <span>Reassign pass</span>
                  <b>{status.queues.reassign.ready + status.queues.reassign.leased + status.queues.reassign.waiting > 0 ? "wanted" : "none"}</b>
                </li>
              </ul>
            </section>
            <Counts title="Faces" counts={status.faces} />
            <Counts title="Image embeddings" counts={status.embed} />
            <Captions c={status.captions} owner={user.role === "owner"} onChanged={load} />
            <section class="card">
              <h2>People</h2>
              <ul class="kv">
                <li>
                  <span>Named</span>
                  <b>{count(status.people.named)}</b>
                </li>
                <li>
                  <span>Suggestions</span>
                  <b>{count(status.people.suggested)}</b>
                </li>
                <li>
                  <span>Faces found</span>
                  <b>{count(status.people.faces)}</b>
                </li>
                <li>
                  <span>Faces with no person</span>
                  <b>{count(status.people.unassigned)}</b>
                </li>
              </ul>
            </section>
            <button class="btn" onClick={() => void load()}>
              Refresh
            </button>
            {user.role === "owner" && <SearchExcludes />}
          </>
        )}
      </div>
    </div>
  );
}
