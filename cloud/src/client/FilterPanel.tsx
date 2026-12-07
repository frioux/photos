import { useEffect, useState } from "preact/hooks";
import type { FoldersResponse } from "../shared/types";
import { api, errorMessage } from "./api";
import { hasFilters, shortcut, SORTS, span } from "./filters";
import type { Filters } from "./filters";
import { noFilters } from "./filters";
import { PeoplePicker } from "./PeoplePicker";

const MONTHS = Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(2000, i, 1)).toLocaleDateString(undefined, { month: "long", timeZone: "UTC" }));

// Browses folders one level at a time; picking one filters to everything under it.
function Folders({ prefix, excluded, onPick }: { prefix: string; excluded: boolean; onPick: (prefix: string) => void }) {
  const [data, setData] = useState<FoldersResponse | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    setData(null);
    api<FoldersResponse>("GET", `/api/folders?prefix=${encodeURIComponent(prefix)}${excluded ? "&excluded=1" : ""}`)
      .then((r) => live && (setData(r), setError("")))
      .catch((e) => live && setError(errorMessage(e)));
    return () => void (live = false);
  }, [prefix, excluded]);
  const crumbs = prefix.split("/").filter(Boolean);
  return (
    <div class="stack">
      <div class="crumbs">
        <button class="link" onClick={() => onPick("")}>
          All folders
        </button>
        {crumbs.map((c, i) => (
          <span key={i}>
            {" / "}
            <button class="link" onClick={() => onPick("/" + crumbs.slice(0, i + 1).join("/"))}>
              {c}
            </button>
          </span>
        ))}
      </div>
      {error && <p class="error">{error}</p>}
      {!data && !error && <p class="muted">Loading...</p>}
      <ul class="list">
        {data?.folders.map((f) => (
          <li key={f.path}>
            <button class="item folder" onClick={() => onPick(f.path)}>
              <span class="grow">{f.name}</span>
              <span class="muted">{f.photos.toLocaleString()}</span>
            </button>
          </li>
        ))}
        {data?.truncated && <li class="muted">Only the first {data.folders.length.toLocaleString()} folders are shown.</li>}
        {data && data.folders.length === 0 && <li class="muted">No folders below this one.</li>}
      </ul>
    </div>
  );
}

// `pinned` is a person the list is already of, who is not offered again in the picker.
export function FilterPanel({ filters, onChange, pinned }: { filters: Filters; onChange: (f: Filters) => void; pinned?: number }) {
  const [open, setOpen] = useState(false);
  const { year, month } = shortcut(filters);
  const thisYear = new Date().getFullYear();
  const active = hasFilters(filters);
  const set = (patch: Partial<Filters>) => onChange({ ...filters, ...patch });

  const pickYear = (value: string) => {
    if (!value) return set({ from: "", to: "" });
    set(span(Number(value), month));
  };
  const pickMonth = (value: string) => {
    if (year !== null) set(span(year, value ? Number(value) : null));
  };

  return (
    <>
      <button class={`btn small${active ? " primary" : ""}`} onClick={() => setOpen(!open)} aria-expanded={open}>
        Filter
      </button>
      {open && (
        <div class="panel stack">
          <div class="row">
            <label class="grow">
              <span class="muted">Date</span>
              <select class="input" value={filters.sort} onChange={(e) => set({ sort: (e.target as HTMLSelectElement).value })}>
                {SORTS.map(([k, label]) => (
                  <option key={k} value={k}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div class="row">
            <select class="input" value={year ?? ""} onChange={(e) => pickYear((e.target as HTMLSelectElement).value)} aria-label="Year">
              <option value="">{year === null && (filters.from || filters.to) ? "Custom dates" : "Any year"}</option>
              {Array.from({ length: thisYear - 1989 }, (_, i) => thisYear - i).map((y) => (
                <option key={y} value={y}>
                  {y}
                </option>
              ))}
            </select>
            <select class="input" disabled={year === null} value={month ?? ""} onChange={(e) => pickMonth((e.target as HTMLSelectElement).value)} aria-label="Month">
              <option value="">Any month</option>
              {MONTHS.map((m, i) => (
                <option key={m} value={i + 1}>
                  {m}
                </option>
              ))}
            </select>
          </div>
          <div class="row">
            <label class="grow">
              <span class="muted">From</span>
              <input class="input" type="date" value={filters.from} onChange={(e) => set({ from: (e.target as HTMLInputElement).value })} />
            </label>
            <label class="grow">
              <span class="muted">To</span>
              <input class="input" type="date" value={filters.to} onChange={(e) => set({ to: (e.target as HTMLInputElement).value })} />
            </label>
          </div>
          <PeoplePicker filters={filters} onChange={onChange} pinned={pinned} />
          <label class="check">
            <input type="checkbox" checked={filters.excluded} onChange={(e) => set({ excluded: e.currentTarget.checked })} /> Show excluded images
          </label>
          <Folders prefix={filters.prefix} excluded={filters.excluded} onPick={(prefix) => set({ prefix })} />
          <div class="row">
            <button class="btn" disabled={!active} onClick={() => onChange({ ...noFilters, q: filters.q, in: filters.in, sort: filters.sort })}>
              Clear filters
            </button>
            <button class="btn primary" onClick={() => setOpen(false)}>
              Done
            </button>
          </div>
        </div>
      )}
    </>
  );
}
