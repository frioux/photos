import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef } from "preact/hooks";

// What drops down under a row: a tap outside it, or Esc, closes it. Never modal — the page behind it stays usable,
// and there is no Done button. It is never taller than the room under its row (a row of many chips leaves little, and
// the page itself does not scroll), so all of it can be scrolled to.
export function Popover({ onClose, children }: { onClose: () => void; children: ComponentChildren }) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const down = (e: Event) => {
      if (!ref.current?.contains(e.target as Node)) close.current();
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && close.current();
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("keydown", key);
    };
  }, []);
  useLayoutEffect(() => {
    const view = window.visualViewport;
    const fit = () => {
      const el = ref.current;
      if (!el) return;
      const room = (view?.height ?? window.innerHeight) - el.getBoundingClientRect().top;
      el.style.maxHeight = `min(70vh, ${Math.max(120, Math.floor(room))}px)`;
    };
    fit();
    view?.addEventListener("resize", fit);
    window.addEventListener("resize", fit);
    return () => {
      view?.removeEventListener("resize", fit);
      window.removeEventListener("resize", fit);
    };
  }, []);
  return (
    <div class="panel" ref={ref}>
      {children}
    </div>
  );
}
