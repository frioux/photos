import type { ComponentChildren } from "preact";
import { useEffect, useRef } from "preact/hooks";

// What drops down under a row: a tap outside it, or Esc, closes it. Never modal — the page behind it stays usable,
// and there is no Done button.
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
  return (
    <div class="panel" ref={ref}>
      {children}
    </div>
  );
}
