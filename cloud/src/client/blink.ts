// Blinking eyes on a still photo (loaded by blinkPage.ts, only once the page has sat idle). Two halves:
//
//   eyeFinder: given a photo and the face boxes the library already has, runs MediaPipe's face mesh on a crop of
//   each face (in the browser, nothing leaves it) and returns the outline of each open eye, in the photo's pixels.
//
//   Blinker: lays one small canvas over each eye of an <img> and, now and then, stretches the skin of the upper
//   lid down over the eye and lets it back up. Between blinks the canvases are empty, so the photo is untouched.

import { FaceLandmarker } from "@mediapipe/tasks-vision";
import wasmLoaderPath from "@mediapipe/tasks-vision/vision_wasm_internal.js?url";
import wasmBinaryPath from "@mediapipe/tasks-vision/vision_wasm_internal.wasm?url";

export interface Pt {
  x: number;
  y: number;
}

// A face box as the library stores it: fractions of the photo's width and height, top-left corner and size.
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

// One eye, in the photo's natural pixels. `upper` and `lower` run from the same corner to the same corner (nine
// points each, the corners shared); `browGap` is how far above the upper lid the eyebrow starts.
export interface Eye {
  upper: Pt[];
  lower: Pt[];
  browGap: number;
}

// What was found in one face box: both eyes, or why this face is left alone.
export interface Found {
  box: Box;
  eyes: Eye[];
  skip: string | null;
  metrics: Record<string, number>;
}

// The face mesh's point numbers. "Right" is the subject's right eye, which is on the left of an upright photo.
// Each lid runs from the corner nearer the photo's left to the other one.
const EYES = [
  { upper: [33, 246, 161, 160, 159, 158, 157, 173, 133], lower: [33, 7, 163, 144, 145, 153, 154, 155, 133], brow: [46, 53, 52, 65, 55], blink: "eyeBlinkRight" },
  { upper: [362, 398, 384, 385, 386, 387, 388, 466, 263], lower: [362, 382, 381, 380, 374, 373, 390, 249, 263], brow: [285, 295, 282, 283, 276], blink: "eyeBlinkLeft" },
];
// Bare skin to compare the eyes' brightness with: forehead, between the brows, nose, cheeks, chin.
const SKIN = [151, 9, 4, 5, 195, 50, 280, 199];

const CROP = 384; // the side, in pixels, of the square each face is drawn into for the mesh
const PAD = 1.7; // that square's side, in face boxes: the mesh's own detector wants some head around the face
const MIN_OPEN = 0.17; // an eye whose opening is under this fraction of its width is closed or squinting
const MAX_BLINK_SCORE = 0.45; // the mesh's own "this eye is blinking" score
const MAX_WIDTH_RATIO = 2; // one eye this much wider than the other: a profile, where one blink would be a wink
const MIN_EYE_CONTRAST = 0.09; // an open eye has white and dark in it; a sunglass lens is one flat tone
const MIN_LID_LIGHT = 0.4; // the lid against bare skin: darker than this is a lens or deep shadow

// A point in an eye's own frame: `u` along the line between the corners, `v` across it, toward the chin.
interface Frame {
  a: Pt;
  ex: Pt;
  ey: Pt;
  width: number;
}

function frameOf(eye: { upper: Pt[] }): Frame {
  const a = eye.upper[0], b = eye.upper[eye.upper.length - 1];
  const width = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  const ex = { x: (b.x - a.x) / width, y: (b.y - a.y) / width };
  return { a, ex, ey: { x: -ex.y, y: ex.x }, width };
}

const along = (f: Frame, p: Pt) => (p.x - f.a.x) * f.ex.x + (p.y - f.a.y) * f.ex.y;
const across = (f: Frame, p: Pt) => (p.x - f.a.x) * f.ey.x + (p.y - f.a.y) * f.ey.y;

