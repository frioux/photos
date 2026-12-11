import { startRegistration } from "@simplewebauthn/browser";
import type { PublicKeyCredentialCreationOptionsJSON } from "@simplewebauthn/browser";
import { useEffect, useState } from "preact/hooks";
import type { Passkey, Status, User } from "../shared/types";
import { api, errorMessage } from "./api";
import { Admin } from "./Admin";
import { date } from "./format";
import { useAction } from "./hooks";
import { go } from "./router";
import { signOut } from "./session";

function Passkeys() {
  const [passkeys, setPasskeys] = useState<Passkey[] | null>(null);
  const [label, setLabel] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    api<{ passkeys: Passkey[] }>("GET", "/api/passkeys")
      .then((r) => setPasskeys(r.passkeys))
      .catch((e) => setError(errorMessage(e)));
  }, []);

  const add = useAction(async () => {
    const { challengeId, options } = await api<{
      challengeId: string;
      options: PublicKeyCredentialCreationOptionsJSON;
    }>("POST", "/api/passkeys/options", { label });
    const response = await startRegistration({ optionsJSON: options });
    setPasskeys((await api<{ passkeys: Passkey[] }>("POST", "/api/passkeys/verify", { challengeId, response })).passkeys);
    setLabel("");
  });

  const remove = async (p: Passkey) => {
    if (!confirm(`Remove ${p.label ?? "this passkey"}?`)) return;
    setError("");
    try {
      setPasskeys((await api<{ passkeys: Passkey[] }>("DELETE", `/api/passkeys/${encodeURIComponent(p.id)}`)).passkeys);
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  return (
    <section class="card stack">
      <h2>Passkeys</h2>
      <p class="muted">Add one on each of your devices, so losing one does not lock you out.</p>
      <ul class="list">
        {(passkeys ?? []).map((p) => (
          <li key={p.id} class="item">
            <div class="grow">
              <div>{p.label ?? "Passkey"}</div>
              <div class="muted">
                Added {date(p.createdAt)}
                {p.lastUsedAt !== null && `, used ${date(p.lastUsedAt)}`}
              </div>
            </div>
            <button class="btn small danger" onClick={() => void remove(p)}>
              Remove
            </button>
          </li>
        ))}
      </ul>
      <input class="input" placeholder="Name for this device (optional)" value={label} onInput={(e) => setLabel(e.currentTarget.value)} />
      <button class="btn" disabled={add.busy} onClick={add.run}>
        Add a passkey
      </button>
      {(error || add.error) && <p class="error">{error || add.error}</p>}
    </section>
  );
}

const DROPBOX_MESSAGES: Record<string, string> = {
  linked: "Dropbox is linked. The first crawl has started; watch it on the status screen.",
  denied: "Dropbox was not linked: access was not granted.",
  failed: "Dropbox was not linked: the link attempt failed or expired. Try again.",
};

function Dropbox({ search }: { search: string }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [prefixes, setPrefixes] = useState<string[] | null>(null);
  const [prefix, setPrefix] = useState("");
  const [error, setError] = useState("");
  const result = new URLSearchParams(search).get("dropbox");

  useEffect(() => {
    api<Status>("GET", "/api/status").then(setStatus).catch((e) => setError(errorMessage(e)));
    api<{ prefixes: string[] }>("GET", "/api/exclude-prefixes").then((r) => setPrefixes(r.prefixes)).catch((e) => setError(errorMessage(e)));
  }, []);

  const save = async (next: string[]) => {
    setError("");
    try {
      setPrefixes((await api<{ prefixes: string[] }>("PUT", "/api/exclude-prefixes", { prefixes: next })).prefixes);
      setPrefix("");
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  return (
    <section class="card stack">
      <h2>Dropbox</h2>
      {result && <p class={result === "linked" ? "muted" : "error"}>{DROPBOX_MESSAGES[result] ?? ""}</p>}
      <p class="muted">{status?.linked ? "Linked." : "Not linked."}</p>
      <a class="btn" href="/api/dropbox/connect">
        {status?.linked ? "Link Dropbox again" : "Link Dropbox"}
      </a>
      <h3>Folders not indexed</h3>
      <p class="muted">Photos under these folders are left out of the index (screenshots, scans).</p>
      <ul class="list">
        {(prefixes ?? []).map((p) => (
          <li key={p} class="item">
            <div class="grow">{p}</div>
            <button class="btn small danger" onClick={() => void save((prefixes ?? []).filter((x) => x !== p))}>
              Remove
            </button>
          </li>
        ))}
      </ul>
      <input class="input" placeholder="/Screenshots" autocapitalize="off" value={prefix} onInput={(e) => setPrefix(e.currentTarget.value)} />
      <button class="btn" disabled={!prefix.trim()} onClick={() => void save([...(prefixes ?? []), prefix])}>
        Exclude this folder
      </button>
      {error && <p class="error">{error}</p>}
    </section>
  );
}

export function Account({ user, search }: { user: User; search: string }) {
  return (
    <div class="screen">
      <header class="bar">
        <a class="btn small" href="/" onClick={go("/")}>
          Back
        </a>
        <h1>{user.name}</h1>
        <span class="muted">{user.role}</span>
      </header>
      <div class="scroll pad stack">
        <Passkeys />
        <a class="btn" href="/tv" onClick={go("/tv")}>
          TVs
        </a>
        {user.role === "owner" && <Dropbox search={search} />}
        {user.role === "owner" && <Admin me={user} />}
        <button class="btn danger" onClick={() => void signOut()}>
          Sign out
        </button>
      </div>
    </div>
  );
}
