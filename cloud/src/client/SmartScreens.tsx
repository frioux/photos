// The smart tags' own screens: the list of them, setting one up, teaching it, its page of suggestions and answers, and
// changing it. Teaching and the page are the ordinary browser in a mode of its own.
import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import { SMART_DESCRIPTION_MAX, SMART_NAME_MAX } from "../shared/types";
import type { SmartTag, SmartView, User } from "../shared/types";
import { loadAlbums } from "./albums";
import { api, errorMessage } from "./api";
import { Browser } from "./Browser";
import { browseUrl, filtersOf, noFilters, PHOTOS } from "./filters";
import { count } from "./format";
import { go, navigate, useLocation } from "./router";
import { SmartName } from "./SmartName";
import { reviewLabel, smartPath, smartState, viewOf } from "./smartState";
import { refreshSmart, useSmart } from "./tags";
import { Steps } from "./Teach";

const teachPath = (id: number) => `/smart/${id}/teach`;

// A plain screen: a way back, a title, and what scrolls.
function Page({ back, backLabel, title, action, children }: { back: string; backLabel: string; title: ComponentChildren; action?: ComponentChildren; children: ComponentChildren }) {
  return (
    <div class="screen smartscreen">
      <header class="bar">
        <a class="btn small" href={back} onClick={go(back)}>
          {backLabel}
        </a>
        <h1>{title}</h1>
        {action}
      </header>
      <div class="scroll pad stack">{children}</div>
    </div>
  );
}

// What is shown while the smart tags load, or when the one asked for is not among them.
function Missing({ loaded, error }: { loaded: boolean; error: string }) {
  return (
    <Page back="/smart" backLabel="Smart tags" title="Smart tag">
      {error && <p class="error">{error}</p>}
      {error && !loaded && (
        <button class="btn" onClick={() => void refreshSmart()}>
          Retry
        </button>
      )}
      {!error && <p class="muted">{loaded ? "This smart tag is gone." : "Loading..."}</p>}
    </Page>
  );
}

export function SmartIndex({ user }: { user: User }) {
  const edit = user.role !== "viewer";
  const { list, error } = useSmart();
  const create = edit && (
    <a class="btn small smart" href="/smart/new" onClick={go("/smart/new")}>
      New smart tag
    </a>
  );
  return (
    <Page back="/" backLabel="Photos" title="Smart tags" action={create}>
      <p>
        A smart tag learns something you want found. You answer Yes or No on some photos, and it suggests others that look alike. It never changes or
        deletes a photo by itself.
      </p>
      {error && <p class="error">{error}</p>}
      {!list && error && (
        <button class="btn" onClick={() => void refreshSmart()}>
          Retry
        </button>
      )}
      {!list && !error && <p class="muted">Loading...</p>}
      {list?.length === 0 && <p class="muted">No smart tags yet.{edit ? " Make one to get started." : ""}</p>}
      {list?.map((t) => <Card key={t.id} tag={t} edit={edit} />)}
    </Page>
  );
}

function Card({ tag, edit }: { tag: SmartTag; edit: boolean }) {
  const { text, action } = smartState(tag);
  return (
    <section class="smartcard">
      <a class="open" href={smartPath(tag.id)} onClick={go(smartPath(tag.id))}>
        <h2>
          <SmartName name={tag.name} />
        </h2>
        {tag.description && <p class="description">{tag.description}</p>}
        <p class="state">{text}</p>
      </a>
      {action === "review" && (
        <a class="btn smart" href={smartPath(tag.id)} onClick={go(smartPath(tag.id))}>
          {reviewLabel(tag.suggested, edit)}
        </a>
      )}
      {action === "examples" && edit && (
        <a class="btn smart" href={teachPath(tag.id)} onClick={go(teachPath(tag.id))}>
          Give examples
        </a>
      )}
    </section>
  );
}

// The server's message, as a sentence about the box it is shown under.
const sentence = (message: string) => {
  const s = message.replace(/^invalid [a-z ]+: /, "");
  return s.charAt(0).toUpperCase() + s.slice(1);
};

