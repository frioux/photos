import type { AuthStatusResponse, MeResponse, User } from "../shared/types";
import { ApiError, api, setUnauthorizedHandler } from "./api";
import { navigate } from "./router";
import { createStore } from "./store";

interface Session {
  user: User | null;
  ready: boolean;
  error: string;
}

export const session = createStore<Session>({ user: null, ready: false, error: "" });

setUnauthorizedHandler(() => {
  session.set({ user: null, ready: true, error: "" });
  navigate("/login", true);
});

export async function loadSession(): Promise<void> {
  try {
    const { user } = await api<MeResponse>("GET", "/api/me");
    session.set({ user, ready: true, error: "" });
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) session.set({ user: null, ready: true, error: "" });
    else session.set({ user: null, ready: true, error: e instanceof Error ? e.message : String(e) });
  }
}

export async function needsBootstrap(): Promise<boolean> {
  try {
    return (await api<AuthStatusResponse>("GET", "/api/auth/status")).needsBootstrap;
  } catch {
    return false;
  }
}

export function signedIn(user: User): void {
  session.set({ user, ready: true, error: "" });
  navigate("/", true);
}

export async function signOut(): Promise<void> {
  try {
    await api("POST", "/api/auth/logout");
  } catch {
    // clear locally regardless
  }
  session.set({ user: null, ready: true, error: "" });
  navigate("/login", true);
}
