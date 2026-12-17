import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Directory } from "../src/worker/directory";
import worker from "../src/worker/index";
import { call, directoryStub, J, libraryRows, ORIGIN, reset, signIn, workerEnv } from "./helpers";
import { seed } from "./runner-helpers";

beforeEach(reset);

interface Opts { bearer?: string; cookie?: string; origin?: string | null; body?: unknown; headers?: Record<string, string> }
// A request as the TV (a bearer, no Origin of ours) or the phone (a cookie, our Origin) would make it.
function req(method: string, path: string, o: Opts = {}): Promise<Response> {
  const headers: Record<string, string> = { ...o.headers };
  if (o.bearer) headers.Authorization = `Bearer ${o.bearer}`;
  if (o.cookie) headers.Cookie = o.cookie;
  if (o.origin) headers.Origin = o.origin;
  if (o.body !== undefined) headers["Content-Type"] = "application/json";
  return worker.fetch(new Request(`${ORIGIN}${path}`, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) }), workerEnv);
}

const inDirectory = <R>(fn: (dir: Directory, sql: SqlStorage) => R | Promise<R>) =>
  runInDurableObject(directoryStub(), (dir: Directory, state) => fn(dir, state.storage.sql));

interface Pairing { deviceCode: string; userCode: string }
const pair = async (name?: string): Promise<Pairing> => (await J(await req("POST", "/api/tv/pair", { body: name === undefined ? {} : { name } }))) as Pairing;
const poll = (deviceCode: string) => req("POST", "/api/tv/token", { body: { deviceCode } });
const approve = (userCode: string, cookie: string) => call("POST", `/api/tv/pairings/${userCode}/approve`, undefined, cookie);

// A paired TV: its bearer token and its id.
async function pairedTv(cookie: string, name = "Living room"): Promise<{ token: string; id: string }> {
  const p = await pair(name);
  expect((await approve(p.userCode, cookie)).status).toBe(200);
  const body = await J(await poll(p.deviceCode));
  return { token: body.token, id: body.device.id };
}

