import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Directory } from "../src/worker/directory";
import { sha256Hex } from "../src/worker/http";
import { call, cred, directoryStub, newInvite, reset, signIn } from "./helpers";

beforeEach(reset);

const inDirectory = <R>(fn: (dir: Directory, sql: SqlStorage) => R | Promise<R>) =>
  runInDurableObject(directoryStub(), (dir: Directory, state) => fn(dir, state.storage.sql));

describe("registration", () => {
  it("is open while there are no users, and the first user is the owner", async () => {
    expect(await (await call("GET", "/api/auth/status")).json()).toEqual({ needsBootstrap: true });
    expect((await call("POST", "/api/auth/register/options", { name: "First" })).status).toBe(200);
    const user = await inDirectory((dir) => dir.registerUser("First", cred("c1"), null));
    expect(user.role).toBe("owner");
    expect(await (await call("GET", "/api/auth/status")).json()).toEqual({ needsBootstrap: false });
  });

  it("then needs a valid invite, and gives the new user the invite's role", async () => {
    await signIn("Owner", "owner");
    expect((await call("POST", "/api/auth/register/options", { name: "Intruder" })).status).toBe(403);
    expect((await call("POST", "/api/auth/register/options", { name: "Intruder", inviteToken: "nonsense" })).status).toBe(403);
    await expect(inDirectory((dir) => dir.registerUser("Intruder", cred("c2"), null))).rejects.toThrow("registration closed");

    const token = await newInvite("viewer");
    expect(await (await call("GET", `/api/auth/invite?token=${token}`)).json()).toEqual({ role: "viewer", name: null });
    expect((await call("POST", "/api/auth/register/options", { name: "Kid", inviteToken: token })).status).toBe(200);
    const user = await inDirectory(async (dir) => dir.registerUser("Kid", cred("c3"), await sha256Hex(token)));
    expect(user).toMatchObject({ name: "Kid", role: "viewer" });
  });

  it("refuses a name that is taken", async () => {
    await signIn("Owner", "owner");
    const token = await newInvite("editor");
    expect((await call("POST", "/api/auth/register/options", { name: "owner", inviteToken: token })).status).toBe(409);
  });

  it("makes an invite single use", async () => {
    await signIn("Owner", "owner");
    const token = await newInvite("editor");
    const hash = await sha256Hex(token);
    await inDirectory((dir) => dir.registerUser("One", cred("c4"), hash));
    await expect(inDirectory((dir) => dir.registerUser("Two", cred("c5"), hash))).rejects.toThrow("invalid invite");
    expect((await call("GET", `/api/auth/invite?token=${token}`)).status).toBe(404);
    expect((await call("POST", "/api/auth/register/options", { name: "Two", inviteToken: token })).status).toBe(403);
  });

  it("refuses an expired invite", async () => {
    await signIn("Owner", "owner");
    const token = await newInvite("editor");
    await inDirectory((_d, sql) => sql.exec("UPDATE invites SET expires_at = ?", Date.now() - 1));
    expect((await call("GET", `/api/auth/invite?token=${token}`)).status).toBe(404);
    await expect(inDirectory(async (dir) => dir.registerUser("Late", cred("c6"), await sha256Hex(token)))).rejects.toThrow("invalid invite");
  });

  it("gives an invite a seven day life and stores only its hash", async () => {
    const owner = await signIn("Owner", "owner");
    const res = await call("POST", "/api/invites", { role: "editor" }, owner.cookie);
    const { url } = (await res.json()) as { url: string };
    const token = new URL(url).searchParams.get("invite")!;
    const rows = await inDirectory((_d, sql) => sql.exec("SELECT * FROM invites").toArray());
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(token);
    expect(rows[0].token_hash).toBe(await sha256Hex(token));
    const days = ((rows[0].expires_at as number) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(6.99);
    expect(days).toBeLessThanOrEqual(7);
  });

  it("lets a recovery invite add a passkey to an existing user, keeping their role", async () => {
    const owner = await signIn("Owner", "owner");
    const editor = await signIn("Ed", "editor");
    const res = await call("POST", "/api/invites", { userId: editor.id }, owner.cookie);
    const token = new URL(((await res.json()) as { url: string }).url).searchParams.get("invite")!;
    expect(await (await call("GET", `/api/auth/invite?token=${token}`)).json()).toEqual({ role: "editor", name: "Ed" });
    const user = await inDirectory(async (dir) => dir.registerUser("Ed", cred("new-device"), await sha256Hex(token)));
    expect(user).toMatchObject({ id: editor.id, role: "editor" });
    expect(await inDirectory((dir) => dir.credentialIds(editor.id))).toHaveLength(2);
  });
});

describe("roles", () => {
  it("refuses everything without a session", async () => {
    for (const [method, path] of [
      ["GET", "/api/me"], ["GET", "/api/status"], ["GET", "/api/photos"], ["GET", "/api/users"], ["GET", "/api/invites"],
      ["POST", "/api/invites"], ["GET", "/api/passkeys"], ["GET", "/api/exclude-prefixes"], ["PUT", "/api/exclude-prefixes"],
      ["GET", "/api/search-excludes"], ["PUT", "/api/search-excludes"],
      ["GET", "/api/dropbox/connect"], ["GET", "/api/dropbox/callback"], ["DELETE", "/api/users/x"],
    ]) {
      expect((await call(method, path, method === "GET" ? undefined : {})).status, `${method} ${path}`).toBe(401);
    }
    expect((await call("GET", "/api/me", undefined, "session=nonsense")).status).toBe(401);
  });

  it("lets every role read the library, and only the owner manage it", async () => {
    const owner = await signIn("Owner", "owner");
    const editor = await signIn("Ed", "editor");
    const viewer = await signIn("Vi", "viewer");
    for (const who of [owner, editor, viewer]) {
      expect((await call("GET", "/api/me", undefined, who.cookie)).status).toBe(200);
      expect((await call("GET", "/api/status", undefined, who.cookie)).status).toBe(200);
      expect((await call("GET", "/api/photos", undefined, who.cookie)).status).toBe(200);
    }
    for (const who of [editor, viewer]) {
      expect((await call("GET", "/api/users", undefined, who.cookie)).status).toBe(403);
      expect((await call("GET", "/api/invites", undefined, who.cookie)).status).toBe(403);
      expect((await call("POST", "/api/invites", { role: "viewer" }, who.cookie)).status).toBe(403);
      expect((await call("DELETE", `/api/users/${owner.id}`, undefined, who.cookie)).status).toBe(403);
      expect((await call("PUT", "/api/exclude-prefixes", { prefixes: [] }, who.cookie)).status).toBe(403);
      expect((await call("GET", "/api/dropbox/connect", undefined, who.cookie)).status).toBe(403);
    }
    expect((await call("GET", "/api/users", undefined, owner.cookie)).status).toBe(200);
    expect(((await (await call("GET", "/api/users", undefined, owner.cookie)).json()) as { users: unknown[] }).users).toHaveLength(3);
  });

  it("lets the owner list and remove users, but not themselves", async () => {
    const owner = await signIn("Owner", "owner");
    const viewer = await signIn("Vi", "viewer");
    expect((await call("DELETE", `/api/users/${owner.id}`, undefined, owner.cookie)).status).toBe(400);
    expect((await call("DELETE", `/api/users/${viewer.id}`, undefined, owner.cookie)).status).toBe(200);
    expect((await call("GET", "/api/me", undefined, viewer.cookie)).status).toBe(401);
    expect((await call("DELETE", `/api/users/${viewer.id}`, undefined, owner.cookie)).status).toBe(404);
  });

  it("validates an invite's role", async () => {
    const owner = await signIn("Owner", "owner");
    expect((await call("POST", "/api/invites", { role: "admin" }, owner.cookie)).status).toBe(400);
    expect((await call("POST", "/api/invites", {}, owner.cookie)).status).toBe(400);
    expect((await call("POST", "/api/invites", { role: "owner" }, owner.cookie)).status).toBe(200);
  });

  it("refuses a cross-origin or originless write", async () => {
    const owner = await signIn("Owner", "owner");
    expect((await call("POST", "/api/invites", { role: "viewer" }, owner.cookie, "https://evil.example")).status).toBe(403);
    expect((await call("POST", "/api/invites", { role: "viewer" }, owner.cookie, null)).status).toBe(403);
    expect((await call("POST", "/api/auth/logout", undefined, owner.cookie, "https://evil.example")).status).toBe(403);
  });

  it("ends a session at logout", async () => {
    const owner = await signIn("Owner", "owner");
    expect((await call("POST", "/api/auth/logout", undefined, owner.cookie)).status).toBe(200);
    expect((await call("GET", "/api/me", undefined, owner.cookie)).status).toBe(401);
  });

  it("slides a session's expiry and ends it when it lapses", async () => {
    const owner = await signIn("Owner", "owner");
    await inDirectory((_d, sql) => sql.exec("UPDATE sessions SET expires_at = ?", Date.now() + 86_400_000));
    expect((await call("GET", "/api/me", undefined, owner.cookie)).status).toBe(200);
    const [row] = await inDirectory((_d, sql) => sql.exec("SELECT expires_at FROM sessions").toArray());
    expect((row.expires_at as number) - Date.now()).toBeGreaterThan(29 * 86_400_000);
    await inDirectory((_d, sql) => sql.exec("UPDATE sessions SET expires_at = ?", Date.now() - 1));
    expect((await call("GET", "/api/me", undefined, owner.cookie)).status).toBe(401);
  });
});

describe("passkeys", () => {
  it("lists and removes a user's own, keeping at least one", async () => {
    const me = await signIn("Me", "viewer");
    const other = await signIn("Other", "viewer");
    await inDirectory((dir) => dir.addCredential(me.id, cred("second"), "Phone"));
    const list = async () => ((await (await call("GET", "/api/passkeys", undefined, me.cookie)).json()) as { passkeys: { id: string }[] }).passkeys;
    expect(await list()).toHaveLength(2);
    expect((await call("DELETE", "/api/passkeys/cred-Other", undefined, me.cookie)).status).toBe(404);
    expect((await call("DELETE", "/api/passkeys/second", undefined, me.cookie)).status).toBe(200);
    expect((await call("DELETE", "/api/passkeys/cred-Me", undefined, me.cookie)).status).toBe(400);
    expect(await list()).toHaveLength(1);
    expect(await inDirectory((dir) => dir.credentialIds(other.id))).toHaveLength(1);
  });

  it("starts adding a passkey only for a signed-in user", async () => {
    const me = await signIn("Me", "viewer");
    expect((await call("POST", "/api/passkeys/options", {})).status).toBe(401);
    const res = await call("POST", "/api/passkeys/options", { label: "Laptop" }, me.cookie);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { challengeId: string }).challengeId).toBeTruthy();
  });
});

