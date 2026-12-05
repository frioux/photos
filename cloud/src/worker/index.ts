import {
  authStatus, inviteInfo, loginOptions, loginVerify, logout, parseRole, passkeyOptions, passkeyVerify,
  registerOptions, registerVerify, requireUser,
} from "./auth";
import { Directory } from "./directory";
import { fail, json, libraryFailure, library, directory, newToken, readJson, sha256Hex, type Env, type Handler } from "./http";
import { Library } from "./library";
import { dropboxWebhook } from "./webhook";

export { Directory, Library };

const routes: [method: string, pattern: RegExp, handler: Handler][] = [];
const route = (method: string, pattern: string, handler: Handler) =>
  routes.push([method, new RegExp(`^${pattern}$`), handler]);

// ---- auth ----
route("GET", "/api/auth/status", (_r, env) => authStatus(env));
route("GET", "/api/auth/invite", inviteInfo);
route("POST", "/api/auth/register/options", registerOptions);
route("POST", "/api/auth/register/verify", registerVerify);
route("POST", "/api/auth/login/options", (_r, env) => loginOptions(env));
route("POST", "/api/auth/login/verify", loginVerify);
route("POST", "/api/auth/logout", logout);

route("GET", "/api/me", async (request, env) => json({ user: await requireUser(request, env) }));

// ---- a user's own passkeys ----
route("GET", "/api/passkeys", async (request, env) => {
  const user = await requireUser(request, env);
  return json({ passkeys: await directory(env).listPasskeys(user.id) });
});
route("POST", "/api/passkeys/options", passkeyOptions);
route("POST", "/api/passkeys/verify", passkeyVerify);
route("DELETE", "/api/passkeys/([^/]+)", async (request, env, [id]) => {
  const user = await requireUser(request, env);
  const result = await directory(env).deletePasskey(user.id, id);
  if (result === "not found") throw fail(404, "passkey not found");
  if (result === "last passkey") throw fail(400, "you cannot remove your only passkey");
  return json({ passkeys: await directory(env).listPasskeys(user.id) });
});

// ---- users and invites (owner) ----
route("GET", "/api/users", async (request, env) => {
  await requireUser(request, env, "owner");
  return json({ users: await directory(env).listUsers() });
});

route("DELETE", "/api/users/([^/]+)", async (request, env, [id]) => {
  const user = await requireUser(request, env, "owner");
  if (id === user.id) throw fail(400, "you cannot remove yourself");
  const dir = directory(env);
  if (!(await dir.getUser(id))) throw fail(404, "user not found");
  await dir.deleteUser(id);
  return json({ ok: true });
});

route("GET", "/api/invites", async (request, env) => {
  await requireUser(request, env, "owner");
  return json({ invites: await directory(env).listInvites() });
});

// Body: { role } for a new user, or { userId } to let an existing user back in (their role stays).
route("POST", "/api/invites", async (request, env) => {
  const user = await requireUser(request, env, "owner");
  const body = await readJson(request);
  const dir = directory(env);
  let role;
  let forUserId: string | null = null;
  if (typeof body.userId === "string") {
    const target = await dir.getUser(body.userId);
    if (!target) throw fail(404, "user not found");
    role = target.role;
    forUserId = target.id;
  } else {
    role = parseRole(body.role);
  }
  const token = newToken();
  await dir.createInvite(user.id, role, await sha256Hex(token), forUserId);
  return json({ url: `${env.ORIGIN}/register?invite=${token}` });
});

route("DELETE", "/api/invites/(\\d+)", async (request, env, [id]) => {
  await requireUser(request, env, "owner");
  if (!(await directory(env).deleteInvite(Number(id)))) throw fail(404, "invite not found");
  return json({ ok: true });
});

// ---- the library ----
route("GET", "/api/status", async (request, env) => {
  await requireUser(request, env);
  return json(await library(env).status());
});

route("GET", "/api/photos", async (request, env) => {
  await requireUser(request, env);
  const q = new URL(request.url).searchParams;
  const limit = q.has("limit") ? Number(q.get("limit")) : 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw fail(400, "limit must be 1 to 500");
  try {
    return json(await library(env).listPhotos({ prefix: q.get("prefix") || null, cursor: q.get("cursor") || null, limit }));
  } catch (e) {
    throw libraryFailure(e);
  }
});

route("GET", "/api/exclude-prefixes", async (request, env) => {
  await requireUser(request, env, "owner");
  return json({ prefixes: await library(env).excludePrefixes() });
});

route("PUT", "/api/exclude-prefixes", async (request, env) => {
  await requireUser(request, env, "owner");
  const { prefixes } = await readJson(request);
  if (!Array.isArray(prefixes)) throw fail(400, "prefixes array required");
  try {
    return json({ prefixes: await library(env).setExcludePrefixes(prefixes) });
  } catch (e) {
    throw libraryFailure(e);
  }
});

// ---- linking Dropbox (owner). Both are browser navigations, so GET; the callback is checked by its state. ----
function dropboxConfigured(env: Env): void {
  if (!env.DROPBOX_APP_KEY || !env.DROPBOX_APP_SECRET || !env.TOKEN_KEY) throw fail(501, "Dropbox is not configured on this server");
}

route("GET", "/api/dropbox/connect", async (request, env) => {
  await requireUser(request, env, "owner");
  dropboxConfigured(env);
  return Response.redirect(await library(env).beginLink(), 302);
});

route("GET", "/api/dropbox/callback", async (request, env) => {
  await requireUser(request, env, "owner");
  dropboxConfigured(env);
  const q = new URL(request.url).searchParams;
  const back = (result: string) => Response.redirect(`${env.ORIGIN}/account?dropbox=${encodeURIComponent(result)}`, 302);
  const code = q.get("code");
  const state = q.get("state");
  if (q.get("error") || !code || !state) return back("denied");
  try {
    await library(env).finishLink(code, state);
  } catch (e) {
    console.error(e);
    return back("failed");
  }
  return back("linked");
});

const decode = (s: string) => decodeURIComponent(s); // throws URIError on malformed escapes

// Cookie-authenticated routes are cross-site-request-forgery targets (sibling subdomains are same-site, so
// SameSite does not help): every mutating /api request must come from our own origin.
function csrfBlocked(request: Request, env: Env, path: string): boolean {
  if (request.method === "GET" || request.method === "HEAD" || !path.startsWith("/api/")) return false;
  return request.headers.get("Origin") !== env.ORIGIN;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/webhook/dropbox") return await dropboxWebhook(request, env);
      if (csrfBlocked(request, env, url.pathname)) throw fail(403, "cross-origin request refused");
      for (const [method, pattern, handler] of routes) {
        const m = request.method === method ? pattern.exec(url.pathname) : null;
        if (!m) continue;
        let params: string[];
        try {
          params = m.slice(1).map(decode);
        } catch {
          return fail(404, "not found");
        }
        return await handler(request, env, params);
      }
      return fail(404, "not found");
    } catch (e) {
      if (e instanceof Response) return e;
      console.error(e);
      return fail(500, "internal error");
    }
  },

  // The safety net for a missed webhook.
  async scheduled(_controller, env): Promise<void> {
    await library(env).requestSync();
  },
} satisfies ExportedHandler<Env>;