describe("pairing", () => {
  it("goes from pair to approval to one token", async () => {
    const user = await signIn("Vi", "viewer");
    const res = await req("POST", "/api/tv/pair", { body: { name: "  Den   TV " } });
    expect(res.status).toBe(200);
    const p = await J(res);
    expect(p.userCode).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/);
    expect(p).toMatchObject({ verifyUrl: `${ORIGIN}/tv`, verifyUrlComplete: `${ORIGIN}/tv?code=${p.userCode}`, expiresIn: 600, interval: 3 });
    // Only hashes are stored.
    const rows = JSON.stringify(await inDirectory((_d, sql) => sql.exec("SELECT * FROM tv_pairings").toArray()));
    expect(rows).not.toContain(p.deviceCode);

    expect(await J(await poll(p.deviceCode))).toEqual({ status: "pending" });
    expect(await J(await call("GET", `/api/tv/pairings/${p.userCode}`, undefined, user.cookie))).toEqual({ name: "Den TV", userCode: p.userCode });
    expect(await J(await approve(p.userCode, user.cookie))).toEqual({ ok: true });

    const done = await J(await poll(p.deviceCode));
    expect(done).toMatchObject({ status: "approved", device: { name: "Den TV" } });
    expect(done.token).toMatch(/^[\w-]{40,}$/);
    const stored = JSON.stringify(await inDirectory((_d, sql) => sql.exec("SELECT * FROM tv_devices").toArray()));
    expect(stored).not.toContain(done.token);

    // Handed out once: the pairing is gone.
    const again = await poll(p.deviceCode);
    expect(again.status).toBe(410);
    expect(await J(again)).toHaveProperty("error");
    expect(await inDirectory((_d, sql) => sql.exec("SELECT COUNT(*) AS n FROM tv_devices").one().n)).toBe(1);
    const me = await J(await req("GET", "/api/tv/me", { bearer: done.token }));
    expect(me).toEqual({ device: done.device, userName: "Vi", now: expect.any(Number) });
    expect(Math.abs(me.now - Date.now())).toBeLessThan(60_000);
  });

  it("defaults and trims the name", async () => {
    await pair();
    await pair("   ");
    await pair("x".repeat(100));
    const names = await inDirectory((_d, sql) => sql.exec("SELECT name FROM tv_pairings ORDER BY rowid").toArray().map((r) => r.name as string));
    expect(names).toEqual(["TV", "TV", "x".repeat(40)]);
    expect((await req("POST", "/api/tv/pair")).status).toBe(200); // no body at all
  });

  it("answers 410 to an unknown, expired or denied code", async () => {
    const user = await signIn("Vi", "viewer");
    expect((await poll("nonsense")).status).toBe(410);
    expect((await req("POST", "/api/tv/token", { body: {} })).status).toBe(410);
    const expired = await pair();
    const denied = await pair();
    await inDirectory((_d, sql) => sql.exec("UPDATE tv_pairings SET expires_at = ? WHERE user_code = ?", Date.now() - 1, expired.userCode.replace("-", "")));
    expect((await poll(expired.deviceCode)).status).toBe(410);
    expect((await call("GET", `/api/tv/pairings/${expired.userCode}`, undefined, user.cookie)).status).toBe(404);
    expect((await approve(expired.userCode, user.cookie)).status).toBe(404);
    expect(await J(await call("POST", `/api/tv/pairings/${denied.userCode}/deny`, undefined, user.cookie))).toEqual({ ok: true });
    expect((await poll(denied.deviceCode)).status).toBe(410);
    expect((await call("GET", `/api/tv/pairings/${denied.userCode}`, undefined, user.cookie)).status).toBe(404);
  });

  it("an approved pairing that expires before the TV asks gives no token", async () => {
    const user = await signIn("Vi", "viewer");
    const p = await pair();
    await approve(p.userCode, user.cookie);
    await inDirectory((_d, sql) => sql.exec("UPDATE tv_pairings SET expires_at = ?", Date.now() - 1));
    expect((await poll(p.deviceCode)).status).toBe(410);
  });

  it("deletes expired pairings when a new one is made, and allows at most 50 live ones", async () => {
    const stale = await pair();
    await inDirectory((_d, sql) => sql.exec("UPDATE tv_pairings SET expires_at = ?", Date.now() - 1));
    for (let i = 0; i < 50; i++) expect((await req("POST", "/api/tv/pair", { body: {} })).status).toBe(200);
    expect(await inDirectory((_d, sql) => sql.exec("SELECT COUNT(*) AS n FROM tv_pairings").one().n)).toBe(50);
    expect((await poll(stale.deviceCode)).status).toBe(410);
    const full = await req("POST", "/api/tv/pair", { body: {} });
    expect(full.status).toBe(429);
    expect(await J(full)).toHaveProperty("error");
    expect(full.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });

  it("takes the code in any case, with or without the dash or spaces", async () => {
    const user = await signIn("Vi", "viewer");
    const p = await pair("Den");
    const plain = p.userCode.replace("-", "");
    for (const typed of [p.userCode, plain, plain.toLowerCase(), p.userCode.toLowerCase(), `${plain.slice(0, 4)}%20${plain.slice(4)}`]) {
      expect(await J(await call("GET", `/api/tv/pairings/${typed}`, undefined, user.cookie)), typed).toEqual({ name: "Den", userCode: p.userCode });
    }
    expect((await call("GET", "/api/tv/pairings/ABCD-EFG", undefined, user.cookie)).status).toBe(404);
    expect((await call("GET", "/api/tv/pairings/ILO0-1111", undefined, user.cookie)).status).toBe(404);
    expect((await call("GET", `/api/tv/pairings/${plain.toLowerCase()}`)).status).toBe(401);
  });

  it("lets only the user who approved a pairing keep it", async () => {
    const a = await signIn("A", "viewer");
    const b = await signIn("B", "viewer");
    const p = await pair();
    expect((await approve(p.userCode, a.cookie)).status).toBe(200);
    expect((await approve(p.userCode, a.cookie)).status).toBe(200);
    expect((await approve(p.userCode, b.cookie)).status).toBe(409);
    expect((await J(await poll(p.deviceCode))).device).toBeTruthy();
    expect(await inDirectory((_d, sql) => sql.exec("SELECT user_id FROM tv_devices").one().user_id)).toBe(a.id);
  });

  it("needs a signed-in user to look up, approve or deny", async () => {
    const p = await pair();
    for (const [method, path] of [["GET", ""], ["POST", "/approve"], ["POST", "/deny"]]) {
      expect((await req(method, `/api/tv/pairings/${p.userCode}${path}`, { origin: ORIGIN })).status, path).toBe(401);
    }
    expect((await poll(p.deviceCode)).status).toBe(200);
  });
});