// A lid as a function v(u): straight between its points, which are put in order of u first.
function curve(f: Frame, pts: Pt[]): (u: number) => number {
  const uv = pts.map((p) => [along(f, p), across(f, p)]).sort((p, q) => p[0] - q[0]);
  return (u) => {
    if (u <= uv[0][0]) return uv[0][1];
    for (let i = 1; i < uv.length; i++) {
      if (u <= uv[i][0]) {
        const [u0, v0] = uv[i - 1], [u1, v1] = uv[i];
        return u1 - u0 < 1e-6 ? v1 : v0 + ((v1 - v0) * (u - u0)) / (u1 - u0);
      }
    }
    return uv[uv.length - 1][1];
  };
}

// The widest the eye is open, across the lids.
function opening(f: Frame, eye: { upper: Pt[]; lower: Pt[] }): number {
  const up = curve(f, eye.upper), low = curve(f, eye.lower);
  let most = 0;
  for (let i = 1; i < 16; i++) most = Math.max(most, low((f.width * i) / 16) - up((f.width * i) / 16));
  return most;
}

export type EyeFinder = (img: HTMLImageElement, boxes: Box[]) => Found[];

// Loads the mesh (about 15 MB of WebAssembly and 4 MB of model, fetched once) and returns the function that finds eyes.
export async function eyeFinder(modelPath: string): Promise<EyeFinder> {
  const mesh = await FaceLandmarker.createFromOptions(
    { wasmLoaderPath, wasmBinaryPath },
    { baseOptions: { modelAssetPath: modelPath, delegate: "CPU" }, runningMode: "IMAGE", numFaces: 1, outputFaceBlendshapes: true },
  );
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = CROP;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;

  return (img, boxes) =>
    boxes.map((box) => {
      const found: Found = { box, eyes: [], skip: null, metrics: {} };
      const nw = img.naturalWidth, nh = img.naturalHeight;
      const side = Math.max(box.w * nw, box.h * nh) * PAD;
      const left = (box.x + box.w / 2) * nw - side / 2, top = (box.y + box.h / 2) * nh - side / 2;
      ctx.fillStyle = "#000";
      ctx.fillRect(0, 0, CROP, CROP);
      // Only the part of the square that is on the photo is drawn: older Safari draws nothing at all when asked
      // for a source rectangle that reaches past the image.
      const sx = Math.max(0, left), sy = Math.max(0, top), sw = Math.min(nw, left + side) - sx, sh = Math.min(nh, top + side) - sy;
      const z = CROP / side;
      ctx.drawImage(img, sx, sy, sw, sh, (sx - left) * z, (sy - top) * z, sw * z, sh * z);
      const result = mesh.detect(canvas);
      const marks = result.faceLandmarks[0];
      if (!marks) return { ...found, skip: "the mesh found no face here" };

      const pixels = ctx.getImageData(0, 0, CROP, CROP).data;
      const light = (p: Pt) => {
        const x = Math.min(CROP - 1, Math.max(0, Math.round(p.x))), y = Math.min(CROP - 1, Math.max(0, Math.round(p.y)));
        const i = (y * CROP + x) * 4;
        return (0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2]) / 255;
      };
      const inCrop = (i: number): Pt => ({ x: marks[i].x * CROP, y: marks[i].y * CROP });
      const skin = SKIN.map((i) => light(inCrop(i))).sort((p, q) => p - q)[SKIN.length >> 1] || 1e-3;
      const scores = new Map((result.faceBlendshapes?.[0]?.categories ?? []).map((c) => [c.categoryName, c.score]));

      const widths: number[] = [];
      for (const [n, spec] of EYES.entries()) {
        const crop = { upper: spec.upper.map(inCrop), lower: spec.lower.map(inCrop) };
        const f = frameOf(crop);
        const up = curve(f, crop.upper), low = curve(f, crop.lower);
        const open = opening(f, crop);
        const browGap = Math.max(0, up(f.width / 2) - Math.max(...spec.brow.map((i) => across(f, inCrop(i)))));
        // Brightness inside the opening and on the lid above it, against bare skin.
        const inside: number[] = [], lid: number[] = [];
        for (let i = 2; i <= 8; i++) {
          const u = (f.width * i) / 10;
          const at = (v: number) => light({ x: f.a.x + f.ex.x * u + f.ey.x * v, y: f.a.y + f.ex.y * u + f.ey.y * v });
          for (const t of [0.25, 0.5, 0.75]) inside.push(at(up(u) + (low(u) - up(u)) * t));
          lid.push(at(up(u) - Math.min(browGap * 0.4, open * 0.6)));
        }
        const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;
        const m = mean(inside);
        const contrast = Math.sqrt(mean(inside.map((x) => (x - m) ** 2))) / skin;
        const lidLight = mean(lid) / skin;
        const blink = scores.get(spec.blink) ?? 0;
        Object.assign(found.metrics, { [`open${n}`]: open / f.width, [`contrast${n}`]: contrast, [`lid${n}`]: lidLight, [`blink${n}`]: blink });
        widths.push(f.width);

        if (open / f.width < MIN_OPEN || blink > MAX_BLINK_SCORE) found.skip ??= "an eye is already closed or nearly so";
        else if (contrast < MIN_EYE_CONTRAST || lidLight < MIN_LID_LIGHT) found.skip ??= "the eyes look covered (sunglasses or deep shadow)";

        const inPhoto = (p: Pt): Pt => ({ x: left + (p.x * side) / CROP, y: top + (p.y * side) / CROP });
        found.eyes.push({ upper: crop.upper.map(inPhoto), lower: crop.lower.map(inPhoto), browGap: (browGap * side) / CROP });
      }
      found.metrics.widths = Math.max(...widths) / Math.min(...widths);
      if (found.metrics.widths > MAX_WIDTH_RATIO) found.skip ??= "the face is turned too far: one eye is mostly hidden";
      // The mesh must be on the face the box is of, not a neighbour's.
      const mid = found.eyes.map((e) => e.upper[4]);
      const inBox = (p: Pt) => p.x >= box.x * nw && p.x <= (box.x + box.w) * nw && p.y >= box.y * nh && p.y <= (box.y + box.h) * nh;
      if (!mid.every(inBox)) found.skip ??= "the mesh landed outside the face box";
      if (found.skip) found.eyes = [];
      return found;
    });
}

