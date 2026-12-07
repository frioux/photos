import { useEffect, useRef, useState } from "preact/hooks";
import type { FoldersResponse, SearchExcludesResponse } from "../shared/types";
import { api, errorMessage } from "./api";
import { count } from "./format";
import { useAction, useDebounced } from "./hooks";

// Types a folder path (it always starts with "/") and offers the folders below its last "/" that match the rest; a folder typed in full can be excluded.
function FolderPicker({ taken, onExclude }: { taken: string[]; onExclude: (path: string) => Promise<void> }) {
  const [text, setText] = useState("");
  const [listing, setListing] = useState<{ parent: string; res: FoldersResponse } | null>(null);
  const cache = useRef(new Map<string, Promise<FoldersResponse>>());
  const add = useAction(async () => {
    await onExclude(target);
    setText("");
  });
  const slash = text.lastIndexOf("/");
  const parent = slash > 0 ? text.slice(0, slash).toLowerCase() : "";
  const fragment = text.slice(slash + 1).toLowerCase();
  const settled = useDebounced(parent, 200);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    let p = cache.current.get(settled);
    if (!p) {
      p = api<FoldersResponse>("GET", `/api/folders?prefix=${encodeURIComponent(settled)}&excluded=1`);
      p.catch(() => cache.current.delete(settled));
      if (cache.current.size >= 50) cache.current.clear();
      cache.current.set(settled, p);
    }
    p.then((res) => live && (setListing({ parent: settled, res }), setError(""))).catch((e) => live && setError(errorMessage(e)));
    return () => void (live = false);
  }, [settled]);

  const current = listing && listing.parent === parent ? listing.res : null;
  const names = current?.folders ?? [];
  const matches = fragment || text.endsWith("/") ? [...names.filter((f) => f.name.toLowerCase().startsWith(fragment)), ...names.filter((f) => !f.name.toLowerCase().startsWith(fragment) && f.name.toLowerCase().includes(fragment))].slice(0, 50) : names.slice(0, 50);
  // The path typed in full, if it is a folder: its count is its own listing's (after a "/") or its entry in the parent's.
  const target = text.replace(/\/+$/, "").toLowerCase();
  const photos = !current || !target ? null : text.endsWith("/") ? (current.prefix === target ? current.photos : null) : (names.find((f) => f.path === target)?.photos ?? null);
  const pick = (name: string) => setText(text.slice(0, slash + 1) + name + "/");
  return (
    <form class="stack" onSubmit={(e) => (e.preventDefault(), photos === null && matches.length > 0 && pick(matches[0].name))}>
      <input
        class="input path-input"
        value={text}
        placeholder="/Photos/Screenshots"
        autocapitalize="off"
        autocorrect="off"
        spellcheck={false}
        aria-label="Folder to exclude"
        onInput={(e) => setText(e.currentTarget.value.replace(/^(?=[^/])/, "/"))}
      />
      {error && <p class="error">{error}</p>}
      {photos !== null && !taken.includes(target) ? (
        <>
          <p class="muted">{count(photos)} images will be excluded.</p>
          <button type="button" class="btn primary" disabled={add.busy} onClick={() => void add.run()}>
            Exclude this folder
          </button>
        </>
      ) : (
        photos !== null && <p class="muted">Already excluded.</p>
      )}
      {add.error && <p class="error">{add.error}</p>}
      <ul class="list">
        {matches.map((f) => (
          <li key={f.path}>
            <button type="button" class="item folder" onClick={() => pick(f.name)}>
              <span class="grow">{f.name}</span>
              <span class="muted">{count(f.photos)}</span>
            </button>
          </li>
        ))}
        {current?.truncated && <li class="muted">Only the first {count(current.folders.length)} folders are listed.</li>}
      </ul>
    </form>
  );
}

// The owner's folders that stay indexed but are left out of lists and searches unless "Show excluded images" is checked.
export function SearchExcludes() {
  const [data, setData] = useState<SearchExcludesResponse | null>(null);
  const [error, setError] = useState("");
  const save = async (prefixes: string[]) => setData(await api<SearchExcludesResponse>("PUT", "/api/search-excludes", { prefixes }));
  useEffect(() => {
    api<SearchExcludesResponse>("GET", "/api/search-excludes")
      .then(setData)
      .catch((e) => setError(errorMessage(e)));
  }, []);
  const paths = data?.excludes.map((x) => x.path) ?? [];
  const drop = async (path: string) => {
    setError("");
    try {
      await save(paths.filter((p) => p !== path));
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  return (
    <details class="card">
      <summary>Advanced</summary>
      <div class="stack">
        <h3>Folders excluded from browsing and search</h3>
        <p class="muted">These photos stay indexed but are left out of every list and search. They show when "Show excluded images" is checked in the filter.</p>
        {data && (
          <ul class="list">
            {data.excludes.map((x) => (
              <li key={x.path} class="item">
                <span class="grow path">{x.path}</span>
                <span class="muted">{count(x.photos)}</span>
                <button class="btn small" onClick={() => void drop(x.path)}>
                  Remove
                </button>
              </li>
            ))}
            {data.excludes.length === 0 && <li class="muted">None.</li>}
          </ul>
        )}
        {data && <p class="muted">{count(data.photos)} images excluded</p>}
        {error && <p class="error">{error}</p>}
        <FolderPicker taken={paths} onExclude={(path) => save([...paths, path])} />
      </div>
    </details>
  );
}