describe("what the TV's token opens", () => {
  it("opens the tv read routes, the thumbnails and the TV-only routes", async () => {
    const user = await signIn("Vi", "viewer");
    const tv = await pairedTv(user.cookie);
    const id = await seed("a", { path: "/trips/a.jpg" });
    await workerEnv.BUCKET.put("thumbs/id:a/lg.jpg", "bytes", { customMetadata: { version: "h-a" } });
    for (const path of ["/api/tv/sources", "/api/tv/sources/all/photos", `/api/tv/photos/${id}`, "/api/tv/me", "/thumb/id:a/h-a/lg"]) {
      const res = await req("GET", path, { bearer: tv.token });
      expect(res.status, path).toBe(200);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(res.headers.get("Access-Control-Allow-Credentials")).toBeNull();
    }
    expect(await (await req("GET", "/thumb/id:a/h-a/lg", { bearer: tv.token })).text()).toBe("bytes");
    expect((await req("GET", "/thumb/id:a/h-a/lg", { bearer: tv.token })).headers.get("Cache-Control")).toMatch(/^private/);
    expect((await req("GET", "/thumb/id:a/h-a/lg", { cookie: user.cookie })).status).toBe(200);
    expect((await req("GET", "/thumb/id:a/h-a/lg")).status).toBe(401);
    expect((await req("GET", "/api/tv/sources")).status).toBe(401);
    expect((await req("GET", "/api/tv/photos/999999", { bearer: tv.token })).status).toBe(404);
  });

  it("opens nothing else", async () => {
    const owner = await signIn("Owner", "owner");
    const tv = await pairedTv(owner.cookie);
    const id = await seed("a");
    const attempts: [string, string, unknown?][] = [
      ["GET", "/api/me"], ["GET", "/api/photos"], ["GET", `/api/photos/${id}`], ["GET", `/api/photos/${id}/original`], ["GET", "/api/people"],
      ["GET", "/api/folders"], ["GET", "/api/map?zoom=1"], ["GET", "/api/status"], ["GET", "/api/users"], ["GET", "/api/invites"],
      ["GET", "/api/passkeys"], ["GET", "/api/exclude-prefixes"], ["GET", "/face/1"], ["GET", "/runner/source"], ["GET", "/runner/wait"],
      ["POST", "/api/photos/trash", { ids: [id] }], ["PUT", "/api/exclude-prefixes", { prefixes: [] }], ["POST", "/api/invites", { role: "viewer" }],
      ["DELETE", `/api/users/${owner.id}`], ["POST", "/runner/rpc", {}],
      // The routes that take a user, not a device.
      ["GET", "/api/tv/devices"], ["GET", "/api/tv/pairings/ABCD-EFGH"], ["POST", "/api/tv/pairings/ABCD-EFGH/approve"], ["DELETE", `/api/tv/devices/${tv.id}`],
    ];
    for (const [method, path, body] of attempts) {
      const res = await req(method, path, { bearer: tv.token, body, origin: ORIGIN });
      expect([401, 403], `${method} ${path} gave ${res.status}`).toContain(res.status);
    }
    expect(await libraryRows("SELECT trashed_at FROM photos WHERE id = ?", id)).toEqual([{ trashed_at: null }]);
    expect((await req("GET", "/api/tv/me", { bearer: tv.token })).status).toBe(200);
  });

  it("does not fall back to the cookie when a bearer is sent", async () => {
    const user = await signIn("Vi", "viewer");
    const tv = await pairedTv(user.cookie);
    for (const path of ["/api/tv/sources", "/api/tv/me", "/api/tv/sources/all/photos", "/thumb/id:a/h-a/lg"]) {
      expect((await req("GET", path, { bearer: "not-a-token", cookie: user.cookie })).status, path).toBe(401);
      expect((await req("GET", path, { headers: { Authorization: "Basic abc" }, cookie: user.cookie })).status, path).toBe(401);
    }
    // A valid bearer is no sign-in as the cookie's user either: /devices is for the cookie alone.
    expect((await req("GET", "/api/tv/devices", { bearer: tv.token, cookie: user.cookie })).status).toBe(401);
    expect((await req("PUT", "/api/tv/state", { cookie: user.cookie, origin: ORIGIN, body: {} })).status).toBe(401);
  });

  it("is not read by requireUser: a bearer alone gets nothing, and the cookie behind other routes works as before", async () => {
    const user = await signIn("Vi", "viewer");
    const tv = await pairedTv(user.cookie);
    expect((await req("GET", "/api/photos", { bearer: tv.token })).status).toBe(401);
    expect((await req("GET", "/api/photos", { bearer: user.cookie.replace("session=", "") })).status).toBe(401);
    expect((await req("GET", "/api/photos", { cookie: user.cookie })).status).toBe(200);
  });

  it("stops at once when the device is removed or its user is", async () => {
    const owner = await signIn("Owner", "owner");
    const kid = await signIn("Kid", "viewer");
    const a = await pairedTv(kid.cookie, "A");
    const b = await pairedTv(kid.cookie, "B");
    expect((await req("GET", "/api/tv/me", { bearer: a.token })).status).toBe(200);
    expect(await J(await call("DELETE", `/api/tv/devices/${a.id}`, undefined, kid.cookie))).toEqual({ ok: true });
    expect((await req("GET", "/api/tv/me", { bearer: a.token })).status).toBe(401);
    expect((await req("GET", "/api/tv/sources", { bearer: a.token })).status).toBe(401);
    expect((await call("DELETE", `/api/tv/devices/${a.id}`, undefined, kid.cookie)).status).toBe(404);
    // Removing the user takes their devices.
    expect((await req("GET", "/api/tv/me", { bearer: b.token })).status).toBe(200);
    expect((await call("DELETE", `/api/users/${kid.id}`, undefined, owner.cookie)).status).toBe(200);
    expect((await req("GET", "/api/tv/me", { bearer: b.token })).status).toBe(401);
    expect(await inDirectory((_d, sql) => sql.exec("SELECT COUNT(*) AS n FROM tv_devices").one().n)).toBe(0);
  });

  it("is invalid when its user is gone even if the row remains", async () => {
    const kid = await signIn("Kid", "viewer");
    const tv = await pairedTv(kid.cookie);
    await inDirectory((_d, sql) => sql.exec("DELETE FROM users"));
    expect((await req("GET", "/api/tv/me", { bearer: tv.token })).status).toBe(401);
  });

  it("writes last_seen_at at most once an hour", async () => {
    const kid = await signIn("Kid", "viewer");
    const tv = await pairedTv(kid.cookie);
    const seen = () => inDirectory((_d, sql) => sql.exec("SELECT last_seen_at FROM tv_devices").one().last_seen_at as number | null);
    expect(await seen()).toBeNull();
    await req("GET", "/api/tv/me", { bearer: tv.token });
    const first = (await seen())!;
    expect(first).toBeGreaterThan(0);
    await inDirectory((_d, sql) => sql.exec("UPDATE tv_devices SET last_seen_at = ?", first - 1000));
    await req("GET", "/api/tv/me", { bearer: tv.token });
    expect(await seen()).toBe(first - 1000);
    await inDirectory((_d, sql) => sql.exec("UPDATE tv_devices SET last_seen_at = ?", Date.now() - 2 * 3_600_000));
    await req("GET", "/api/tv/me", { bearer: tv.token });
    expect(Date.now() - (await seen())!).toBeLessThan(60_000);
  });
});

