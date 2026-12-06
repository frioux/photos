import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/worker/index";
import type { Library } from "../src/worker/library";
import type { Status } from "../src/shared/types";
import { alarmAt, call, libraryRows, libraryStub, ORIGIN, reset, signIn, workerEnv } from "./helpers";
import { runnerFetch, seed } from "./runner-helpers";

const TOKEN = { Authorization: "Bearer test-wake-token" };
const inLibrary = <R>(f: (l: Library, ctx: DurableObjectState) => R | Promise<R>) =>
  runInDurableObject(libraryStub(), (l: Library) => f(l, (l as unknown as { ctx: DurableObjectState }).ctx));
const wakeFetch = (headers: Record<string, string> = TOKEN, env = workerEnv) => worker.fetch(new Request(`${ORIGIN}/wake`, { headers }), env);
const answer = async () => (await (await wakeFetch()).json()) as { wake: boolean; reason: string };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(async () => {
  await reset();
  await inLibrary((_l, ctx) => {
    for (const tag of ["runner", "waker"]) for (const ws of ctx.getWebSockets(tag)) ws.close(1000, "test");
  });
});

async function connect(path: string, headers: Record<string, string>) {
  const res = await worker.fetch(new Request(`${ORIGIN}${path}`, { headers: { ...headers, Upgrade: "websocket" } }), workerEnv);
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  const messages: string[] = [];
  const closed: { code: number; reason: string }[] = [];
  ws.addEventListener("message", (e) => messages.push(e.data as string));
  ws.addEventListener("close", (e) => closed.push({ code: e.code, reason: e.reason }));
  const next = async (n = messages.length + 1) => {
    for (let i = 0; i < 200 && messages.length < n; i++) await sleep(5);
    return messages[n - 1];
  };
  return { ws, messages, closed, next };
}
const waker = () => connect("/wake", TOKEN);
const runnerSocket = () => connect("/runner/ws", { Authorization: "Bearer test-runner-token" });
// Gives the answer a moment to arrive when none is expected.
const quiet = () => sleep(60);

describe("GET /wake authentication", () => {
  it("opens only to WAKE_TOKEN: no token, a wrong one, the runner's, and a session are refused", async () => {
    const { cookie } = await signIn("Ed", "owner");
    for (const headers of [{} as Record<string, string>, { Authorization: "Bearer wrong" }, { Authorization: "Basic test-wake-token" }, { Authorization: "Bearer test-runner-token" }, { Cookie: cookie }]) {
      expect((await wakeFetch(headers)).status, JSON.stringify(headers)).toBe(401);
      const up = await worker.fetch(new Request(`${ORIGIN}/wake`, { headers: { ...headers, Upgrade: "websocket" } }), workerEnv);
      expect(up.status).toBe(401);
    }
    expect((await wakeFetch(TOKEN)).status).toBe(200);
  });

  it("refuses everything when WAKE_TOKEN is not set", async () => {
    const unset = { ...workerEnv, WAKE_TOKEN: undefined } as typeof workerEnv;
    for (const token of ["", "undefined", "test-wake-token"]) expect((await wakeFetch({ Authorization: `Bearer ${token}` }, unset)).status).toBe(401);
  });

  it("opens nothing else", async () => {
    for (const path of ["/api/status", "/runner/rpc", "/api/people"]) {
      expect((await worker.fetch(new Request(`${ORIGIN}${path}`, { headers: TOKEN }), workerEnv)).status, path).toBe(401);
    }
    expect((await worker.fetch(new Request(`${ORIGIN}/wake`, { method: "POST", headers: TOKEN }), workerEnv)).status).toBe(404);
  });
});

