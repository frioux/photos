// When nobody has touched the page for three minutes, the people in the photos on screen start to blink, now and
// then, as people do. The first touch, key, scroll or pointer move stops it, and the wait starts over. Nothing of
// it (the face mesh is some 19 MB) is fetched before the first time the wait runs out.

const WAIT = 3 * 60_000;
const SIGNS = ["pointermove", "pointerdown", "keydown", "wheel", "scroll", "touchstart", "resize"];

export function blinkWhenIdle(wait = WAIT): void {
  const saving = (navigator as { connection?: { saveData?: boolean } }).connection?.saveData;
  if (saving || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  let timer = 0;
  let turn = 0; // counts the waits, so a module that arrives after a touch does nothing
  let stop: (() => void) | null = null;
  const active = () => {
    clearTimeout(timer);
    turn++;
    stop?.();
    stop = null;
    if (document.hidden) return;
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
}
