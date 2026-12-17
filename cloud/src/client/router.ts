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

// An onClick for an <a href> that navigates without a page load. A click that asks for a new tab or window is the browser's.
export const go = (to: string) => (e: MouseEvent) => {
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  navigate(to);
};

// Where to go after signing in: the `next` of a login or register link, only if it is a path of this site (one "/" first,
// never an absolute URL or "//host"), else "/". Login and register themselves are not returned to.
export function returnPath(search: string): string {
  const next = new URLSearchParams(search).get("next");
  if (!next || !next.startsWith("/") || next.startsWith("//") || next.includes("\\")) return "/";
  const u = new URL(next, location.origin);
  if (u.origin !== location.origin || u.pathname === "/login" || u.pathname === "/register") return "/";
  return u.pathname + u.search;
}

// The login (or register) page that returns to `to` afterwards; plain for the home page.
export const signInUrl = (page: "/login" | "/register", to: string) => (to === "/" || to === "" ? page : `${page}?next=${encodeURIComponent(to)}`);