// The name and what it should find, for a new smart tag and (with `tag`) for changing one's.
function SmartForm({ tag, label, onSave }: { tag?: SmartTag; label: string; onSave: (body: { name: string; description: string }) => Promise<void> }) {
  const [name, setName] = useState(tag?.name ?? "");
  const [description, setDescription] = useState(tag?.description ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const about = error.startsWith("invalid description") ? "description" : "name";
  const message = error && (
    <p class="error" id="smart-error" role="alert">
      {sentence(error)}
    </p>
  );
  return (
    <form
      class="stack"
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy || !name.trim()) return;
        setBusy(true);
        setError("");
        try {
          await onSave({ name, description });
        } catch (e) {
          setError(errorMessage(e));
        } finally {
          setBusy(false);
        }
      }}
    >
      <label class="field">
        <b>Name</b>
        <input
          class="input" value={name} maxLength={SMART_NAME_MAX} placeholder="Woodworking" autocomplete="off" enterkeyhint="done"
          aria-invalid={!!error && about === "name"} aria-describedby={error && about === "name" ? "smart-error" : undefined}
          onInput={(e) => (setName(e.currentTarget.value), setError(""))}
        />
      </label>
      {about === "name" && message}
      <label class="field">
        <b>What should it find?</b>
        <span class="muted">Optional</span>
        <textarea
          class="input" rows={3} value={description} maxLength={SMART_DESCRIPTION_MAX} placeholder="Things on the workbench, cuts and joints"
          onInput={(e) => (setDescription(e.currentTarget.value), setError(""))}
        />
      </label>
      {about === "description" && message}
      <div class="guidance">
        <p>
          <b>Works:</b> things you can see in a picture, like woodworking, receipts, or the dog.
        </p>
        <p>
          <b>Does not work:</b> trips, dates, or who is in it (People does that).
        </p>
      </div>
      <button class="btn smart big" type="submit" disabled={busy || !name.trim()}>
        {label}
      </button>
    </form>
  );
}

export function SmartNew({ user }: { user: User }) {
  const save = async (body: { name: string; description: string }) => {
    const made = await api<SmartTag>("POST", "/api/smart", body);
    await refreshSmart();
    navigate(`${teachPath(made.id)}?setup=1`, true);
  };
  return (
    <Page back="/smart" backLabel="Cancel" title="New smart tag">
      {user.role === "viewer" ? (
        <p class="muted">Only editors make smart tags.</p>
      ) : (
        <>
          <Steps at={1} />
          <SmartForm label="Next: give examples" onSave={save} />
        </>
      )}
    </Page>
  );
}

export function SmartEdit({ user, id }: { user: User; id: number }) {
  const { list, error } = useSmart();
  const [failed, setFailed] = useState("");
  const tag = list?.find((t) => t.id === id);
  if (!tag) return <Missing loaded={list !== null} error={error} />;
  const save = async (body: { name: string; description: string }) => {
    await api("PATCH", `/api/smart/${id}`, body);
    await refreshSmart();
    navigate(smartPath(id), true);
  };
  const remove = async () => {
    const answers = tag.yes + tag.no + tag.kept;
    try {
      // Albums that filter by it lose what it gave them, so they are named.
      const used = (await loadAlbums(true)).albums.filter((a) => filtersOf(a.filter).smart.some((s) => s.id === id)).map((a) => a.name);
      const warning = used.length
        ? ` Used by the album${used.length === 1 ? "" : "s"} ${new Intl.ListFormat("en").format(used)}, which will then hold only photos added by hand.`
        : "";
      if (!confirm(`Deletes ${tag.name}, its ${count(answers)} ${answers === 1 ? "answer" : "answers"} and what it learnt. No photo is changed or deleted.${warning}`)) return;
      await api("DELETE", `/api/smart/${id}`);
      navigate("/smart", true);
      void refreshSmart();
    } catch (e) {
      setFailed(errorMessage(e));
    }
  };
  return (
    <Page back={smartPath(id)} backLabel="Cancel" title="Edit smart tag">
      {user.role === "viewer" ? (
        <p class="muted">Only editors change smart tags.</p>
      ) : (
        <>
          <SmartForm tag={tag} label="Save" onSave={save} />
          <hr />
          <button class="btn danger" onClick={() => void remove()}>
            Delete smart tag
          </button>
          {failed && <p class="error">{failed}</p>}
        </>
      )}
    </Page>
  );
}

