import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import { ROLES, type Role, type User } from "../shared/types";
import { directory, fail, json, newToken, oneLine, readJson, sha256Hex, type Env } from "./http";
import { caller } from "./limit";

// The server slides a session's expiry (30 days); the cookie just has to outlast it.
const COOKIE_MAX_AGE = 400 * 86_400;
const RANK: Record<Role, number> = { viewer: 0, editor: 1, owner: 2 };

function sessionToken(request: Request): string | null {
  const m = /(?:^|;\s*)session=([^;]+)/.exec(request.headers.get("Cookie") ?? "");
  return m ? m[1] : null;
}

function cookie(env: Env, value: string, maxAge: number): string {
  const secure = env.ORIGIN.startsWith("https") ? "; Secure" : "";
  return `session=${value}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

async function startSession(request: Request, env: Env, user: User): Promise<Response> {
  const token = newToken();
  await directory(env).createSession(user.id, await sha256Hex(token), caller(request));
  return json({ user }, 200, { "Set-Cookie": cookie(env, token, COOKIE_MAX_AGE) });
}

// The signed-in user, who must hold at least `min`. Every route calls this; roles are enforced here, not in the client.
export async function requireUser(request: Request, env: Env, min: Role = "viewer"): Promise<User> {
  const token = sessionToken(request);
  const user = token ? await directory(env).getSessionUser(await sha256Hex(token)) : null;
  if (!user) throw fail(401, "not signed in");
  if (RANK[user.role] < RANK[min]) throw fail(403, `requires the ${min} role`);
  return user;
}

export interface Device {
  id: string;
  name: string;
  userId: string;
  userName: string;
}

// The TV holding the bearer token. Only the routes a TV may call use this (see tv.ts and the thumbnail routes); every other
// route calls requireUser, which looks at the cookie alone.
export async function requireDevice(request: Request, env: Env): Promise<Device> {
  const m = /^Bearer (\S+)$/i.exec((request.headers.get("Authorization") ?? "").trim());
  const device = m ? await directory(env).tvDevice(await sha256Hex(m[1])) : null;
  if (!device) throw fail(401, "unknown or removed device");
  return device;
}

// For what both a TV and a signed-in user may read. A request carrying Authorization is a device's and nothing else:
// a bad token is refused, not retried as the cookie.
export async function requireDeviceOrUser(request: Request, env: Env): Promise<void> {
  if (request.headers.has("Authorization")) await requireDevice(request, env);
  else await requireUser(request, env);
}

// For the cookie-only routes under /api/tv: a request that carries Authorization is a device's, never a user's.
export async function requireCookieUser(request: Request, env: Env): Promise<User> {
  if (request.headers.has("Authorization")) throw fail(401, "not signed in");
  return requireUser(request, env);
}

export async function authStatus(env: Env): Promise<Response> {
  return json({ needsBootstrap: (await directory(env).userCount()) === 0 });
}

export async function inviteInfo(request: Request, env: Env): Promise<Response> {
  const token = new URL(request.url).searchParams.get("token");
  const info = token ? await directory(env).inviteInfo(await sha256Hex(token)) : null;
  if (!info) throw fail(404, "this invite link is not valid, or has expired");
  return json(info);
}

// New user: the very first registration (becomes owner), or one holding a valid invite.
export async function registerOptions(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  const dir = directory(env);
  const inviteToken = typeof body.inviteToken === "string" && body.inviteToken ? body.inviteToken : null;
  const inviteHash = inviteToken ? await sha256Hex(inviteToken) : null;
  let info = null;
  if (inviteHash) {
    info = await dir.inviteInfo(inviteHash);
    if (!info) throw fail(403, "this invite link is not valid, or has expired");
  } else if ((await dir.userCount()) > 0) {
    throw fail(403, "registration is closed");
  }
  // A recovery invite carries the name of the user who is getting back in.
  const name = info?.name ?? (typeof body.name === "string" ? oneLine(body.name) : "");
  if (!name || name.length > 100) throw fail(400, "name required");
  if (!info?.name && (await dir.hasUser(name))) throw fail(409, "that name is taken");
  const options = await generateRegistrationOptions({
    rpName: "Photos",
    rpID: env.RP_ID,
    userName: name,
    authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
  });
  const challengeId = await dir.storeChallenge({
    challenge: options.challenge, kind: "register", userName: name, inviteHash, userId: null, label: null,
  });
  return json({ challengeId, options });
}

async function verifiedCredential(env: Env, response: RegistrationResponseJSON, challenge: string) {
  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: env.ORIGIN,
      expectedRPID: env.RP_ID,
      requireUserVerification: false,
    });
  } catch (e) {
    throw fail(400, `verification failed: ${(e as Error).message}`);
  }
  if (!verification.verified) throw fail(400, "verification failed");
  const { credential } = verification.registrationInfo;
  return { id: credential.id, publicKey: credential.publicKey, counter: credential.counter, transports: response.response.transports ?? [] };
}

function registrationBody(body: Record<string, unknown>): { challengeId: string; response: RegistrationResponseJSON } {
  if (typeof body.challengeId !== "string" || !body.response || typeof body.response !== "object") {
    throw fail(400, "challengeId and response required");
  }
  return { challengeId: body.challengeId, response: body.response as RegistrationResponseJSON };
}

export async function registerVerify(request: Request, env: Env): Promise<Response> {
  const { challengeId, response } = registrationBody(await readJson(request));
  const dir = directory(env);
  const stored = await dir.consumeChallenge(challengeId, "register");
  if (!stored || !stored.userName) throw fail(400, "challenge expired or unknown");
  const cred = await verifiedCredential(env, response, stored.challenge);
  let user: User;
  try {
    user = await dir.registerUser(stored.userName, cred, stored.inviteHash);
  } catch (e) {
    const message = (e as Error).message;
    if (message === "name taken") throw fail(409, "that name is taken");
    if (message === "invalid invite" || message === "registration closed") throw fail(403, message);
    throw e;
  }
  return startSession(request, env, user);
}

// A signed-in user adding a passkey (another device) to their own account.
export async function passkeyOptions(request: Request, env: Env): Promise<Response> {
  const user = await requireUser(request, env);
  const body = await readJson(request);
  const label = typeof body.label === "string" && oneLine(body.label) ? oneLine(body.label).slice(0, 100) : null;
  const dir = directory(env);
  const options = await generateRegistrationOptions({
    rpName: "Photos",
    rpID: env.RP_ID,
    userName: user.name,
    authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
    excludeCredentials: (await dir.credentialIds(user.id)).map((id) => ({ id })),
  });
  const challengeId = await dir.storeChallenge({
    challenge: options.challenge, kind: "add", userName: null, inviteHash: null, userId: user.id, label,
  });
  return json({ challengeId, options });
}

export async function passkeyVerify(request: Request, env: Env): Promise<Response> {
  const user = await requireUser(request, env);
  const { challengeId, response } = registrationBody(await readJson(request));
  const dir = directory(env);
  const stored = await dir.consumeChallenge(challengeId, "add");
  if (!stored || stored.userId !== user.id) throw fail(400, "challenge expired or unknown");
  const cred = await verifiedCredential(env, response, stored.challenge);
  try {
    await dir.addCredential(user.id, cred, stored.label);
  } catch (e) {
    if (!/UNIQUE|constraint/i.test(e instanceof Error ? e.message : String(e))) {
      console.error(e);
      throw fail(500, "could not save the passkey");
    }
    throw fail(400, "this passkey is already registered");
  }
  return json({ passkeys: await dir.listPasskeys(user.id) });
}

export async function loginOptions(env: Env): Promise<Response> {
  const options = await generateAuthenticationOptions({ rpID: env.RP_ID, userVerification: "preferred" });
  const challengeId = await directory(env).storeChallenge({
    challenge: options.challenge, kind: "login", userName: null, inviteHash: null, userId: null, label: null,
  });
  return json({ challengeId, options });
}

export async function loginVerify(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  const response = body.response as AuthenticationResponseJSON | undefined;
  if (typeof body.challengeId !== "string" || !response || typeof response.id !== "string") {
    throw fail(400, "challengeId and response required");
  }
  const dir = directory(env);
  const stored = await dir.consumeChallenge(body.challengeId, "login");
  if (!stored) throw fail(400, "challenge expired or unknown");
  const cred = await dir.getCredential(response.id);
  if (!cred) throw fail(401, "unknown credential");
  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge: stored.challenge,
      expectedOrigin: env.ORIGIN,
      expectedRPID: env.RP_ID,
      credential: { id: cred.id, publicKey: cred.publicKey as Uint8Array<ArrayBuffer>, counter: cred.counter, transports: cred.transports },
      requireUserVerification: false,
    });
  } catch (e) {
    throw fail(401, `verification failed: ${(e as Error).message}`);
  }
  if (!verification.verified) throw fail(401, "verification failed");
  await dir.recordUse(cred.id, verification.authenticationInfo.newCounter);
  const user = await dir.getUser(cred.userId);
  if (!user) throw fail(401, "unknown user");
  return startSession(request, env, user);
}

export async function logout(request: Request, env: Env): Promise<Response> {
  const token = sessionToken(request);
  if (token) await directory(env).deleteSession(await sha256Hex(token));
  return json({ ok: true }, 200, { "Set-Cookie": cookie(env, "", 0) });
}

export function parseRole(value: unknown): Role {
  if (typeof value !== "string" || !(ROLES as string[]).includes(value)) throw fail(400, "role must be owner, editor or viewer");
  return value as Role;
}