describe("indexes", () => {
  it("keeps the expiry of challenges and sessions indexed", async () => {
    const names = (await inDirectory((_d, sql) => sql.exec("SELECT name FROM sqlite_master WHERE type = 'index'").toArray())).map((r) => r.name);
    expect(names).toEqual(expect.arrayContaining(["challenges_expiry", "sessions_expiry"]));
  });
});

describe("removing a user", () => {
  it("also removes their passkeys and the unused invites they made or were given", async () => {
    const owner = await signIn("Owner", "owner");
    const kid = await signIn("Kid", "viewer");
    const bystander = await signIn("Other", "viewer");
    const byKid = await sha256Hex("by-kid");
    const forKid = await sha256Hex("for-kid");
    const unrelated = await sha256Hex("unrelated");
    await inDirectory((dir) => {
      dir.createInvite(kid.id, "viewer", byKid, null);
      dir.createInvite(owner.id, "viewer", forKid, kid.id);
      dir.createInvite(owner.id, "viewer", unrelated, null);
    });
    const credentials = (id: string) => inDirectory((_d, sql) => sql.exec("SELECT id FROM credentials WHERE user_id = ?", id).toArray());
    expect(await credentials(kid.id)).toHaveLength(1);

    expect((await call("DELETE", `/api/users/${kid.id}`, undefined, owner.cookie)).status).toBe(200);

    expect(await credentials(kid.id)).toEqual([]);
    expect(await credentials(bystander.id)).toHaveLength(1);
    const hashes = (await inDirectory((_d, sql) => sql.exec("SELECT token_hash FROM invites").toArray())).map((r) => r.token_hash);
    expect(hashes).toEqual([unrelated]);
    for (const token of ["by-kid", "for-kid"]) expect((await call("GET", `/api/auth/invite?token=${token}`)).status, token).toBe(404);
    expect((await call("GET", "/api/auth/invite?token=unrelated")).status).toBe(200);
  });
});
