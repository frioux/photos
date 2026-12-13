// The harness: the sampled photos (samples/manifest.json) with blinking eyes, three ways.
//   /            every photo in a wall, as the app's grid would show them
//   /?photo=3    one photo, large
//   /?sheet=1    every face cut out, held at four stages of a blink, with what was measured (&from=0&to=9 for some,
//                &side=260&tight=0.8 for bigger, closer cut-outs)
// Also &hold=0.7 (every eye held that far shut), &debug=1, &rate=10.

import { Blinker, eyeFinder, fit, type Box, type Found } from "../../src/client/blink.ts";

interface Sample {
  file: string;
  width: number;
  height: number;
  faces: Box[];
}

const query = new URLSearchParams(location.search);
const $ = <T = HTMLElement>(id: string) => document.getElementById(id) as unknown as T;
const status = $("status");

const samples: Sample[] = await (await fetch("/samples/manifest.json")).json();
const view = query.has("sheet") ? "sheet" : query.has("photo") ? "one" : "grid";
$("views").innerHTML = `<a href="/">Wall</a> · <a href="/?photo=${query.get("photo") ?? 0}">One photo</a> · <a href="/?sheet=1">Every face, four stages</a>`;

let rate = Number(query.get("rate") ?? 1);
let hold: number | null = query.has("hold") ? Number(query.get("hold")) : null;
let debug = query.has("debug");
$<HTMLSelectElement>("rate").value = String(rate);
$<HTMLInputElement>("debug").checked = debug;

// Each shown photo: its element, what was found in it, and its blinker while one is running.
interface Shown {
  img: HTMLImageElement;
  found: Found[];
  blinker: Blinker | null;
  fixed: number | null; // a sheet cell is always held at its own stage
}
const shown: Shown[] = [];

function load(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`could not load ${src}`));
    img.src = src;
  });
}

function frame(parent: HTMLElement, img: HTMLImageElement): HTMLElement {
  const div = document.createElement("div");
  div.className = "frame";
  div.appendChild(img);
  parent.appendChild(div);
  return div;
}

// Draws the face boxes and lids over a photo: green for a face that blinks, pink for one left alone.
function outline(s: Shown): void {
  const host = s.img.parentElement!;
  host.querySelector(".debug")?.remove();
  if (!debug) return;
  const c = document.createElement("canvas");
  c.className = "debug";
  const dpr = devicePixelRatio;
  c.width = s.img.clientWidth * dpr, c.height = s.img.clientHeight * dpr;
  c.style.cssText = `left:${s.img.offsetLeft}px;top:${s.img.offsetTop}px;width:${s.img.clientWidth}px;height:${s.img.clientHeight}px`;
  const ctx = c.getContext("2d")!;
  const { scale, x, y } = fit(s.img);
  ctx.setTransform(scale * dpr, 0, 0, scale * dpr, x * dpr, y * dpr);
  ctx.lineWidth = 1 / scale;
  for (const f of s.found) {
    ctx.strokeStyle = f.skip ? "#f6a" : "#6f6";
    ctx.strokeRect(f.box.x * s.img.naturalWidth, f.box.y * s.img.naturalHeight, f.box.w * s.img.naturalWidth, f.box.h * s.img.naturalHeight);
    for (const eye of f.eyes) {
      for (const lid of [eye.upper, eye.lower]) {
        ctx.beginPath();
        lid.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
        ctx.stroke();
      }
    }
  }
  host.appendChild(c);
}

const idleSelect = $<HTMLSelectElement>("idle");
let idleTimer = 0;
let running = false;

function start(): void {
  running = true;
  for (const s of shown) {
    s.blinker ??= new Blinker(s.img, s.found, { rate });
    s.blinker.setHold(s.fixed ?? hold);
  }
  report();
}

function stop(): void {
  running = false;
  for (const s of shown) {
    if (s.fixed !== null) continue;
    s.blinker?.destroy();
    s.blinker = null;
  }
}

// Any sign of a person puts the eyes back to still and starts the wait over.
function active(): void {
  const wait = Number(idleSelect.value);
  clearTimeout(idleTimer);
  if (!wait) return void (running || start());
  if (running) stop();
  report(`Still. Blinking starts after ${wait} s without a touch, key, scroll or pointer move.`);
  idleTimer = window.setTimeout(start, wait * 1000);
}
for (const type of ["pointermove", "pointerdown", "keydown", "wheel", "scroll", "touchstart"]) addEventListener(type, active, { passive: true, capture: true });
idleSelect.onchange = active;

function report(text?: string): void {
  const faces = shown.filter((s) => s.fixed === null || s.fixed === 0).flatMap((s) => s.found);
  const blinking = faces.filter((f) => !f.skip).length;
  const why = new Map<string, number>();
  for (const f of faces) if (f.skip) why.set(f.skip, (why.get(f.skip) ?? 0) + 1);
  const left = [...why].map(([reason, n]) => `${n}: ${reason}`).join("; ");
  status.textContent = text ?? `${blinking} of ${faces.length} faces blink. ${left ? `Left alone, ${left}. ` : ""}${timing}`;
}
let timing = "";

