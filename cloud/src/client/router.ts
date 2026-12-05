import { createStore, useStore } from "./store";

const loc = createStore({ path: location.pathname, search: location.search });

addEventListener("popstate", () => loc.set({ path: location.pathname, search: location.search }));

export function navigate(to: string, replace = false): void {
  history[replace ? "replaceState" : "pushState"](null, "", to);
  const u = new URL(to, location.origin);
  loc.set({ path: u.pathname, search: u.search });
}

export function useLocation() {
  return useStore(loc);
}

// An onClick for an <a href> that navigates without a page load.
export const go = (to: string) => (e: Event) => {
  e.preventDefault();
  navigate(to);
};
