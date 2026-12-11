import { directory, type Env } from "./http";

// What the limits count by: the connecting address, which Cloudflare sets and a client cannot. An IPv6 customer holds a
// whole /64, so its first four groups stand for it. Null only where Cloudflare is not in front (tests, local dev).
export function caller(request: Request): string | null {
  const ip = request.headers.get("CF-Connecting-IP");
  if (!ip || !ip.includes(":")) return ip || null;
  const [head, tail] = ip.split("::");
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) {
    // "::" stands for the zero groups left out.
    const rest = tail ? tail.split(":") : [];
    groups.push(...Array<string>(Math.max(8 - groups.length - rest.length, 0)).fill("0"), ...rest);
  }
  return groups.slice(0, 4).join(":");
}

// The calls anyone may make with no session, token or passkey are the only ones a stranger can have the Directory do
// work or keep a row for: signing in and registering (/api/auth/), and a TV pairing and asking whether it has been
// approved. Every other route refuses a request without a credential before it reaches an object. Two limits apply, per
// address. Cloudflare's own counter comes first and costs nothing, but it is kept per machine and only roughly: it damps
// a flood and counts nothing exactly. Then what an address *starts* (a sign-in, a registration, a look at an invite, a
// pairing) the Directory counts exactly: ten in an hour, forgiven when a sign-in from that address succeeds, so a
// household fumbling a passkey gets in and a stranger soon gets nothing for an hour. The calls that finish what was
// started (verify, a TV's polling) and the status read are not counted, since refusing them would cost what serving
// them does. The answer is the 429 to give, or null to go on.
const STARTS = new Set(["/api/auth/login/options", "/api/auth/register/options", "/api/auth/invite", "/api/tv/pair"]);

function tooMany(until: number): Response {
  const minutes = Math.max(Math.ceil((until - Date.now()) / 60_000), 1);
  return Response.json(
    { error: `too many attempts from this network; try again in ${minutes} minute${minutes === 1 ? "" : "s"}` },
    { status: 429, headers: { "Retry-After": String(minutes * 60) } },
  );
}

export async function limited(request: Request, env: Env, path: string): Promise<Response | null> {
  const kind = path.startsWith("/api/auth/") ? "auth" : path === "/api/tv/pair" || path === "/api/tv/token" ? "tv" : null;
  const who = kind && caller(request);
  if (!who) return null;
  if (!(await env.ANON_LIMIT.limit({ key: `${kind}:${who}` })).success) {
    return Response.json({ error: "too many requests; try again in a minute" }, { status: 429, headers: { "Retry-After": "60" } });
  }
  if (!STARTS.has(path)) return null;
  const until = await directory(env).admit(who);
  return until === null ? null : tooMany(until);
}
