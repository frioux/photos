import type { Env } from "./http";

// When this bundle was built (milliseconds since the epoch, as text), baked in by Vite's `define` (vite.config.ts;
// a fixed value in vitest.config.ts). It orders builds: a larger one is newer.
declare const __BUILD_ID__: string;
export const BUILD_ID = __BUILD_ID__;

// A Durable Object that is told of a newer build than its own must restart to run it. An equal, older or unreadable
// one never does, so a lagging Worker isolate cannot make a fresh object abort, and an object aborts at most once
// per build it is told about (the instance that replaces it is compiled from the newer code).
export function isNewerBuild(caller: string, own: string): boolean {
  const a = Number(caller);
  const b = Number(own);
  return Number.isFinite(a) && Number.isFinite(b) && a > b;
}

// What the Library and Directory do with `checkBuild(caller)`: `abort` is `ctx.abort`.
export function checkBuild(caller: string, abort: (reason: string) => void): void {
  if (isNewerBuild(caller, BUILD_ID)) abort(`build ${BUILD_ID} replaced by ${caller}`);
}

// Once per isolate per object, so no request pays for it and a busy Worker adds two calls in total, not two per
// request. Fire and forget: the call is kept alive with waitUntil, and a failure is forgotten (the next isolate asks
// again). The first request through a new isolate may meet the old object as it resets; later ones get the new one.
const told = new Set<string>();
export function tellObjects(env: Env, ctx?: ExecutionContext): Promise<unknown> {
  const calls: Promise<unknown>[] = [];
  const tell = (name: string, ask: () => Promise<void>) => {
    if (told.has(name)) return;
    told.add(name);
    calls.push(ask().catch(() => void told.delete(name)));
  };
  tell("library", () => env.LIBRARY.get(env.LIBRARY.idFromName("library")).checkBuild(BUILD_ID));
  tell("directory", () => env.DIRECTORY.get(env.DIRECTORY.idFromName("directory")).checkBuild(BUILD_ID));
  const all = Promise.all(calls);
  ctx?.waitUntil(all);
  return all;
}