describe("what is wanted", () => {
  it("answers once as JSON: no for an idle library, yes for work the runner could claim", async () => {
    expect(await answer()).toEqual({ wake: false, reason: "nothing for the runner to do" });
    await seed("a");
    expect(await answer()).toEqual({ wake: true, reason: "photos wait for their faces" });
    await libraryRows("UPDATE photos SET face_state = 'done'");
    await seed("h", { thumb: "unsupported" });
    expect(await answer()).toEqual({ wake: true, reason: "photos wait to be rendered" });
  });

  it("does not count work that is only due later, until it is", async () => {
    await seed("a");
    await libraryRows(`UPDATE photos SET face_after = ${Date.now() + 3_600_000}`);
    expect((await answer()).wake).toBe(false);
    await libraryRows("UPDATE photos SET face_after = 0");
    expect((await answer()).wake).toBe(true);
  });

  it("wants a reassign pass only when it is ready", async () => {
    await libraryRows("INSERT INTO sync_state (key, value) VALUES ('reassign_seq', '1'), ('reassign_after', ?)", String(Date.now() + 60_000));
    expect((await answer()).wake).toBe(false);
    await libraryRows("UPDATE sync_state SET value = '0' WHERE key = 'reassign_after'");
    expect(await answer()).toEqual({ wake: true, reason: "a face reassign pass is due" });
  });

  it("says no while the runner is there, and yes when its socket has gone quiet", async () => {
    await seed("a");
    const runner = await runnerSocket();
    expect(await answer()).toEqual({ wake: false, reason: "the runner is online" });
    // A suspended machine leaves its socket open but sends no pings: three ping intervals of silence is absence.
    await inLibrary((_l, ctx) => {
      for (const ws of ctx.getWebSockets("runner")) ws.serializeAttachment({ at: Date.now() - 100_000 });
    });
    expect((await answer()).wake).toBe(true);
    runner.ws.send("ping"); // and a ping brings it back
    expect(await runner.next()).toBe("pong");
    expect((await answer()).wake).toBe(false);
    runner.ws.close();
  });

  it("counts a held /runner/wait and a fresh report as the runner being there", async () => {
    await seed("a");
    await libraryRows("INSERT INTO runner_report (id, report, reported_at) VALUES (1, '{}', ?)", Date.now());
    expect((await answer()).wake).toBe(false);
    await libraryRows("UPDATE runner_report SET reported_at = ?", Date.now() - 120_000);
    expect((await answer()).wake).toBe(true);
    await inLibrary((l) => (l.waitMs = 400));
    const held = runnerFetch("/runner/wait");
    await sleep(50);
    expect((await answer()).wake).toBe(false);
    await held;
    await inLibrary((l) => (l.waitMs = 25_000));
  });
});

describe("the waker's socket", () => {
  it("is told the answer when it opens, if it is a yes, and answers ping without a call", async () => {
    const idle = await waker();
    await quiet();
    expect(idle.messages).toEqual([]);
    idle.ws.send("ping");
    expect(await idle.next()).toBe("pong");
    idle.ws.close();

    await seed("a");
    const busy = await waker();
    expect(JSON.parse((await busy.next())!)).toEqual({ wake: true, reason: "photos wait for their faces" });
    busy.ws.close();
  });

  it("is closed when a new one comes, and is never a runner", async () => {
    const one = await waker();
    const two = await waker();
    for (let i = 0; i < 100 && !one.closed.length; i++) await sleep(5);
    expect(one.closed).toEqual([{ code: 1000, reason: "replaced" }]);
    // Anything it sends is ignored: it is not answered as a call and it does not make the runner online.
    two.ws.send(JSON.stringify({ id: 1, method: "Claim", args: { kinds: ["faces"] } }));
    await quiet();
    expect(two.messages).toEqual([]);
    const { cookie } = await signIn("Vi", "viewer");
    const status = (await (await call("GET", "/api/status", undefined, cookie)).json()) as Status;
    expect(status.runner.online).toBe(false);
    expect(status.waker).toEqual({ connected: true, wanted: false, reason: "nothing for the runner to do" });
    two.ws.close();
  });

  it("does not replace the runner's socket, nor the runner the waker's", async () => {
    const w = await waker();
    const r = await runnerSocket();
    const r2 = await runnerSocket();
    for (let i = 0; i < 100 && !r.closed.length; i++) await sleep(5);
    expect(r.closed).toEqual([{ code: 1000, reason: "replaced" }]);
    expect(w.closed).toEqual([]);
    expect(await inLibrary((_l, ctx) => [ctx.getWebSockets("waker").length, ctx.getWebSockets("runner").length])).toEqual([1, 1]);
    w.ws.close();
    r2.ws.close();
  });

  it("reports whether a waker is connected and a wake wanted on the status screen", async () => {
    const { cookie } = await signIn("Vi", "viewer");
    const status = async () => ((await (await call("GET", "/api/status", undefined, cookie)).json()) as Status).waker;
    expect(await status()).toMatchObject({ connected: false, wanted: false });
    await seed("a");
    expect(await status()).toEqual({ connected: false, wanted: true, reason: "photos wait for their faces" });
    const w = await waker();
    await w.next();
    expect(await status()).toMatchObject({ connected: true, wanted: true });
    w.ws.close();
  });
});

