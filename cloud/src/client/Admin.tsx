import { useEffect, useState } from "preact/hooks";
import { ROLES, type InviteSummary, type Role, type User, type UserSummary } from "../shared/types";
import { api, errorMessage } from "./api";
import { date } from "./format";
import { useAction } from "./hooks";

function InviteLink({ url, onDone }: { url: string; onDone: () => void }) {
  const [note, setNote] = useState("");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setNote("Copied to clipboard.");
    } catch (e) {
      setNote(errorMessage(e));
    }
  };
  const share = async () => {
    try {
      if (navigator.share) await navigator.share({ title: "Photos invite", url });
      else await copy();
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "AbortError")) setNote(errorMessage(e));
    }
  };
  return (
    <div class="stack">
      <input class="input" readOnly value={url} onFocus={(e) => e.currentTarget.select()} />
      <div class="row">
        <button class="btn primary" onClick={() => void share()}>
          Share
        </button>
        <button class="btn" onClick={() => void copy()}>
          Copy
        </button>
        <button class="btn" onClick={onDone}>
          Done
        </button>
      </div>
      <p class="muted">Single use, valid for 7 days. It is shown only once.</p>
      {note && <p class="muted">{note}</p>}
    </div>
  );
}

export function Admin({ me }: { me: User }) {
  const [users, setUsers] = useState<UserSummary[]>([]);
  const [invites, setInvites] = useState<InviteSummary[]>([]);
  const [role, setRole] = useState<Role>("viewer");
  const [link, setLink] = useState("");
  const [error, setError] = useState("");

  const load = async () => {
    try {
      setUsers((await api<{ users: UserSummary[] }>("GET", "/api/users")).users);
      setInvites((await api<{ invites: InviteSummary[] }>("GET", "/api/invites")).invites);
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  useEffect(() => void load(), []);

  const act = async (fn: () => Promise<void>) => {
    setError("");
    try {
      await fn();
      await load();
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  const invite = (body: object) =>
    act(async () => setLink((await api<{ url: string }>("POST", "/api/invites", body)).url));

  const create = useAction(() => invite({ role }));

  return (
    <section class="card stack">
      <h2>People</h2>
      <ul class="list">
        {users.map((u) => (
          <li key={u.id} class="item">
            <div class="grow">
              <div>{u.name}</div>
              <div class="muted">
                {u.role}, {u.passkeys} {u.passkeys === 1 ? "passkey" : "passkeys"}
              </div>
            </div>
            <button class="btn small" title="Let them back in with a new passkey" onClick={() => void invite({ userId: u.id })}>
              Recover
            </button>
            {u.id !== me.id && (
              <button
                class="btn small danger"
                onClick={() => confirm(`Remove ${u.name}?`) && void act(() => api("DELETE", `/api/users/${encodeURIComponent(u.id)}`))}
              >
                Remove
              </button>
            )}
          </li>
        ))}
      </ul>
      <h3>Invite someone</h3>
      {link ? (
        <InviteLink url={link} onDone={() => setLink("")} />
      ) : (
        <div class="row">
          <select class="input" value={role} onChange={(e) => setRole(e.currentTarget.value as Role)}>
            {ROLES.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
          <button class="btn primary" disabled={create.busy} onClick={() => void create.run()}>
            Create link
          </button>
        </div>
      )}
      {invites.length > 0 && <h3>Open invites</h3>}
      <ul class="list">
        {invites.map((i) => (
          <li key={i.id} class="item">
            <div class="grow">
              <div>{i.forUserName ? `Recovery for ${i.forUserName}` : `New ${i.role}`}</div>
              <div class="muted">Expires {date(i.expiresAt)}</div>
            </div>
            <button class="btn small danger" onClick={() => void act(() => api("DELETE", `/api/invites/${i.id}`))}>
              Revoke
            </button>
          </li>
        ))}
      </ul>
      {error && <p class="error">{error}</p>}
    </section>
  );
}