// How a photo's natural pixels land on the element's CSS pixels, for the usual object-fit values (centred).
export function fit(img: HTMLImageElement): { scale: number; x: number; y: number } {
  const cw = img.clientWidth, ch = img.clientHeight, nw = img.naturalWidth, nh = img.naturalHeight;
  const mode = getComputedStyle(img).objectFit;
  const contain = Math.min(cw / nw, ch / nh);
  const scale = mode === "cover" ? Math.max(cw / nw, ch / nh) : mode === "none" ? 1 : mode === "scale-down" ? Math.min(1, contain) : contain;
  return { scale, x: (cw - nw * scale) / 2, y: (ch - nh * scale) / 2 };
}

const LID = 0.95; // how far down the opening the upper lid comes when fully shut
const MIN_WIDTH = 5; // an eye narrower than this many device pixels is not worth a canvas

// One eye's canvas and everything worked out ahead for it: for each pixel the lid can reach, where it sits
// between the top of the lid's skin (`top`), the open lash line (`lash`) and how far the eye is open there (`gap`).
interface Patch {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  w: number;
  h: number;
  src: Uint8ClampedArray;
  out: ImageData;
  ey: Pt;
  edge: number; // how far under the lash line its shadow reaches
  skip: number; // how much above the open lash line is not skin
  line: number; // the drawn lash line's half-thickness
  index: Int32Array;
  v: Float32Array;
  lash: Float32Array;
  top: Float32Array;
  gap: Float32Array;
  drawn: boolean;
}

interface Face {
  eyes: Eye[];
  patches: Patch[];
  perMinute: number;
  next: number; // when the next blink starts
  start: number; // when the one under way started, or 0
  shut: number; // how long the lid takes to come down, ms
  open: number; // and to go back up
  depth: number; // how far it shuts, 0 to 1
  again: boolean; // a second blink follows at once
}

