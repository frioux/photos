import type { Env } from "./http";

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
// work or keep a row for, so each address gets few of them: signing in and registering (/api/auth/), a TV asking whether
// it has been approved, and, far fewer, a TV starting a pairing (only 50 may wait at once, and one address must not be
// able to fill them). Every other route refuses a request without a credential before it reaches an object. The answer
// is the 429 to give, or null to go on.
export async function limited(request: Request, env: Env, path: string): Promise<Response | null> {
  let limiter: RateLimit;
  let kind: string;
  if (path === "/api/tv/pair") [limiter, kind] = [env.PAIR_LIMIT, "pair"];
  else if (path === "/api/tv/token") [limiter, kind] = [env.ANON_LIMIT, "tv"];
  else if (path.startsWith("/api/auth/")) [limiter, kind] = [env.ANON_LIMIT, "auth"];
  else return null;
  const who = caller(request);
  if (!who || (await limiter.limit({ key: `${kind}:${who}` })).success) return null;
  return Response.json({ error: "too many requests; try again in a minute" }, { status: 429, headers: { "Retry-After": "60" } });
}
