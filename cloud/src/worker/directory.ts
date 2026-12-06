import { DurableObject } from "cloudflare:workers";
import { checkBuild } from "./build";
import type { Env } from "./http";
import type { InviteInfo, InviteSummary, Passkey, Role, User, UserSummary } from "../shared/types";

const CHALLENGE_TTL = 5 * 60_000;
const DAY = 86_400_000;
// Sessions slide: each use pushes the expiry out again, at most once a day.
const SESSION_TTL = 30 * DAY;
const INVITE_TTL = 7 * DAY;

export interface StoredCredential {
  id: string;
  userId: string;
  publicKey: Uint8Array;
  counter: number;
  transports: string[];
}

// `register` makes a user (first run or an invite); `add` adds a passkey for the signed-in `userId`.
export interface StoredChallenge {
  challenge: string;
  kind: "register" | "add" | "login";
  userName: string | null;
  inviteHash: string | null;
  userId: string | null;
  label: string | null;
}

type Row = Record<string, SqlStorageValue>;
type NewCredential = Omit<StoredCredential, "userId">;

const toUser = (r: Row): User => ({ id: r.id as string, name: r.name as string, role: r.role as Role });

// The single instance: users, passkeys, sessions and invites. Tokens (sessions, invites) are stored as
// SHA-256 hashes; the worker hashes them before calling in.
export class Directory extends DurableObject<Env> {
  private sql = this.ctx.storage.sql;