export interface BlinkOptions {
  rate?: number; // blinks multiplied by this (1 is human)
}

export class Blinker {
  private faces: Face[];
  private timer = 0;
  private frame = 0;
  private hold: number | null = null;
  private rate: number;
  private watch: ResizeObserver;

  constructor(private img: HTMLImageElement, found: Found[], options: BlinkOptions = {}) {
    this.rate = options.rate ?? 1;
    const now = performance.now();
    this.faces = found
      .filter((f) => f.eyes.length)
      .map((f) => {
        // People at rest blink some 8 to 24 times a minute, each at a pace of their own.
        const perMinute = Math.min(24, Math.max(8, 15 * Math.exp(0.3 * gauss())));
        const face: Face = { eyes: f.eyes, patches: [], perMinute, next: 0, start: 0, shut: 0, open: 0, depth: 1, again: false };
        face.next = now + (Math.random() * 60000) / perMinute / this.rate;
        return face;
      });
    this.watch = new ResizeObserver(() => this.layout());
    this.watch.observe(img);
    this.layout();
    document.addEventListener("visibilitychange", this.wake);
  }

  // Holds every eye this far shut (0 open, 1 shut), or with null goes back to blinking.
  setHold(c: number | null): void {
    this.hold = c;
    if (c === null) this.faces.forEach((f) => this.paint(f, 0));
    else this.faces.forEach((f) => this.paint(f, c));
    this.plan();
  }

  setRate(rate: number): void {
    const now = performance.now();
    for (const f of this.faces) if (!f.start) f.next = now + ((f.next - now) * this.rate) / rate;
    this.rate = rate;
    this.plan();
  }

  blinkNow(): void {
    const now = performance.now();
    for (const f of this.faces) if (!f.start) f.next = now + Math.random() * 120;
    this.plan();
  }

  destroy(): void {
    clearTimeout(this.timer);
    cancelAnimationFrame(this.frame);
    this.watch.disconnect();
    document.removeEventListener("visibilitychange", this.wake);
    for (const f of this.faces) for (const p of f.patches) p.canvas.remove();
    this.faces = [];
  }

  private wake = () => this.plan();

  // Builds each eye's canvas for the size the photo is shown at now.
  private layout(): void {
    const img = this.img, host = img.parentElement;
    for (const f of this.faces) {
      for (const p of f.patches) p.canvas.remove();
      f.patches = [];
    }
    if (!host || !img.naturalWidth || !img.clientWidth) return;
    const dpr = window.devicePixelRatio || 1;
    const { scale, x, y } = fit(img);
    const k = scale * dpr; // natural pixels to device pixels
    const boxW = img.clientWidth * dpr, boxH = img.clientHeight * dpr;
    for (const face of this.faces) {
      const patches = face.eyes.map((eye) => patch(img, eye, k, x * dpr, y * dpr, boxW, boxH));
      if (patches.some((p) => !p)) continue; // both eyes or neither: half a blink is a wink
      for (const p of patches as Placed[]) {
        const c = p.patch.canvas;
        c.style.cssText = `position:absolute;pointer-events:none;left:${img.offsetLeft + img.clientLeft + p.x / dpr}px;top:${img.offsetTop + img.clientTop + p.y / dpr}px;width:${p.patch.w / dpr}px;height:${p.patch.h / dpr}px`;
        host.appendChild(c);
        face.patches.push(p.patch);
      }
      if (this.hold !== null) this.paint(face, this.hold);
    }
    this.plan();
  }