describe("pushing", () => {
  it("pushes when work for the runner appears, and when the runner's socket closes", async () => {
    const w = await waker();
    await quiet();
    expect(w.messages).toEqual([]);
    // A retry from the status screen puts a failed photo back in the queue.
    await seed("a");
    await libraryRows("UPDATE photos SET face_state = 'failed', face_error = 'x'");
    const { cookie } = await signIn("Ed", "editor");
    expect((await call("POST", "/api/status/retry", undefined, cookie)).status).toBe(200);
    expect(JSON.parse((await w.next(1))!)).toMatchObject({ wake: true });

    // The runner was there (so nothing is wanted) and goes: its closing is pushed.
    const r = await runnerSocket();
    const before = w.messages.length;
    r.ws.close();
    expect(JSON.parse((await w.next(before + 1))!)).toMatchObject({ wake: true });
    w.ws.close();
  });

  it("pushes nothing while the runner is there, and reads nothing when no waker is open", async () => {
    const w = await waker();
    const r = await runnerSocket();
    await seed("a");
    const { cookie } = await signIn("Ed", "editor");
    await libraryRows("UPDATE photos SET face_state = 'failed', face_error = 'x'");
    await call("POST", "/api/status/retry", undefined, cookie);
    await quiet();
    expect(w.messages).toEqual([]);
    w.ws.close();
    r.ws.close();
    await quiet();
    expect(await inLibrary((l) => (l as unknown as { wakeCheckAt(): number | null }).wakeCheckAt())).toBeNull();
  });
});

describe("the re-check alarm", () => {
  const armedFor = async () => {
    for (let i = 0; i < 100 && (await alarmAt()) === null; i++) await sleep(5);
    return alarmAt();
  };

  it("comes in about a minute while work waits for an absent runner, pushes again, and stops when nothing is wanted", async () => {
    await seed("a");
    const w = await waker();
    expect(JSON.parse((await w.next())!).wake).toBe(true);
    const at = await armedFor();
    expect(at).toBeGreaterThan(Date.now() + 50_000);
    expect(at).toBeLessThanOrEqual(Date.now() + 60_000);

    // The packet may have been lost: the alarm says it again and arms itself again.
    expect(await runDurableObjectAlarm(libraryStub())).toBe(true);
    expect(JSON.parse((await w.next(2))!).wake).toBe(true);
    expect(await alarmAt()).toBeGreaterThan(Date.now() + 50_000);

    // The work is done: the next look finds nothing and arms nothing.
    await libraryRows("UPDATE photos SET face_state = 'done'");
    expect(await runDurableObjectAlarm(libraryStub())).toBe(true);
    expect(await alarmAt()).toBeNull();
    await quiet();
    expect(w.messages).toHaveLength(2);
    w.ws.close();
  });

  it("looks again while the runner seems present, so one that vanished silently is noticed", async () => {
    await seed("a");
    const r = await runnerSocket();
    const w = await waker();
    await quiet();
    expect(w.messages).toEqual([]);
    expect(await armedFor()).toBeGreaterThan(Date.now() + 50_000);
    await inLibrary((_l, ctx) => {
      for (const ws of ctx.getWebSockets("runner")) ws.serializeAttachment({ at: Date.now() - 100_000 });
    });
    expect(await runDurableObjectAlarm(libraryStub())).toBe(true);
    expect(JSON.parse((await w.next(1))!).wake).toBe(true);
    w.ws.close();
    r.ws.close();
  });

  it("is armed for when delayed work falls due, and not at all with no waker connected", async () => {
    await seed("a");
    const due = Date.now() + 600_000;
    await libraryRows("UPDATE photos SET face_after = ?", due);
    const w = await waker();
    await quiet();
    expect(await armedFor()).toBe(due);
    await inLibrary((_l, ctx) => {
      for (const ws of ctx.getWebSockets("waker")) ws.close(1000, "test");
    });
    expect(await runDurableObjectAlarm(libraryStub())).toBe(true);
    expect(await alarmAt()).toBeNull();
    w.ws.close();
  });

  it("leaves a Dropbox wait alone: an early look does not run the sync", async () => {
    await seed("a");
    await libraryRows("INSERT OR REPLACE INTO sync_state (key, value) VALUES ('wait_until', ?), ('want_sync', '1')", String(Date.now() + 600_000));
    const w = await waker();
    await w.next();
    expect(await runDurableObjectAlarm(libraryStub())).toBe(true); // no Dropbox call: the fake refuses any
    expect(Number((await libraryRows<{ value: string }>("SELECT value FROM sync_state WHERE key = 'wait_until'"))[0].value)).toBeGreaterThan(Date.now() + 500_000);
    expect(await alarmAt()).toBeLessThanOrEqual(Date.now() + 60_000);
    w.ws.close();
  });
});