$("rate").onchange = (e) => {
  rate = Number((e.target as HTMLSelectElement).value);
  for (const s of shown) s.blinker?.setRate(rate);
};
$("now").onclick = () => shown.forEach((s) => s.blinker?.blinkNow());
$("hold").oninput = (e) => {
  const v = Number((e.target as HTMLInputElement).value);
  hold = v ? v / 100 : null;
  $("holdv").textContent = hold === null ? "off" : `${v}%`;
  for (const s of shown) if (s.fixed === null) s.blinker?.setHold(hold);
};
$("debug").onchange = (e) => {
  debug = (e.target as HTMLInputElement).checked;
  shown.forEach(outline);
};
addEventListener("resize", () => shown.forEach(outline));

const t0 = performance.now();
const find = await eyeFinder("/blink/face_landmarker.task");
const loaded = performance.now() - t0;
let meshTime = 0, meshFaces = 0;

function findIn(img: HTMLImageElement, boxes: Box[]): Found[] {
  const t = performance.now();
  const found = find(img, boxes);
  meshTime += performance.now() - t, meshFaces += boxes.length;
  return found;
}

if (view === "grid") {
  for (const [i, sample] of samples.entries()) {
    const img = await load(`/samples/${sample.file}`);
    img.onclick = () => (location.href = `/?photo=${i}`);
    frame($("grid"), img);
    shown.push({ img, found: findIn(img, sample.faces), blinker: null, fixed: null });
    await new Promise(requestAnimationFrame); // let the wall fill in as it goes
  }
} else if (view === "one") {
  const i = Math.min(samples.length - 1, Math.max(0, Number(query.get("photo")) || 0));
  const img = await load(`/samples/${samples[i].file}`);
  const one = $("one");
  frame(one, img);
  const nav = document.createElement("p");
  nav.innerHTML = `${i > 0 ? `<a href="/?photo=${i - 1}">← previous</a>` : ""} &nbsp; ${samples[i].file} &nbsp; ${i < samples.length - 1 ? `<a href="/?photo=${i + 1}">next →</a>` : ""}`;
  nav.querySelectorAll("a").forEach((a) => (a.style.color = "#9cf"));
  one.appendChild(nav);
  shown.push({ img, found: findIn(img, samples[i].faces), blinker: null, fixed: null });
} else {
  const STAGES = [0, 0.35, 0.7, 1];
  const SIDE = Number(query.get("side") ?? 190);
  const tight = Number(query.get("tight") ?? 1.25); // the cut-out's side, in face boxes
  const from = Number(query.get("from") ?? 0), to = Number(query.get("to") ?? samples.length - 1);
  for (const [i, sample] of samples.entries()) {
    if (i < from || i > to) continue;
    const first = await load(`/samples/${sample.file}`);
    const found = findIn(first, sample.faces);
    for (const [n, f] of found.entries()) {
      const row = document.createElement("div");
      row.className = "row";
      $("sheet").appendChild(row);
      for (const stage of f.skip ? [0] : STAGES) {
        const cell = document.createElement("div");
        cell.className = "crop";
        cell.style.width = cell.style.height = `${SIDE}px`;
        const img = await load(first.src);
        const side = Math.max(f.box.w * sample.width, f.box.h * sample.height) * tight;
        const k = SIDE / side;
        img.style.cssText = `width:${sample.width * k}px;height:${sample.height * k}px;left:${SIDE / 2 - (f.box.x + f.box.w / 2) * sample.width * k}px;top:${SIDE / 2 - (f.box.y + f.box.h / 2) * sample.height * k}px`;
        cell.appendChild(img);
        row.appendChild(cell);
        shown.push({ img, found: [f], blinker: null, fixed: stage });
      }
      const note = document.createElement("div");
      note.className = "note";
      const m = Object.entries(f.metrics).map(([key, v]) => `${key} ${v.toFixed(2)}`).join(", ");
      note.innerHTML = `${sample.file} face ${n}, ${Math.round(f.box.w * sample.width)} px wide${f.skip ? `<br><span class="skipped">Left alone: ${f.skip}</span>` : ""}<br>${m}`;
      row.appendChild(note);
    }
  }
}

timing = `Mesh loaded in ${Math.round(loaded)} ms; ${meshFaces} faces read in ${Math.round(meshTime)} ms (${(meshTime / Math.max(1, meshFaces)).toFixed(1)} ms each).`;
shown.forEach(outline);
// Sheet cells are always held; the rest wait for idle as chosen.
for (const s of shown) {
  if (s.fixed === null) continue;
  s.blinker = new Blinker(s.img, s.found);
  s.blinker.setHold(s.fixed);
}
if (query.has("idle")) idleSelect.value = query.get("idle")!;
active();
report();
// The wall tells the dev server what this browser found, so two browsers can be compared (samples/report-*.json).
if (view === "grid") {
  const faces = shown.map((s, i) => ({ file: samples[i].file, faces: s.found.map((f) => ({ skip: f.skip, metrics: f.metrics })) }));
  const body = JSON.stringify({ agent: navigator.userAgent, dpr: devicePixelRatio, screen: [screen.width, screen.height], loaded, meshTime, faces });
  fetch("/report", { method: "POST", body }).catch(() => {});
}
document.title = "Blink harness: ready";