  // Sets the one timer, for the next blink due on any face.
  private plan(): void {
    clearTimeout(this.timer);
    if (this.hold !== null || document.hidden || !this.faces.length) return;
    const now = performance.now();
    const due = Math.min(...this.faces.filter((f) => !f.start).map((f) => f.next));
    if (due === Infinity) return;
    this.timer = window.setTimeout(() => {
      const t = performance.now();
      for (const f of this.faces) {
        if (f.start || f.next > t) continue;
        f.start = t;
        // Measured lids come down in 75 to 100 ms and take about twice that to go back up.
        f.shut = 70 + Math.random() * 25;
        f.open = f.shut * (1.8 + Math.random() * 0.5);
        f.depth = 0.86 + Math.random() * 0.14;
        f.again = !f.again && Math.random() < 0.07;
      }
      if (!this.frame) this.frame = requestAnimationFrame(this.step);
      this.plan();
    }, Math.max(0, due - now));
  }

  private step = (t: number) => {
    this.frame = 0;
    let busy = false;
    for (const f of this.faces) {
      if (!f.start) continue;
      const at = t - f.start;
      if (at >= f.shut + f.open || this.hold !== null) {
        if (this.hold === null) this.paint(f, 0);
        f.start = 0;
        // The gaps between blinks are skewed: mostly near the pace, now and then a long stare.
        const gap = f.again ? 180 + Math.random() * 200 : ((60000 / f.perMinute) * Math.exp(0.55 * gauss() - 0.15)) / this.rate;
        f.next = t + Math.max(f.again ? 0 : 700 / this.rate, gap);
        this.plan();
        continue;
      }
      // Down is one quick sweep with no rest at the bottom. Up starts as fast and then tails off: the eye is half
      // open again in under a third of the way, and the last of the lid drifts.
      const c = at < f.shut ? smooth(at / f.shut) : 1 - smooth(Math.pow((at - f.shut) / f.open, 0.55));
      this.paint(f, c * f.depth);
      busy = true;
    }
    if (busy) this.frame = requestAnimationFrame(this.step);
  };

  private paint(face: Face, c: number): void {
    for (const p of face.patches) draw(p, c);
  }
}

const smooth = (x: number) => x * x * (3 - 2 * x);

function gauss(): number {
  return Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random());
}

interface Placed {
  patch: Patch;
  x: number;
  y: number;
}

// One eye's patch at the shown size, or null when the eye is too small or not wholly in view. Coordinates here are
// device pixels from the photo element's corner: natural pixels times `k`, plus (`ox`, `oy`).
function patch(img: HTMLImageElement, eye: Eye, k: number, ox: number, oy: number, boxW: number, boxH: number): Placed | null {
  const place = (p: Pt): Pt => ({ x: p.x * k + ox, y: p.y * k + oy });
  const shown = { upper: eye.upper.map(place), lower: eye.lower.map(place) };
  const f = frameOf(shown);
  if (f.width < MIN_WIDTH) return null;
  const up = curve(f, shown.upper), low = curve(f, shown.lower);
  const open = opening(f, shown);
  // The skin that stretches: from the lash line up toward the brow, but not into it, and not so little that it smears.
  const band = Math.max(0.7 * open, Math.min(0.7 * eye.browGap * k, 1.5 * open));
  const edge = Math.max(1, 0.16 * open); // the strip under the lash line that its shadow falls on

  // The patch: the box around everything the lid can touch, turned as the eye is turned.
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const u of [0, f.width]) {
    for (const v of [Math.min(up(0), up(f.width / 2), up(f.width)) - open - band - 2, open + edge + 2]) {
      const px = f.a.x + f.ex.x * u + f.ey.x * v, py = f.a.y + f.ex.y * u + f.ey.y * v;
      x0 = Math.min(x0, px), y0 = Math.min(y0, py), x1 = Math.max(x1, px), y1 = Math.max(y1, py);
    }
  }
  x0 = Math.floor(x0) - 1, y0 = Math.floor(y0) - 1, x1 = Math.ceil(x1) + 1, y1 = Math.ceil(y1) + 1;
  if (x0 < 0 || y0 < 0 || x1 > boxW || y1 > boxH) return null;
  const w = x1 - x0, h = y1 - y0;

  const canvas = document.createElement("canvas");
  canvas.width = w, canvas.height = h;
  const ctx = canvas.getContext("2d")!;
  // The photo under the patch, scaled by the browser as it scales the photo itself.
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, (x0 - ox) / k, (y0 - oy) / k, w / k, h / k, 0, 0, w, h);
  const src = ctx.getImageData(0, 0, w, h).data;
  ctx.clearRect(0, 0, w, h);

  const index: number[] = [], vs: number[] = [], lash: number[] = [], top: number[] = [], gap: number[] = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = { x: x + x0 + 0.5, y: y + y0 + 0.5 };
      const u = along(f, p);
      if (u <= 0 || u >= f.width) continue;
      const l = up(u), g = low(u) - l;
      const v = across(f, p);
      if (g < 0.25 || v < l - band || v > l + LID * g + edge) continue;
      index.push(y * w + x), vs.push(v), lash.push(l), top.push(l - band), gap.push(g);
    }
  }
  return {
    x: x0,
    y: y0,
    patch: {
      canvas, ctx, w, h, src, out: new ImageData(w, h), ey: f.ey, edge, skip: 0.3 * open, line: Math.max(0.7, 0.07 * open, 0.8 * k), drawn: false,
      index: Int32Array.from(index), v: Float32Array.from(vs), lash: Float32Array.from(lash), top: Float32Array.from(top), gap: Float32Array.from(gap),
    },
  };
}

