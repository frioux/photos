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
// work or keep a row for, so each address gets few of them: signing in and registering (/api/auth/), and a TV pairing
// and asking whether it has been approved. Every other route refuses a request without a credential before it reaches
// an object. Cloudflare's counters are kept per machine and only roughly: this holds back a flood from one address and
// counts nothing exactly (what must be exact, how many pairings one address has waiting, the Directory counts). The
// answer is the 429 to give, or null to go on.
export async function limited(request: Request, env: Env, path: string): Promise<Response | null> {
  const kind = path.startsWith("/api/auth/") ? "auth" : path === "/api/tv/pair" || path === "/api/tv/token" ? "tv" : null;
  if (!kind) return null;
  const who = caller(request);
  if (!who || (await env.ANON_LIMIT.limit({ key: `${kind}:${who}` })).success) return null;
  return Response.json({ error: "too many requests; try again in a minute" }, { status: 429, headers: { "Retry-After": "60" } });
}
