// The samples as the app's grid shows photos, run by the app's own idle watcher (src/client/blinkIdle.ts) with a
// shorter wait: /app.html?wait=5 (seconds; the app waits 180).
import { blinkWhenIdle } from "../../src/client/blinkIdle.ts";

const wait = Number(new URLSearchParams(location.search).get("wait") ?? 5);
document.getElementById("wait")!.textContent = String(wait);
const samples: { file: string }[] = await (await fetch("/samples/manifest.json")).json();
const grid = document.getElementById("grid")!;
for (const [i, sample] of samples.entries()) {
  const tile = document.createElement("div");
  tile.className = "tile";
  const img = new Image();
  img.src = `/samples/${sample.file}`;
  img.dataset.photo = String(i + 1);
  tile.appendChild(img);
  grid.appendChild(tile);
}
blinkWhenIdle(wait * 1000);
// How many faces have canvases over their eyes just now.
setInterval(() => (document.getElementById("state")!.textContent = `${grid.querySelectorAll("canvas").length / 2} faces set to blink.`), 500);