// Paints one eye `c` shut (0 to 1). The skin between the top of the lid and the lashes stretches down to where the
// lash line now is: each pixel takes its colour from higher up. The lash line itself is drawn, a soft dark line
// with a little shadow on the eye under it.
function draw(p: Patch, c: number): void {
  if (c < 0.01) {
    if (p.drawn) p.ctx.clearRect(0, 0, p.w, p.h);
    p.drawn = false;
    return;
  }
  const { w, h, src, ey, edge } = p;
  const out = p.out.data;
  out.fill(0);
  for (let n = 0; n < p.index.length; n++) {
    const travel = c * LID * p.gap[n];
    const now = p.lash[n] + travel; // where the lash line is
    const v = p.v[n];
    let d: number, alpha: number;
    if (v <= now) {
      // Skin only: the strip just above the open lash line (lashes, liner, often the top of the iris when the mesh
      // sits a little high) is left behind, more of it the further the lid has come.
      const skip = Math.min(p.skip, 0.7 * travel);
      d = ((v - p.top[n]) / (now - p.top[n])) * (travel + skip);
      alpha = Math.min(1, d / 0.6); // a pixel that has barely moved is the photo's own
    } else if (v < now + edge) {
      d = 0; // the eye itself, under the lashes' shadow
      alpha = (1 - (v - now) / edge) * Math.min(1, travel / 0.6);
    } else continue;
    if (alpha <= 0) continue;
    // The lash line, drawn: a soft dark line that comes in as the lid comes down.
    const off = (v - now) / p.line;
    const shade = 1 - 0.34 * Math.min(1, travel / (3 * p.line)) * Math.exp(-off * off);
    const i = p.index[n];
    const sx = (i % w) - d * ey.x, sy = Math.floor(i / w) - d * ey.y;
    const xi = Math.max(0, Math.min(w - 2, Math.floor(sx))), yi = Math.max(0, Math.min(h - 2, Math.floor(sy)));
    const fx = Math.max(0, Math.min(1, sx - xi)), fy = Math.max(0, Math.min(1, sy - yi));
    const a = (yi * w + xi) * 4, b = a + 4, e = a + w * 4, g = e + 4;
    const o = i * 4;
    for (let ch = 0; ch < 3; ch++) {
      out[o + ch] = (src[a + ch] * (1 - fx) + src[b + ch] * fx) * (1 - fy) + (src[e + ch] * (1 - fx) + src[g + ch] * fx) * fy;
      out[o + ch] *= shade;
    }
    out[o + 3] = alpha * 255;
  }
  p.ctx.putImageData(p.out, 0, 0);
  p.drawn = true;
}
