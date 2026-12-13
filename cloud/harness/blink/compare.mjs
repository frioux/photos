// node harness/blink/compare.mjs A.json B.json: where two browsers' reports (samples/report-*.json) disagree.
import { readFileSync } from "node:fs";

const [a, b] = process.argv.slice(2).map((p) => JSON.parse(readFileSync(p, "utf8")));
const blink = (r) => r.faces.flatMap((p) => p.faces).filter((f) => !f.skip).length;
console.log(`A: ${blink(a)} faces blink, ${Math.round(a.meshTime)} ms, dpr ${a.dpr}\nB: ${blink(b)} faces blink, ${Math.round(b.meshTime)} ms, dpr ${b.dpr}`);
let differ = 0;
const drift = {};
for (const [i, photo] of a.faces.entries()) {
  for (const [n, fa] of photo.faces.entries()) {
    const fb = b.faces[i].faces[n];
    for (const k of Object.keys(fa.metrics)) if (k in fb.metrics) (drift[k] ??= []).push(Math.abs(fa.metrics[k] - fb.metrics[k]));
    if (fa.skip === fb.skip) continue;
    differ++;
    const m = (f) => Object.entries(f.metrics).map(([k, v]) => `${k} ${v.toFixed(2)}`).join(" ");
    console.log(`${photo.file} face ${n}\n  A: ${fa.skip ?? "blinks"} [${m(fa)}]\n  B: ${fb.skip ?? "blinks"} [${m(fb)}]`);
  }
}
console.log(`${differ} faces differ. Median difference per measure:`);
for (const [k, v] of Object.entries(drift)) console.log(`  ${k} ${v.sort((x, y) => x - y)[v.length >> 1].toFixed(3)}`);
