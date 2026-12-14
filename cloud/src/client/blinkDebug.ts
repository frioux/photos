// The blink debug panel, opened by typing "xyzzy" (blinkIdle.ts). It reads the photos on screen at once, keeps up as
// the page scrolls and changes, and sets them blinking whatever the idle wait or the motion setting says. Its controls
// are the blink harness's: blink now, a faster rate, every eye held part shut, and the face boxes and lids drawn over
// the photos (green for a face that blinks, pink for one left alone).

import { Blinker, fit, type Found } from "./blink";
import { onScreen, readEyes } from "./blinkPage";

interface Shown {
  src: string;
  found: Found[];
  blinker: Blinker | null;
  outline: HTMLCanvasElement | null;
}

const STYLE = `
.blinkdebug { position: fixed; z-index: 50; right: calc(8px + env(safe-area-inset-right)); bottom: calc(8px + env(safe-area-inset-bottom)); width: 300px; max-width: calc(100vw - 16px); box-sizing: border-box; padding: 8px 10px; border-radius: 10px; background: rgba(24, 24, 24, 0.92); color: #ddd; font: 13px/1.4 system-ui, sans-serif; box-shadow: 0 4px 16px rgba(0, 0, 0, 0.5); }
.blinkdebug div { display: flex; flex-wrap: wrap; gap: 6px 12px; align-items: center; margin-bottom: 6px; }
.blinkdebug label { display: flex; gap: 6px; align-items: center; white-space: nowrap; }
.blinkdebug b { flex: 1; }
.blinkdebug button, .blinkdebug select { font: inherit; font-size: 16px; }
.blinkdebug input[type=range] { flex: 1; min-width: 0; }
.blinkdebug .grow { flex: 1; }
.blinkdebug p { margin: 0; color: #999; }
`;

export function blinkDebug(onClose: () => void): () => void {
  const panel = document.createElement("div");
  panel.className = "blinkdebug";
  panel.innerHTML = `<style>${STYLE}</style>
    <div><b>Blink</b><button data-do="close" aria-label="Close">×</button></div>
    <div><button data-do="now">Blink all now</button><label>Rate <select><option value="1">human</option><option value="3">3×</option><option value="10">10×</option></select></label></div>
    <div><label class="grow">Hold shut <input type="range" min="0" max="100" value="0" /> <span>off</span></label></div>
    <div><label><input type="checkbox" /> Show what was found</label></div>
    <p>Looking…</p>`;
  document.body.appendChild(panel);
  const status = panel.querySelector("p")!;
  const holdNote = panel.querySelector("span")!;

  const shown = new Map<HTMLImageElement, Shown>();
  let rate = 1;
  let hold: number | null = null;
  let outlines = false;
  let turn = 0; // counts the scans, so one overtaken by the next gives up
  let closed = false;
  let timer = 0;
  let failed = "";

  // Draws the face boxes and lids over a photo, or with outlines off takes them away.
  const outline = (img: HTMLImageElement, s: Shown) => {
    s.outline?.remove();
    s.outline = null;
    const host = img.parentElement;
    if (!outlines || !host || !s.found.length || !img.clientWidth) return;
    const c = document.createElement("canvas");
    const dpr = devicePixelRatio || 1;
    c.width = img.clientWidth * dpr;
    c.height = img.clientHeight * dpr;
    c.style.cssText = `position:absolute;pointer-events:none;left:${img.offsetLeft + img.clientLeft}px;top:${img.offsetTop + img.clientTop}px;width:${img.clientWidth}px;height:${img.clientHeight}px`;
    const ctx = c.getContext("2d")!;
    const { scale, x, y } = fit(img);
    ctx.setTransform(scale * dpr, 0, 0, scale * dpr, x * dpr, y * dpr);
    ctx.lineWidth = 1.5 / scale;
    const nw = img.naturalWidth, nh = img.naturalHeight;
    for (const f of s.found) {
      ctx.strokeStyle = f.skip ? "#f6a" : "#6f6";
      ctx.strokeRect(f.box.x * nw, f.box.y * nh, f.box.w * nw, f.box.h * nh);
      for (const eye of f.eyes) {
        for (const lid of [eye.upper, eye.lower]) {
          ctx.beginPath();
          lid.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
          ctx.stroke();
        }
      }
    }
    host.appendChild(c);
    s.outline = c;
  };

  const drop = (s: Shown) => {
    s.blinker?.destroy();
    s.outline?.remove();
  };

  const report = () => {
    const faces = [...shown.values()].flatMap((s) => s.found);
    const why = new Map<string, number>();
    for (const f of faces) if (f.skip) why.set(f.skip, (why.get(f.skip) ?? 0) + 1);
    const left = [...why].map(([reason, n]) => `${n}: ${reason}`).join("; ");
    status.textContent = `${shown.size} photos on screen. ${faces.length - [...why.values()].reduce((a, n) => a + n, 0)} of ${faces.length} faces blink.${left ? ` Left alone, ${left}.` : ""}${failed}`;
  };

  // Brings `shown` in line with the photos in the window: lets go of those that left, reads those that came.
  const scan = () => {
    const mine = ++turn;
    const now = new Set(onScreen());
    for (const [img, s] of shown) {
      if (now.has(img) && img.currentSrc === s.src) continue;
      drop(s);
      shown.delete(img);
    }
    shown.forEach((s, img) => outline(img, s)); // a photo may have moved or changed size
    report();
    const each = (img: HTMLImageElement, found: Found[]) => {
      const s: Shown = { src: img.currentSrc, found, blinker: found.some((f) => f.eyes.length) ? new Blinker(img, found, { rate }) : null, outline: null };
      s.blinker?.setHold(hold);
      shown.set(img, s);
      outline(img, s);
      report();
    };
    readEyes([...now].filter((img) => !shown.has(img)), each, () => closed || mine !== turn).then(
      () => (failed = ""),
      (e) => {
        failed = ` Could not read the photos: ${e instanceof Error ? e.message : e}`;
        report();
      },
    );
  };
  const soon = () => {
    clearTimeout(timer);
    timer = window.setTimeout(scan, 250);
  };
  // What can change the photos in the window: scrolling, a new size, a photo arriving, and anything a tap or key does.
  const SIGNS = ["scroll", "resize", "load", "click", "keyup", "popstate"];
  for (const sign of SIGNS) addEventListener(sign, soon, { passive: true, capture: true });

  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    for (const sign of SIGNS) removeEventListener(sign, soon, { capture: true });
    shown.forEach(drop);
    shown.clear();
    panel.remove();
    onClose();
  };

  panel.querySelector<HTMLElement>("[data-do=close]")!.onclick = close;
  panel.querySelector<HTMLElement>("[data-do=now]")!.onclick = () => shown.forEach((s) => s.blinker?.blinkNow());
  panel.querySelector("select")!.onchange = (e) => {
    rate = Number((e.target as HTMLSelectElement).value);
    shown.forEach((s) => s.blinker?.setRate(rate));
  };
  panel.querySelector<HTMLInputElement>("input[type=range]")!.oninput = (e) => {
    const v = Number((e.target as HTMLInputElement).value);
    hold = v ? v / 100 : null;
    holdNote.textContent = hold === null ? "off" : `${v}%`;
    shown.forEach((s) => s.blinker?.setHold(hold));
  };
  panel.querySelector<HTMLInputElement>("input[type=checkbox]")!.onchange = (e) => {
    outlines = (e.target as HTMLInputElement).checked;
    shown.forEach((s, img) => outline(img, s));
  };

  scan();
  return close;
}
