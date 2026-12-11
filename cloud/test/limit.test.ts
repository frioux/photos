import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/worker/index";
import { caller } from "../src/worker/limit";
import { J, ORIGIN, reset, workerEnv } from "./helpers";

beforeEach(reset);

// A request from an address, as Cloudflare would pass it on.
const from = (ip: string, method: string, path: string, body?: unknown) =>
  worker.fetch(new Request(`${ORIGIN}${path}`, {
    method, headers: { "CF-Connecting-IP": ip, Origin: ORIGIN, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), workerEnv);

describe("limits on the calls that need no sign-in", () => {
  it("counts an IPv6 caller by its /64 and an IPv4 caller by its address", () => {
    const of = (ip: string) => caller(new Request(ORIGIN, { headers: { "CF-Connecting-IP": ip } }));
    expect(of("203.0.113.7")).toBe("203.0.113.7");
    expect(of("2001:db8:1:2:3:4:5:6")).toBe("2001:db8:1:2");
    expect(of("2001:db8:1:2::6")).toBe("2001:db8:1:2");
    expect(of("2001:db8::6")).toBe("2001:db8:0:0");
    expect(of("::1")).toBe("0:0:0:0");
    expect(caller(new Request(ORIGIN))).toBeNull();
  });

  it("lets one address start only a few pairings a minute, and leaves other addresses alone", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) statuses.push((await from("203.0.113.1", "POST", "/api/tv/pair", {})).status);
    expect(statuses).toEqual([200, 200, 200, 429, 429]);
    const refused = await from("203.0.113.1", "POST", "/api/tv/pair", {});
    expect(refused.headers.get("Retry-After")).toBe("60");
    expect(refused.headers.get("Access-Control-Allow-Origin")).toBe("*"); // the TV can read why
    expect(await J(refused)).toEqual({ error: "too many requests; try again in a minute" });
    expect((await from("203.0.113.2", "POST", "/api/tv/pair", {})).status).toBe(200);
    // Same /64, another address in it: the same caller.
    for (let i = 0; i < 3; i++) await from(`2001:db8:1:2::${i + 1}`, "POST", "/api/tv/pair", {});
    expect((await from("2001:db8:1:2:9:9:9:9", "POST", "/api/tv/pair", {})).status).toBe(429);
  });

  it("stops sign-in calls from one address past 60 a minute, counted apart from a TV's polling", async () => {
    let ok = 0;
    for (let i = 0; i < 70; i++) if ((await from("203.0.113.3", "POST", "/api/auth/login/options")).status === 200) ok++;
    expect(ok).toBe(60);
    expect((await from("203.0.113.3", "GET", "/api/auth/status")).status).toBe(429);
    expect((await from("203.0.113.3", "POST", "/api/tv/token", { deviceCode: "x" })).status).toBe(410);
    // What needs a credential is refused as before, uncounted.
    expect((await from("203.0.113.3", "GET", "/api/me")).status).toBe(401);
  });
});
