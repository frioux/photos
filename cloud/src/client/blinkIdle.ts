// When nobody has touched the page for three minutes, the people in the photos on screen start to blink, now and
// then, as people do. The first touch, key, scroll or pointer move stops it, and the wait starts over. Nothing of
// it (the face mesh is some 19 MB) is fetched before the first time the wait runs out.
//
// Typing "xyzzy" anywhere opens a debug panel (blinkDebug.ts) that loads it all at once and shows what was found;
// typing it again closes the panel. While it is open the panel does the blinking and the wait is off.

const WAIT = 3 * 60_000;
const SIGNS = ["pointermove", "pointerdown", "keydown", "wheel", "scroll", "touchstart", "resize"];

export function blinkWhenIdle(wait = WAIT): void {
  const saving = (navigator as { connection?: { saveData?: boolean } }).connection?.saveData;
  const never = saving || matchMedia("(prefers-reduced-motion: reduce)").matches;
  let timer = 0;
  let turn = 0; // counts the waits, so a module that arrives after a touch does nothing
  let stop: (() => void) | null = null;
  let debugging = false;
  let closeDebug: (() => void) | null = null;
  const active = () => {
    clearTimeout(timer);
    turn++;
    stop?.();
    stop = null;
    if (never || debugging || document.hidden) return;
    const mine = turn;
    timer = window.setTimeout(async () => {
      try {
        const { blinkPage } = await import("./blinkPage");
        if (mine === turn) stop = blinkPage();
      } catch {
        // offline, or a new build took the old module away: no blinking this time
      }
    }, wait);
  };
  for (const sign of SIGNS) addEventListener(sign, active, { passive: true, capture: true });
  document.addEventListener("visibilitychange", active);
  active();

  const toggleDebug = async () => {
    if (debugging) return void closeDebug?.();
    debugging = true;
    active();
    const closed = () => {
      debugging = false;
      closeDebug = null;
      active();
    };
    try {
      const { blinkDebug } = await import("./blinkDebug");
      closeDebug = blinkDebug(closed);
    } catch {
      closed();
    }
  };
  let typed = "";
  addEventListener(
    "keydown",
    (e) => {
      typed = e.key.length === 1 ? (typed + e.key.toLowerCase()).slice(-5) : "";
      if (typed !== "xyzzy") return;
      typed = "";
      void toggleDebug();
    },
    true,
  );
}
