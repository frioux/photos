import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import type { PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON } from "@simplewebauthn/browser";
import { useEffect, useState } from "preact/hooks";
import type { InviteInfo, MeResponse } from "../shared/types";
import { api, errorMessage } from "./api";
import { useAction } from "./hooks";
import { navigate, returnPath, signInUrl } from "./router";
import { needsBootstrap, signedIn } from "./session";

export function Login({ search }: { search: string }) {
  const { busy, error, run } = useAction(async () => {
    const { challengeId, options } = await api<{
      challengeId: string;
      options: PublicKeyCredentialRequestOptionsJSON;
    }>("POST", "/api/auth/login/options", {});
    const response = await startAuthentication({ optionsJSON: options });
    const { user } = await api<MeResponse>("POST", "/api/auth/login/verify", { challengeId, response });
    signedIn(user, returnPath(search));
  });
  return (
    <main class="auth">
      <h1>Photos</h1>
      <button class="btn primary big" disabled={busy} onClick={run}>
        Sign in with passkey
      </button>
      {error && <p class="error">{error}</p>}
    </main>
  );
}

// First-run registration (the first user becomes the owner), or accepting an invite link.
export function Register({ search }: { search: string }) {
  const inviteToken = new URLSearchParams(search).get("invite") ?? undefined;
  const [name, setName] = useState("");
  // undefined while loading; null when there is nothing to register for.
  const [invite, setInvite] = useState<InviteInfo | null | undefined>(inviteToken ? undefined : null);
  const [firstRun, setFirstRun] = useState(false);
  const [loadError, setLoadError] = useState("");

  useEffect(() => {
    if (inviteToken) {
      api<InviteInfo>("GET", `/api/auth/invite?token=${encodeURIComponent(inviteToken)}`)
        .then(setInvite)
        .catch((e) => {
          setInvite(null);
          setLoadError(errorMessage(e));
        });
    } else {
      void needsBootstrap().then((b) => (b ? setFirstRun(true) : navigate(signInUrl("/login", returnPath(search)), true)));
    }
  }, [inviteToken, search]);

  const { busy, error, run } = useAction(async () => {
    const trimmed = invite?.name ?? name.trim();
    if (!trimmed) throw new Error("Enter your name first.");
    const { challengeId, options } = await api<{
      challengeId: string;
      options: PublicKeyCredentialCreationOptionsJSON;
    }>("POST", "/api/auth/register/options", { name: trimmed, inviteToken });
    const response = await startRegistration({ optionsJSON: options });
    const { user } = await api<MeResponse>("POST", "/api/auth/register/verify", { challengeId, response });
    signedIn(user, returnPath(search));
  });

  if (inviteToken && invite === undefined) return <div class="center">Loading...</div>;
  if (inviteToken && invite === null) {
    return (
      <main class="auth">
        <h1>Invite</h1>
        <p class="error">{loadError || "This invite link is not valid."}</p>
        <a class="btn" href="/login">
          Sign in
        </a>
      </main>
    );
  }
  if (!inviteToken && !firstRun) return <div class="center">Loading...</div>;
  return (
    <main class="auth">
      <h1>{invite?.name ? `Welcome back, ${invite.name}` : invite ? "Join Photos" : "Set up Photos"}</h1>
      <p class="muted">
        {invite?.name
          ? "Add a passkey to your account."
          : invite
            ? `You are joining as ${invite.role === "owner" ? "an" : "a"} ${invite.role}.`
            : "You are the first user, so you will be the owner."}
      </p>
      {!invite?.name && (
        <input
          class="input"
          placeholder="Your name"
          autocomplete="name"
          value={name}
          onInput={(e) => setName(e.currentTarget.value)}
        />
      )}
      <button class="btn primary big" disabled={busy} onClick={run}>
        Create passkey
      </button>
      {error && <p class="error">{error}</p>}
    </main>
  );
}
