import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/worker/index";
import { caller } from "../src/worker/limit";
import { directoryStub, J, ORIGIN, reset, workerEnv } from "./helpers";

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

  it("lets one address have only five pairings waiting, and leaves other addresses alone", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) statuses.push((await from("203.0.113.1", "POST", "/api/tv/pair", {})).status);
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429, 429]);
    expect((await from("203.0.113.2", "POST", "/api/tv/pair", {})).status).toBe(200);
    // Same /64, another address in it: the same caller.
    for (let i = 0; i < 5; i++) await from(`2001:db8:1:2::${i + 1}`, "POST", "/api/tv/pair", {});
    const refused = await from("2001:db8:1:2:9:9:9:9", "POST", "/api/tv/pair", {});
    expect(refused.status).toBe(429);
    expect(refused.headers.get("Access-Control-Allow-Origin")).toBe("*"); // the TV can read why
  });

  it("stops sign-in calls from one address past 60 a minute, counted apart from a TV's polling", async () => {
    let ok = 0;
    for (let i = 0; i < 70; i++) if ((await from("203.0.113.3", "GET", "/api/auth/status")).status === 200) ok++;
    expect(ok).toBe(60);
    const refused = await from("203.0.113.3", "GET", "/api/auth/status");
    expect(refused.status).toBe(429);
    expect(refused.headers.get("Retry-After")).toBe("60");
    expect(await J(refused)).toEqual({ error: "too many requests; try again in a minute" });
    expect((await from("203.0.113.3", "POST", "/api/tv/token", { deviceCode: "x" })).status).toBe(410);
    // What needs a credential is refused as before, uncounted.
    expect((await from("203.0.113.3", "GET", "/api/me")).status).toBe(401);
  });

  it("lets one address start ten things an hour without a session, and then refuses it for the rest of the hour", async () => {
    const ip = "203.0.113.20";
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await from(ip, "POST", "/api/auth/login/options")).status);
    expect(statuses).toEqual([...Array<number>(10).fill(200), 429, 429]);
    const refused = await from(ip, "POST", "/api/tv/pair", {});
    expect(refused.status).toBe(429);
    expect(refused.headers.get("Retry-After")).toBe("3600");
    expect(await J(refused)).toEqual({ error: "too many attempts from this network; try again in 60 minutes" });
    expect((await from(ip, "GET", "/api/auth/invite?token=x")).status).toBe(429);
    // What finishes a sign-in, and the status read, are not counted or refused; nor is another address.
    expect((await from(ip, "GET", "/api/auth/status")).status).toBe(200);
    expect((await from(ip, "POST", "/api/auth/login/verify", { challengeId: "x", response: { id: "x" } })).status).toBe(400);
    expect((await from("203.0.113.21", "POST", "/api/auth/login/options")).status).toBe(200);
  });

  it("forgives an address when a sign-in from it succeeds, and when the hour is over", async () => {
    const dir = directoryStub();
    for (let i = 0; i < 10; i++) expect(await dir.admit("203.0.113.30")).toBeNull();
    const until = await dir.admit("203.0.113.30");
    expect(until).toBeGreaterThan(Date.now() + 3_590_000);
    await dir.createSession("u1", "hash-1", "203.0.113.31"); // someone else's sign-in changes nothing
    expect(await dir.admit("203.0.113.30")).toBe(until);
    await dir.createSession("u1", "hash-2", "203.0.113.30");
    expect(await dir.admit("203.0.113.30")).toBeNull();
    // An hour after the first one counted, the count starts again.
    for (let i = 0; i < 10; i++) await dir.admit("203.0.113.32");
    await runInDurableObject(dir, (_d, state) => void state.storage.sql.exec("UPDATE anon_starts SET since = since - 3600000 WHERE caller = '203.0.113.32'"));
    expect(await dir.admit("203.0.113.32")).toBeNull();
  });
});
