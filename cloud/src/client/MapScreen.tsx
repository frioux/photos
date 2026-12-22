import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type * as Leaflet from "leaflet";
import type { Box, MapCell, MapResponse, User } from "../shared/types";
import { api, errorMessage } from "./api";
import { Chips } from "./Chips";
import { browseUrl, filterQuery, parseSearch, PHOTOS, withTag } from "./filters";
import type { Filters } from "./filters";
import { Lightbox } from "./Lightbox";
import { thumbUrl } from "./people";
import { go, navigate, useLocation } from "./router";
import { FIELDS, SearchBox } from "./SearchBox";

const MAX_ZOOM = 19;
// How long the map rests before the photos in view are asked for, and how far a tap on a group zooms in.
const SETTLE_MS = 250;
const ZOOM_STEP = 2;
// A group tapped at the deepest zoom opens the timeline on this much of the map (degrees) around it, about 300 m.
const SPOT = 0.003;

// A view in the URL: `view=lat,lon,zoom`.
const parseView = (search: string): { center: [number, number]; zoom: number } | null => {
  const v = (new URLSearchParams(search).get("view") ?? "").split(",");
  const [lat, lon, zoom] = v.map((x) => (x.trim() === "" ? NaN : Number(x)));
  if (v.length !== 3 || ![lat, lon, zoom].every(Number.isFinite) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { center: [lat, lon], zoom: Math.min(MAX_ZOOM, Math.max(0, Math.round(zoom))) };
};

// Leaflet counts longitude on past the date line as the map is panned around the world; the API's boxes do not.
const wrap = (x: number) => ((((x + 180) % 360) + 360) % 360) - 180;
const round5 = (n: number) => String(Math.round(n * 1e5) / 1e5);
const viewString = (map: Leaflet.Map) => {
  const c = map.getCenter();
  return `${round5(c.lat)},${round5(wrap(c.lng))},${Math.round(map.getZoom())}`;
};

// What the map shows, as a box: all the longitudes when it shows the world, west > east when it crosses the date line.
function visibleBox(map: Leaflet.Map): Box {
  const b = map.getBounds();
  const south = Math.max(-90, Math.min(90, b.getSouth()));
  const north = Math.max(-90, Math.min(90, b.getNorth()));
  if (b.getEast() - b.getWest() >= 360) return [-180, south, 180, north];
  const west = wrap(b.getWest());
  let east = wrap(b.getEast());
  if (east === -180 && b.getEast() > 0) east = 180;
  return [west, south, east, north];
}

// The map screen's own URL: the filters (the box is for the timeline, not here) and where the map is.
const mapScreenUrl = (f: Filters, view: string | null) => {
  const u = browseUrl("/map", PHOTOS, { ...f, box: null }, false);
  return view ? `${u}${u.includes("?") ? "&" : "?"}view=${view}` : u;
};

// A cover photo as a small square, with how many photos it stands for when more than one. Built as elements, not HTML.
function pin(L: typeof Leaflet, cell: MapCell) {
  const el = document.createElement("div");
  el.className = "pin-box";
  const img = document.createElement("img");
  img.src = thumbUrl(cell, "sm");
  img.alt = "";
  img.draggable = false;
  img.onerror = () => (img.style.visibility = "hidden");
  el.appendChild(img);
  if (cell.count > 1) {
    const n = document.createElement("span");
    n.className = "pin-n";
    n.textContent = cell.count > 999 ? "999+" : String(cell.count);
    el.appendChild(n);
  }
  return L.divIcon({ className: "pin", html: el, iconSize: [48, 48], iconAnchor: [24, 24] });
}

// The same query as the timeline, drawn on a map: photos with a position, grouped into squares of a grid that gets finer as
// you zoom in. The map's place is in the URL (`view`), replaced as it moves so that reload and back land where you were.
// A `box` in the URL (from the timeline's "Map area") is only where the map opens: what the map filters by is what it shows.
export function MapScreen({ user }: { user: User }) {
  const { search } = useLocation();
  const { filters } = useMemo(() => parseSearch(search, PHOTOS), [search]);
  const view = useMemo(() => parseView(search), [search]);
  const el = useRef<HTMLDivElement>(null);
  const live = useRef<{ L: typeof Leaflet; map: Leaflet.Map; pins: Leaflet.LayerGroup } | null>(null);
  const timer = useRef(0);
  const seq = useRef(0);
  const [here, setHere] = useState<{ total: number; box: Box } | null>(null);
  const [error, setError] = useState("");
  const [truncated, setTruncated] = useState(false);
  const [none, setNone] = useState(false);
  const [openId, setOpenId] = useState<number | null>(null);
  // Map events outlive the render they were made in: they read the filters and the way back through this.
  const latest = useRef({ filters, view, search });
  latest.current = { filters, view, search };
  const sortless = (f: Filters) => filterQuery({ ...f, sort: "taken" });
  const key = sortless({ ...filters, box: null });

  const load = async () => {
    const c = live.current;
    if (!c) return;
    const box = visibleBox(c.map);
    const mine = ++seq.current;
    try {
      const q = filterQuery({ ...latest.current.filters, box, sort: "taken" });
      const r = await api<MapResponse>("GET", `/api/map?zoom=${Math.round(c.map.getZoom())}&${q}`);
      if (mine !== seq.current) return;
      c.pins.clearLayers();
      for (const cell of r.cells) {
        const m = c.L.marker([cell.lat, cell.lon], { icon: pin(c.L, cell), keyboard: true, title: `${cell.count.toLocaleString()} ${cell.count === 1 ? "photo" : "photos"}` });
        m.on("click", () => tap(cell));
        m.addTo(c.pins);
        m.getElement()?.setAttribute("aria-label", `${cell.count.toLocaleString()} ${cell.count === 1 ? "photo" : "photos"}`);
      }
      setHere({ total: r.total, box });
      setTruncated(r.truncated);
      setError("");
    } catch (e) {
      if (mine === seq.current) setError(errorMessage(e));
    }
  };
  // One photo opens in the lightbox over the map; a group zooms in on itself, and at the deepest zoom opens the timeline there.
  const tap = (cell: MapCell) => {
    const c = live.current!;
    if (cell.count === 1) return setOpenId(cell.photoId);
    if (c.map.getZoom() < MAX_ZOOM) return void c.map.setView([cell.lat, cell.lon], Math.min(MAX_ZOOM, c.map.getZoom() + ZOOM_STEP));
    const box: Box = [Math.max(-180, cell.lon - SPOT), Math.max(-90, cell.lat - SPOT), Math.min(180, cell.lon + SPOT), Math.min(90, cell.lat + SPOT)];
    navigate(browseUrl("/", PHOTOS, { ...latest.current.filters, box }, false));
  };
  const writeView = () => navigate(mapScreenUrl(latest.current.filters, viewString(live.current!.map)), true);

  useEffect(() => {
    let dead = false;
    let ro: ResizeObserver | undefined;
    (async () => {
      try {
        // Leaflet and its stylesheet load here, so the timeline's bundle does not carry them.
        const [L] = await Promise.all([import("leaflet"), import("leaflet/dist/leaflet.css")]);
        if (dead) return;
        const map = L.map(el.current!, { worldCopyJump: true, maxZoom: MAX_ZOOM });
        L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
          maxZoom: MAX_ZOOM, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors',
        }).addTo(map);
        const pins = L.layerGroup().addTo(map);
        const { view, filters } = latest.current;
        const fit = (b: Box) => map.fitBounds([[b[1], b[0]], [b[3], b[2] < b[0] ? b[2] + 360 : b[2]]], { animate: false, padding: [24, 24], maxZoom: 16 });
        map.setView([20, 0], 2, { animate: false });
        if (view) map.setView(view.center, view.zoom, { animate: false });
        else if (filters.box) fit(filters.box);
        else {
          const r = await api<MapResponse>("GET", `/api/map?zoom=2&${sortless(filters)}`);
          if (dead) return map.remove();
          if (r.bounds) fit(r.bounds);
          else setNone(true);
        }
        live.current = { L, map, pins };
        map.on("moveend", () => {
          // The map fires a last move as its element leaves the page (its size goes to nothing): by then the URL is another
          // screen's, and writing the view would bring this one back.
          if (location.pathname !== "/map") return;
          writeView();
          clearTimeout(timer.current);
          timer.current = window.setTimeout(() => void load(), SETTLE_MS);
        });
        // The chips row can wrap onto another line, which changes how much of the screen the map has.
        ro = new ResizeObserver(() => map.invalidateSize());
        ro.observe(el.current!);
        writeView();
        void load();
      } catch (e) {
        if (!dead) setError(errorMessage(e));
      }
    })();
    return () => {
      dead = true;
      ro?.disconnect();
      clearTimeout(timer.current);
      seq.current++;
      live.current?.map.remove();
      live.current = null;
    };
  }, []);

  // A filter changed: the same view, asked for again.
  useEffect(() => {
    clearTimeout(timer.current);
    void load();
  }, [key]);

  // Back and forward move the map to the view in the URL; a view the map itself wrote is already where it is.
  useEffect(() => {
    const c = live.current;
    if (c && view && `${round5(view.center[0])},${round5(wrap(view.center[1]))},${view.zoom}` !== viewString(c.map)) c.map.setView(view.center, view.zoom, { animate: false });
  }, [search]);

  const setFilters = (f: Filters) => navigate(mapScreenUrl(f, live.current ? viewString(live.current.map) : null), true);
  const back = browseUrl("/", PHOTOS, { ...filters, box: null }, false);
  const open = (id: number) => (
    <Lightbox
      key={id} user={user} id={id} photos={[]} hasMore={false} loadMore={() => {}} onMove={() => {}} from={null} onClose={() => setOpenId(null)}
      onRemoved={() => void load()} onChanged={() => latest.current.filters.smart.length && void load()} onTag={(tag) => navigate(browseUrl("/", PHOTOS, { ...withTag(filters, tag), box: null }, false))}
    />
  );

  return (
    <div class="screen wide mapscreen">
      <header class="bar">
        <h1>Map</h1>
        <a class="btn small" href={back} onClick={go(back)}>
          Photos
        </a>
      </header>
      <SearchBox filters={filters} fields={FIELDS} placeholder="Search captions, tags and folders" onChange={setFilters} />
      <Chips filters={filters} onChange={setFilters} place={false} />
      <div class="mapwrap">
        <div class="map" ref={el} inert={openId !== null} />
        {error && <p class="error mapnote">{error}</p>}
        {!error && none && !here?.total && <p class="muted mapnote">No photos here have a location.</p>}
        {!error && truncated && <p class="muted mapnote">Only the fullest places are shown. Zoom in to see more.</p>}
        <button
          class="btn primary here" disabled={!here || here.total === 0}
          onClick={() => here && navigate(browseUrl("/", PHOTOS, { ...filters, box: here.box }, false))}
        >
          Show {(here?.total ?? 0).toLocaleString()} photos here
        </button>
      </div>
      {openId !== null && open(openId)}
    </div>
  );
}