describe("cross-origin rules", () => {
  it("still refuses a cross-origin cookie write to the tv routes", async () => {
    const user = await signIn("Vi", "viewer");
    const p = await pair();
    const tv = await pairedTv(user.cookie);
    for (const origin of ["https://evil.example", "null", null]) {
      const opts = { cookie: user.cookie, origin };
      expect((await req("POST", `/api/tv/pairings/${p.userCode}/approve`, opts)).status, String(origin)).toBe(403);
      expect((await req("POST", `/api/tv/pairings/${p.userCode}/deny`, opts)).status, String(origin)).toBe(403);
      expect((await req("DELETE", `/api/tv/devices/${tv.id}`, opts)).status, String(origin)).toBe(403);
    }
    // And a header that merely says Authorization does not lift that check for the cookie.
    const sneaky = await req("POST", `/api/tv/pairings/${p.userCode}/approve`, { cookie: user.cookie, origin: "https://evil.example", headers: { Authorization: "Bearer x" } });
    expect([401, 403]).toContain(sneaky.status);
    expect(await inDirectory((_d, sql) => sql.exec("SELECT approved_by FROM tv_pairings").one().approved_by)).toBeNull();
    expect((await req("GET", "/api/tv/devices", { cookie: user.cookie })).status).toBe(200);
  });

  it("lets pair and token be called with no Origin or Origin null", async () => {
    for (const origin of [null, "null", "file://", "https://tv.example"]) {
      const res = await req("POST", "/api/tv/pair", { origin, body: {} });
      expect(res.status, String(origin)).toBe(200);
      const p = await J(res);
      expect((await req("POST", "/api/tv/token", { origin, body: { deviceCode: p.deviceCode } })).status).toBe(200);
    }
  });

  it("lets a TV with a bearer write its state with any Origin", async () => {
    const tv = await pairedTv((await signIn("Vi", "viewer")).cookie);
    const res = await req("PUT", "/api/tv/state", { bearer: tv.token, origin: "null", body: { sourceId: "all", sourceName: "All", seed: "s", intervalSec: 10 } });
    expect(res.status).toBe(200);
  });

  it("answers a preflight on tv and thumb paths only", async () => {
    for (const path of ["/api/tv/pair", "/api/tv/state", "/api/tv/sources/all/photos", "/thumb/id:a/v/lg", "/api/tv/nothing"]) {
      const res = await req("OPTIONS", path, { headers: { Origin: "null", "Access-Control-Request-Method": "PUT" } });
      expect(res.status, path).toBe(204);
      expect(Object.fromEntries(res.headers)).toMatchObject({
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, POST, PUT, OPTIONS",
        "access-control-allow-headers": "Authorization, Content-Type",
        "access-control-max-age": "86400",
      });
      expect(res.headers.get("Access-Control-Allow-Credentials")).toBeNull();
    }
    for (const path of ["/api/photos", "/api/me", "/runner/rpc"]) {
      const res = await req("OPTIONS", path);
      expect(res.headers.get("Access-Control-Allow-Origin"), path).toBeNull();
    }
    expect((await req("GET", "/api/photos")).headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("adds the header to errors too", async () => {
    const tv = await pairedTv((await signIn("Vi", "viewer")).cookie);
    const cases: [number, Response][] = [
      [401, await req("GET", "/api/tv/me")],
      [404, await req("GET", "/api/tv/photos/99999", { bearer: tv.token })],
      [404, await req("GET", "/thumb/id:none/v/lg", { bearer: tv.token })],
      [404, await req("GET", "/api/tv/unknown", { bearer: tv.token })],
      [410, await poll("nope")],
      [400, await req("PUT", "/api/tv/state", { bearer: tv.token, body: {} })],
      [400, await req("GET", "/api/tv/sources?parent=bogus", { bearer: tv.token })],
      [403, await req("POST", "/api/tv/pairings/ABCD-EFGH/approve", { origin: "https://evil.example" })],
    ];
    for (const [status, res] of cases) {
      expect(res.status).toBe(status);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(await J(res)).toHaveProperty("error");
    }
  });
});

describe("devices", () => {
  it("shows an owner every device and the others the ones they approved", async () => {
    const owner = await signIn("Owner", "owner");
    const ed = await signIn("Ed", "editor");
    const vi = await signIn("Vi", "viewer");
    const a = await pairedTv(ed.cookie, "Ed's");
    const b = await pairedTv(vi.cookie, "Vi's");
    const names = async (cookie: string) => ((await J(await call("GET", "/api/tv/devices", undefined, cookie))).devices as { name: string }[]).map((d) => d.name);
    expect(await names(owner.cookie)).toEqual(["Ed's", "Vi's"]);
    expect(await names(ed.cookie)).toEqual(["Ed's"]);
    expect(await names(vi.cookie)).toEqual(["Vi's"]);
    const listed = (await J(await call("GET", "/api/tv/devices", undefined, owner.cookie))).devices;
    expect(listed[0]).toEqual({ id: a.id, name: "Ed's", userName: "Ed", createdAt: expect.any(Number), lastSeenAt: null, state: null });
    // Not the other user's.
    expect((await call("DELETE", `/api/tv/devices/${b.id}`, undefined, ed.cookie)).status).toBe(404);
    expect((await req("GET", "/api/tv/me", { bearer: b.token })).status).toBe(200);
    // The owner may remove anyone's.
    expect((await call("DELETE", `/api/tv/devices/${b.id}`, undefined, owner.cookie)).status).toBe(200);
    expect((await req("GET", "/api/tv/me", { bearer: b.token })).status).toBe(401);
    expect((await call("GET", "/api/tv/devices")).status).toBe(401);
  });

  it("keeps and validates the state a TV reports", async () => {
    const user = await signIn("Vi", "viewer");
    const tv = await pairedTv(user.cookie);
    const good = { sourceId: "folder:/trips", sourceName: "Trips", seed: "abc", intervalSec: 30 };
    const put = (body: unknown) => req("PUT", "/api/tv/state", { bearer: tv.token, body });
    expect(await J(await put(good))).toEqual({ ok: true });
    const device = (await J(await call("GET", "/api/tv/devices", undefined, user.cookie))).devices[0];
    expect(device.state).toEqual({ ...good, updatedAt: expect.any(Number) });
    expect(Date.now() - device.state.updatedAt).toBeLessThan(60_000);

    for (const bad of [
      { ...good, sourceId: "" }, { ...good, sourceId: "x".repeat(301) }, { ...good, sourceName: "" }, { ...good, sourceName: "x".repeat(201) },
      { ...good, seed: "" }, { ...good, seed: "x".repeat(65) }, { ...good, intervalSec: 4 }, { ...good, intervalSec: 3601 },
      { ...good, intervalSec: 7.5 }, { ...good, intervalSec: "30" }, { ...good, sourceId: 5 }, { sourceId: "all" },
    ]) {
      expect((await put(bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect((await put({ ...good, sourceId: "x".repeat(300), sourceName: "x".repeat(200), seed: "x".repeat(64), intervalSec: 3600 })).status).toBe(200);
    expect((await put({ ...good, intervalSec: 5 })).status).toBe(200);
    expect((await req("PUT", "/api/tv/state", { body: good })).status).toBe(403); // no Origin, no bearer
    expect((await req("PUT", "/api/tv/state", { body: good, bearer: "wrong" })).status).toBe(401);
  });
});

describe("sources", () => {
  beforeEach(async () => {
    await seed("a", { path: "/Trips/2019/a.jpg" });
    await seed("b", { path: "/Trips/2019/Paris/b.jpg" });
    await seed("c", { path: "/Trips/c.jpg" });
    await seed("d", { path: "/Family/d.jpg" });
    await seed("e", { path: "/loose.jpg" });
  });
  const sources = async (cookie: string, query = "") => {
    const res = await call("GET", `/api/tv/sources${query}`, undefined, cookie);
    return res.status === 200 ? ((await J(res)).sources as unknown[]) : res.status;
  };

  it("lists all photos, then the top-level folders with whether they have subfolders", async () => {
    const { cookie } = await signIn("Vi", "viewer");
    expect(await sources(cookie)).toEqual([
      { id: "all", name: "All photos", children: false },
      { id: "folder:/family", name: "Family", children: false },
      { id: "folder:/trips", name: "Trips", children: true },
    ]);
  });

  it("lists a folder's subfolders, and refuses an unknown or malformed parent", async () => {
    const { cookie } = await signIn("Vi", "viewer");
    expect(await sources(cookie, `?parent=${encodeURIComponent("folder:/trips")}`)).toEqual([{ id: "folder:/trips/2019", name: "2019", children: true }]);
    expect(await sources(cookie, `?parent=${encodeURIComponent("folder:/trips/2019")}`)).toEqual([{ id: "folder:/trips/2019/paris", name: "Paris", children: false }]);
    expect(await sources(cookie, `?parent=${encodeURIComponent("folder:/family")}`)).toEqual([]);
    for (const parent of ["all", "folder:/nope", "folder:", "trips", "folder:/" + "x".repeat(600)]) {
      expect(await sources(cookie, `?parent=${encodeURIComponent(parent)}`), parent).toBe(400);
    }
  });

  it("leaves out a folder under a search exclude", async () => {
    const { cookie } = await signIn("Owner", "owner");
    await call("PUT", "/api/search-excludes", { prefixes: ["/Family"] }, cookie);
    expect(((await sources(cookie)) as { id: string }[]).map((s) => s.id)).toEqual(["all", "folder:/trips"]);
    // A folder whose only subfolder is excluded has none to open.
    await call("PUT", "/api/search-excludes", { prefixes: ["/Trips/2019"] }, cookie);
    expect(await sources(cookie)).toContainEqual({ id: "folder:/trips", name: "Trips", children: false });
  });
});

describe("a source's photos", () => {
  const photos = async (cookie: string, source: string, cursor?: string) => {
    const res = await call("GET", `/api/tv/sources/${encodeURIComponent(source)}/photos${cursor ? `?cursor=${cursor}` : ""}`, undefined, cookie);
    return res.status === 200 ? await J(res) : res.status;
  };

  it("lists the albums first as sources, and an album's photos through the same route", async () => {
    const { cookie } = await signIn("Ed", "editor");
    const a = await seed("a", { path: "/Trips/a.jpg" });
    const b = await seed("b", { path: "/Trips/b.jpg" });
    await seed("c", { path: "/Family/c.jpg" });
    const picked = (await J(await call("POST", "/api/albums", { name: "Picked", photoIds: [b] }, cookie))) as { id: number };
    const trips = (await J(await call("POST", "/api/albums", { name: "Away", filter: "prefix=%2Ftrips" }, cookie))) as { id: number };
    const sources = (await J(await call("GET", "/api/tv/sources", undefined, cookie))).sources as { id: string; name: string }[];
    expect(sources.slice(0, 3)).toEqual([
      { id: `album:${trips.id}`, name: "Away", children: false },
      { id: `album:${picked.id}`, name: "Picked", children: false },
      { id: "all", name: "All photos", children: false },
    ]);
    const ids = async (source: string) => ((await photos(cookie, source)) as { photos: { id: string }[] }).photos.map((p) => p.id);
    expect(await ids(`album:${picked.id}`)).toEqual([String(b)]);
    expect(await ids(`album:${trips.id}`)).toEqual([String(a), String(b)]);
    expect(await ids("album:999")).toEqual([]);
    expect(await photos(cookie, "album:x")).toBe(400);
  });

  it("lists the photos a slideshow can show by id, as strings, with the large thumbnail", async () => {
    const { cookie } = await signIn("Vi", "viewer");
    const a = await seed("a", { takenAt: "2021-05-06T07:08:09Z" });
    const b = await seed("b", { takenAt: null });
    expect(await photos(cookie, "all")).toEqual({
      photos: [
        { id: String(a), thumb: "/thumb/id:a/h-a/lg", takenAt: "2021-05-06T07:08:09Z" },
        { id: String(b), thumb: "/thumb/id:b/h-b/lg", takenAt: null },
      ],
      nextCursor: null,
    });
  });

  it("leaves out videos, thumbnails not done, the bin, deleted photos and search excludes", async () => {
    const owner = await signIn("Owner", "owner");
    const ok = await seed("ok");
    await seed("video", { kind: "video" });
    await seed("pending", { thumb: "pending" });
    await seed("failed", { thumb: "failed" });
    await seed("unsupported", { thumb: "unsupported" });
    const binned = await seed("binned");
    const gone = await seed("gone");
    await seed("hidden", { path: "/Private/h.jpg" });
    await libraryRows("UPDATE photos SET trashed_at = '2024-01-01T00:00:00Z' WHERE id = ?", binned);
    await libraryRows("UPDATE photos SET deleted_at = '2024-01-01T00:00:00Z' WHERE id = ?", gone);
    await call("PUT", "/api/search-excludes", { prefixes: ["/Private"] }, owner.cookie);
    expect(((await photos(owner.cookie, "all")).photos as { id: string }[]).map((p) => p.id)).toEqual([String(ok)]);
    // The timeline agrees on what is visible, for the photos that qualify.
    const timeline = ((await J(await call("GET", "/api/photos", undefined, owner.cookie))).photos as { id: number }[]).map((p) => p.id);
    expect(timeline).toContain(ok);
    expect(timeline).not.toContain(binned);
  });

  it("takes a folder's whole subtree, and nothing from a folder with a similar name", async () => {
    const { cookie } = await signIn("Vi", "viewer");
    const a = await seed("a", { path: "/Trips/a.jpg" });
    const b = await seed("b", { path: "/Trips/2019/Paris/b.jpg" });
    await seed("c", { path: "/Trips2/c.jpg" });
    await seed("d", { path: "/Other/d.jpg" });
    expect(((await photos(cookie, "folder:/trips")).photos as { id: string }[]).map((p) => p.id)).toEqual([String(a), String(b)]);
    expect(((await photos(cookie, "folder:/Trips/2019")).photos as { id: string }[]).map((p) => p.id)).toEqual([String(b)]);
    expect((await photos(cookie, "folder:/nothing")).photos).toEqual([]);
  });

  it("pages by id, 5000 to a page", async () => {
    const { cookie } = await signIn("Vi", "viewer");
    await libraryRows(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5003)
       INSERT INTO photos (dropbox_id, path_lower, path_display, rev, content_hash, size, server_modified, kind, thumb_state)
       SELECT 'id:p' || i, '/bulk/p' || i, '/bulk/p' || i, 'r', 'h' || i, 1, '2020-01-01T00:00:00Z', 'photo', 'done' FROM n`,
    );
    const first = await photos(cookie, "all");
    expect(first.photos).toHaveLength(5000);
    expect(first.nextCursor).toBe(first.photos[4999].id);
    const second = await photos(cookie, "all", first.nextCursor);
    expect(second.photos).toHaveLength(3);
    expect(second.nextCursor).toBeNull();
    expect(Number(second.photos[0].id)).toBeGreaterThan(Number(first.photos[4999].id));
    const exact = await photos(cookie, "folder:/bulk", String(Number(first.photos[2].id)));
    expect(exact.photos[0].id).toBe(first.photos[3].id);
  });

  it("refuses a bad source or cursor, and needs a sign-in", async () => {
    const { cookie } = await signIn("Vi", "viewer");
    expect(await photos(cookie, "person:1")).toBe(400);
    expect(await photos(cookie, "folder:/" + "x".repeat(600))).toBe(400);
    for (const cursor of ["abc", "-1", "0", "1.5", "1e3"]) expect(await photos(cookie, "all", cursor), cursor).toBe(400);
    expect((await call("GET", "/api/tv/sources/all/photos")).status).toBe(401);
  });

  it("walks the library through the slideshow index, in order, with no sort", async () => {
    await signIn("Vi", "viewer");
    await seed("a");
    const plan = await libraryRows(
      "EXPLAIN QUERY PLAN SELECT id FROM photos INDEXED BY photos_slideshow WHERE deleted_at IS NULL AND trashed_at IS NULL AND kind = 'photo' AND thumb_state = 'done' AND id > 5 ORDER BY id LIMIT 5001",
    );
    expect(JSON.stringify(plan)).toContain("photos_slideshow");
    expect(JSON.stringify(plan)).not.toContain("TEMP B-TREE");
  });
});
