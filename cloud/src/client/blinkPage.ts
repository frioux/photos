// Sets the photos on screen blinking: asks the library where their faces are, finds the eyes in each (blink.ts) and
// gives each photo a Blinker. Returns what stops it all. The debug panel (blinkDebug.ts) reads the photos the same way.

import type { FaceBoxes } from "../shared/types";
import { api } from "./api";
import { Blinker, eyeFinder, type EyeFinder, type Found } from "./blink";

const MODEL_PATH = "/blink/face_landmarker.task";

const MOST = 300; // photos asked about at once (the API's limit); a screen shows far fewer

let finder: Promise<EyeFinder> | null = null;
// What was found in each image already read, by its address: the next idle spell starts at once.
const seen = new Map<string, Found[]>();

// The photos (img[data-photo]) that are loaded and at least partly in the window; with the lightbox open, only its own.
export function onScreen(): HTMLImageElement[] {
  const within = (document.querySelector(".lightbox") ?? document) as Document;
  return [...within.querySelectorAll<HTMLImageElement>("img[data-photo]")].filter((img) => {
    if (!img.complete || !img.naturalWidth) return false;
    const r = img.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
  });
}

// Reads these photos one by one and hands `each` what was found in every one (nothing, for a photo with no faces),
// until `stopped` says to give up. The mesh is loaded only when the first face needs it.
export async function readEyes(imgs: HTMLImageElement[], each: (img: HTMLImageElement, found: Found[]) => void, stopped: () => boolean): Promise<void> {
  imgs = imgs.slice(0, MOST);
  if (!imgs.length) return;
  const boxes = await api<FaceBoxes>("GET", `/api/faces/boxes?photos=${[...new Set(imgs.map((i) => i.dataset.photo))].join(",")}`);
  for (const img of imgs) {
    if (stopped()) return;
    if (!img.isConnected) continue;
    const faces = boxes[img.dataset.photo!];
    let found = faces ? seen.get(img.currentSrc) : [];
    if (!found) {
      finder ??= eyeFinder(MODEL_PATH);
      finder.catch(() => (finder = null));
      const find = await finder;
      if (stopped()) return;
      found = find(img, faces);
      if (seen.size > 5000) seen.clear();
      seen.set(img.currentSrc, found);
      await new Promise((done) => setTimeout(done)); // reading a face takes tens of milliseconds: let the page breathe
      if (stopped()) return;
    }
    each(img, found);
  }
}

export function blinkPage(): () => void {
  let stopped = false;
  const blinkers: Blinker[] = [];
  const each = (img: HTMLImageElement, found: Found[]) => {
    if (found.some((f) => f.eyes.length)) blinkers.push(new Blinker(img, found));
  };
  readEyes(onScreen(), each, () => stopped).catch(() => {}); // no faces, no mesh, signed out: the photos simply stay still

  return () => {
    stopped = true;
    for (const b of blinkers) b.destroy();
    blinkers.length = 0;
  };
}