  // See Library.checkBuild.
  checkBuild(caller: string): void {
    checkBuild(caller, (reason) => this.ctx.abort(reason));
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE,
          role TEXT NOT NULL, invited_by TEXT, created_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS credentials (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, public_key BLOB NOT NULL,
          counter INTEGER NOT NULL, transports TEXT NOT NULL, label TEXT, created_at INTEGER NOT NULL, last_used_at INTEGER);
        CREATE INDEX IF NOT EXISTS credentials_user ON credentials (user_id);
        CREATE TABLE IF NOT EXISTS challenges (id TEXT PRIMARY KEY, challenge TEXT NOT NULL, kind TEXT NOT NULL,
          user_name TEXT, invite_hash TEXT, user_id TEXT, label TEXT, expires_at INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS challenges_expiry ON challenges (expires_at);
        CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id);
        CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions (expires_at);
        CREATE TABLE IF NOT EXISTS invites (id INTEGER PRIMARY KEY AUTOINCREMENT, token_hash TEXT NOT NULL UNIQUE,
          role TEXT NOT NULL, user_id TEXT, created_by TEXT NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, used_by TEXT);
        CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      `);
      // Passkeys are bound to the rpID. Never delete auth data because of configuration; just say so.
      const prev = this.rows("SELECT value FROM meta WHERE key = 'rp_id'")[0];
      if (prev && prev.value !== env.RP_ID) {
        console.warn(`RP_ID changed from ${String(prev.value)} to ${env.RP_ID}: existing passkeys will not work`);
      }
      this.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('rp_id', ?)", env.RP_ID);
    });
  }

  private rows(query: string, ...args: SqlStorageValue[]): Row[] {
    return this.sql.exec(query, ...args).toArray() as Row[];
  }

  // ---- users ----
  userCount(): number {
    return this.rows("SELECT COUNT(*) AS n FROM users")[0].n as number;
  }

  hasUser(name: string): boolean {
    return this.rows("SELECT 1 FROM users WHERE name = ?", name).length > 0;
  }

  getUser(id: string): User | null {
    const r = this.rows("SELECT id, name, role FROM users WHERE id = ?", id)[0];
    return r ? toUser(r) : null;
  }

  listUsers(): UserSummary[] {
    return this.rows(
      `SELECT u.id, u.name, u.role, u.created_at, (SELECT COUNT(*) FROM credentials c WHERE c.user_id = u.id) AS passkeys
       FROM users u ORDER BY u.created_at ASC, u.id ASC`,
    ).map((r) => ({ ...toUser(r), createdAt: r.created_at as number, passkeys: r.passkeys as number }));
  }

  // Removes the user and everything hanging off them.
  deleteUser(id: string): void {
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM sessions WHERE user_id = ?", id);
      this.sql.exec("DELETE FROM credentials WHERE user_id = ?", id);
      this.sql.exec("DELETE FROM invites WHERE used_at IS NULL AND (user_id = ? OR created_by = ?)", id, id);
      this.sql.exec("DELETE FROM users WHERE id = ?", id);
    });
  }

  // Atomic. With an invite the invite is consumed (single use) and the user gets its role, or, for a recovery
  // invite, the existing user gets another passkey. Without one the directory must be empty and the first user
  // is the owner. Throws "invalid invite", "registration closed" or "name taken".
  registerUser(name: string, cred: NewCredential, inviteHash: string | null): User {
    return this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      let invite: Row | undefined;
      if (inviteHash) {
        invite = this.rows(
          `UPDATE invites SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at >= ?
           RETURNING id, role, user_id, created_by`,
          now, inviteHash, now,
        )[0];
        if (!invite) throw new Error("invalid invite");
      } else if (this.userCount() > 0) {
        throw new Error("registration closed");
      }
      let user: User | null;
      if (invite?.user_id) {
        user = this.getUser(invite.user_id as string);
        if (!user) throw new Error("invalid invite");
      } else {
        if (this.hasUser(name)) throw new Error("name taken");
        user = { id: crypto.randomUUID(), name, role: invite ? (invite.role as Role) : "owner" };
        this.sql.exec(
          "INSERT INTO users (id, name, role, invited_by, created_at) VALUES (?, ?, ?, ?, ?)",
          user.id, name, user.role, (invite?.created_by as string | undefined) ?? null, now,
        );
      }
      this.insertCredential(user.id, cred, null, now);
      if (invite) this.sql.exec("UPDATE invites SET used_by = ? WHERE id = ?", user.id, invite.id as number);
      return user;
    });
  }

  // ---- credentials ----
  private insertCredential(userId: string, cred: NewCredential, label: string | null, now: number): void {
    this.sql.exec(
      "INSERT INTO credentials (id, user_id, public_key, counter, transports, label, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      cred.id, userId, cred.publicKey, cred.counter, JSON.stringify(cred.transports), label, now,
    );
  }

  addCredential(userId: string, cred: NewCredential, label: string | null): void {
    this.insertCredential(userId, cred, label, Date.now());
  }

  getCredential(id: string): StoredCredential | null {
    const r = this.rows("SELECT * FROM credentials WHERE id = ?", id)[0];
    if (!r) return null;
    return {
      id: r.id as string,
      userId: r.user_id as string,
      publicKey: new Uint8Array(r.public_key as ArrayBuffer),
      counter: r.counter as number,
      transports: JSON.parse(r.transports as string),
    };
  }

  credentialIds(userId: string): string[] {
    return this.rows("SELECT id FROM credentials WHERE user_id = ?", userId).map((r) => r.id as string);
  }

  listPasskeys(userId: string): Passkey[] {
    return this.rows("SELECT id, label, created_at, last_used_at FROM credentials WHERE user_id = ? ORDER BY created_at", userId).map(
      (r) => ({
        id: r.id as string,
        label: (r.label as string | null) ?? null,
        createdAt: r.created_at as number,
        lastUsedAt: (r.last_used_at as number | null) ?? null,
      }),
    );
  }

  // A user keeps at least one passkey.
  deletePasskey(userId: string, id: string): "ok" | "not found" | "last passkey" {
    return this.ctx.storage.transactionSync(() => {
      const ids = this.credentialIds(userId);
      if (!ids.includes(id)) return "not found";
      if (ids.length < 2) return "last passkey";
      this.sql.exec("DELETE FROM credentials WHERE id = ?", id);
      return "ok";
    });
  }

  recordUse(id: string, counter: number): void {
    this.sql.exec("UPDATE credentials SET counter = ?, last_used_at = ? WHERE id = ?", counter, Date.now(), id);
  }

  // ---- challenges ----
  storeChallenge(c: StoredChallenge): string {
    const id = crypto.randomUUID();
    const now = Date.now();
    this.sql.exec("DELETE FROM challenges WHERE expires_at < ?", now);
    this.sql.exec(
      "INSERT INTO challenges (id, challenge, kind, user_name, invite_hash, user_id, label, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      id, c.challenge, c.kind, c.userName, c.inviteHash, c.userId, c.label, now + CHALLENGE_TTL,
    );
    return id;
  }

  consumeChallenge(id: string, kind: StoredChallenge["kind"]): StoredChallenge | null {
    const r = this.rows("SELECT * FROM challenges WHERE id = ?", id)[0];
    if (!r) return null;
    this.sql.exec("DELETE FROM challenges WHERE id = ?", id);
    if ((r.expires_at as number) < Date.now() || r.kind !== kind) return null;
    return {
      challenge: r.challenge as string,
      kind,
      userName: r.user_name as string | null,
      inviteHash: r.invite_hash as string | null,
      userId: r.user_id as string | null,
      label: r.label as string | null,
    };
  }

  // ---- sessions ----
  createSession(userId: string, tokenHash: string): void {
    const now = Date.now();
    this.sql.exec("DELETE FROM sessions WHERE expires_at < ?", now);
    this.sql.exec("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)", tokenHash, userId, now + SESSION_TTL);
  }

  getSessionUser(tokenHash: string): User | null {
    const r = this.rows("SELECT user_id, expires_at FROM sessions WHERE token_hash = ?", tokenHash)[0];
    const now = Date.now();
    if (!r || (r.expires_at as number) < now) return null;
    if ((r.expires_at as number) < now + SESSION_TTL - DAY) {
      this.sql.exec("UPDATE sessions SET expires_at = ? WHERE token_hash = ?", now + SESSION_TTL, tokenHash);
    }
    return this.getUser(r.user_id as string);
  }

  deleteSession(tokenHash: string): void {
    this.sql.exec("DELETE FROM sessions WHERE token_hash = ?", tokenHash);
  }

  // ---- invites ----
  // `forUserId` makes a recovery invite: whoever opens it adds a passkey to that existing user.
  createInvite(createdBy: string, role: Role, tokenHash: string, forUserId: string | null): void {
    this.sql.exec(
      "INSERT INTO invites (token_hash, role, user_id, created_by, expires_at) VALUES (?, ?, ?, ?, ?)",
      tokenHash, role, forUserId, createdBy, Date.now() + INVITE_TTL,
    );
  }

  // Null when the link is unknown, used or expired.
  inviteInfo(tokenHash: string): InviteInfo | null {
    const r = this.rows(
      `SELECT i.role, u.name FROM invites i LEFT JOIN users u ON u.id = i.user_id
       WHERE i.token_hash = ? AND i.used_at IS NULL AND i.expires_at >= ?`,
      tokenHash, Date.now(),
    )[0];
    return r ? { role: r.role as Role, name: (r.name as string | null) ?? null } : null;
  }

  listInvites(): InviteSummary[] {
    return this.rows(
      `SELECT i.id, i.role, i.expires_at, u.name FROM invites i LEFT JOIN users u ON u.id = i.user_id
       WHERE i.used_at IS NULL AND i.expires_at >= ? ORDER BY i.id`,
      Date.now(),
    ).map((r) => ({
      id: r.id as number,
      role: r.role as Role,
      forUserName: (r.name as string | null) ?? null,
      expiresAt: r.expires_at as number,
    }));
  }

  deleteInvite(id: number): boolean {
    return this.sql.exec("DELETE FROM invites WHERE id = ? AND used_at IS NULL", id).rowsWritten > 0;
  }
}