export function SmartTeach({ user, id }: { user: User; id: number }) {
  const { list, error } = useSmart();
  const { search } = useLocation();
  const tag = list?.find((t) => t.id === id);
  if (!tag) return <Missing loaded={list !== null} error={error} />;
  if (user.role === "viewer") {
    return (
      <Page back={smartPath(id)} backLabel="Back" title={<SmartName name={tag.name} />}>
        <p class="muted">Only editors teach smart tags.</p>
      </Page>
    );
  }
  const setup = new URLSearchParams(search).get("setup") === "1";
  return <Browser user={user} base={teachPath(id)} facesDefault={false} title={tag.name} teach={{ tag, setup }} />;
}

// Why a view of a smart tag has no photos.
function Empty({ tag, view, edit }: { tag: SmartTag; view: SmartView; edit: boolean }) {
  const kept = tag.kept > 0 && <p class="muted">Answers on photos since deleted are still remembered ({count(tag.kept)}).</p>;
  const teach = edit && (
    <a class="btn smart" href={teachPath(tag.id)} onClick={go(teachPath(tag.id))}>
      Give examples
    </a>
  );
  if (view !== "suggested") {
    return (
      <div class="empty stack">
        <p>No photos answered {view === "yes" ? "Yes" : "No"} {tag.kept > 0 ? "are in the library now" : "yet"}.</p>
        {kept}
        {teach}
      </div>
    );
  }
  const state = smartState(tag);
  return (
    <div class="empty stack">
      {tag.needed > 0 || tag.work || !tag.model ? <p>{state.text}</p> : <p>Nothing to review. It has no new guesses.</p>}
      {tag.needed === 0 && tag.work?.state === "scoring" && <progress max={tag.work.total} value={tag.work.done} aria-hidden="true" />}
      {state.action === "examples" && teach}
    </div>
  );
}

export function SmartPage({ user, id }: { user: User; id: number }) {
  const edit = user.role !== "viewer";
  const { list, error } = useSmart();
  const view = viewOf(useLocation().search);
  const tag = list?.find((t) => t.id === id);
  if (!tag) return <Missing loaded={list !== null} error={error} />;
  // The ordinary browser with this smart tag's chip on, to add other filters to.
  const search = browseUrl("/", PHOTOS, { ...noFilters, smart: [{ id, view: "likely" }] }, false);
  const views: [SmartView, string, number][] = [["suggested", "Suggestions", tag.suggested], ["yes", "Yes", tag.yes], ["no", "No", tag.no]];
  return (
    <Browser
      user={user} base={`/smart/${id}`} facesDefault={false} title={tag.name} smart={{ tag, view }}
      empty={<Empty tag={tag} view={view} edit={edit} />}
      // An empty list is asked for again when there may be something to show.
      refresh={`${tag.model?.trainedAt}|${tag.work?.state}|${tag.suggested > 0}`}
    >
      <section class="smartband">
        <h2>
          <SmartName name={tag.name} />
        </h2>
        {tag.description && <p class="description">{tag.description}</p>}
        <p class="state">{smartState(tag).text}</p>
        {edit && (
          <div class="row">
            <a class="btn smart" href={teachPath(id)} onClick={go(teachPath(id))}>
              Give examples
            </a>
            <a class="btn" href={`/smart/${id}/edit`} onClick={go(`/smart/${id}/edit`)}>
              Edit
            </a>
          </div>
        )}
        <div class="row">
          <a class="btn smartline" href={search} onClick={go(search)}>
            Search with this
          </a>
        </div>
      </section>
      <nav class="views" aria-label="Which photos">
        {views.map(([v, label, n]) => (
          <button key={v} aria-pressed={v === view} onClick={() => navigate(smartPath(id, v), true)}>
            {label} <span>({count(n)})</span>
          </button>
        ))}
      </nav>
      {view === "suggested" && tag.suggested > 0 && <p class="muted">Likeliest first.</p>}
    </Browser>
  );
}
